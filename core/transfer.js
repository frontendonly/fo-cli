// foctl app export / import / promote - export and import go through the same routes as the console's Export and Import pages.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ZipArchive } = require('archiver');
const axios = require('axios');
const FormData = require('form-data');
const httpClient = require('./http');
const utils = require('./utils');
const { args } = require('./env');
const { prompt } = require('./prompt');
const { log } = require('./ui');
const promote = require('./promote');
const backendApi = require('./backend-api');

const unwrap = response => (response && response.result !== undefined ? response.result : response);

// POST /application/export, then download the zip its link serves
const exportApp = async (orgAndApp, options, filePath) => {
    const response = unwrap(await httpClient('POST', '/application/export', options, orgAndApp));
    if (!response || !response.link) throw new Error('The server did not return an export link');
    // the archive is on the server that built it, whatever host its link names (a local server can name production's)
    const at = String(response.link).indexOf('/application/export/download/');
    const url = at < 0 ? response.link : require('./http.request').httpRequestObject('GET', String(response.link).slice(at), null, orgAndApp).url;
    const download = await axios.get(url, { responseType: 'arraybuffer' });
    fs.writeFileSync(filePath, Buffer.from(download.data));
    return filePath;
};

const importApp = async (orgAndApp, filePath) => {
    if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
    const form = new FormData();
    form.append('files', fs.createReadStream(filePath), path.basename(filePath));
    return unwrap(await httpClient('POST', '/application/import', { formData: form }, orgAndApp));
};

// files go under directories/ (the app's folders); rootFiles (name -> content) sit beside meta.json, e.g. storedQuery.json
const writeArchive = (filePath, meta, files, rootFiles = {}) => new Promise((resolve, reject) => {
    const output = fs.createWriteStream(filePath);
    const archive = new ZipArchive({ zlib: { level: 9 } });
    output.on('close', () => resolve(filePath));
    archive.on('error', reject);
    archive.pipe(output);
    Object.entries(files).forEach(([rel, file]) => {
        const name = `directories/${rel}`;
        file.filePath ? archive.file(file.filePath, { name }) : archive.append(file.content, { name });
    });
    Object.entries(rootFiles).forEach(([name, content]) => archive.append(content, { name }));
    archive.append(JSON.stringify(meta), { name: 'meta.json' });
    archive.finalize();
});

const tempZip = name => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-')), name);

const confirmOrStop = async message => {
    if (args.yes) return true;
    const { ok } = await prompt({ type: 'confirm', name: 'ok', default: false, message });
    return ok;
};

const appConfig = orgAndApp => utils.foJson.get()[orgAndApp.organisation].apps[orgAndApp.appName];

// server routes the workspace has but the server doesn't (same match as "foctl api load --checkDiff")
const missingApis = (local = [], server = []) => {
    const keys = server.map(api => `${String(api.METHOD).toLowerCase()}${api.URL}`);
    return local.filter(api => !keys.includes(`${String(api.METHOD).toLowerCase()}${api.URL}`));
};

/**
 * Everything a workspace promote would do, without doing it: the schema migration, the files for the import
 * archive, the queries and the API routes.
 */
const planWorkspacePromote = async orgAndApp => {
    const app = appConfig(orgAndApp);
    const localTables = (app.db && app.db.tables) || {};
    const serverSchemas = unwrap(await httpClient('GET', '/database/schema', null, orgAndApp)) || {};
    const versions = unwrap(await httpClient('GET', '/database/schema/versions', null, orgAndApp)) || {};
    const schema = promote.schemaSteps(localTables, Array.isArray(serverSchemas.schemas) ? {} : (serverSchemas.schemas || {}), {
        renames: promote.parseRenames(args.rename),
        allowDrop: !!args['allow-drop']
    });
    const version = schema.steps.length ? promote.nextVersion(versions) : null;
    const extra = version ? { [`schema/${version}.json`]: JSON.stringify(schema.steps, null, 2) } : {};
    const archive = promote.archiveEntries(utils.getPath(orgAndApp.organisation, orgAndApp.appName), extra);
    const serverApis = unwrap(await httpClient('GET', '/application/api', null, orgAndApp)) || [];
    return {
        version,
        schema,
        archive,
        queries: (app.db && app.db.queries) || {},
        apis: missingApis(app.apis, Array.isArray(serverApis) ? serverApis : [])
    };
};

const printPlan = (orgAndApp, plan) => {
    log.title(`Promote workspace -> ${orgAndApp.organisation}/${orgAndApp.appName}`);
    const fileCount = plan.archive.directories.filter(entry => entry.isFile).length;
    log.list([
        `Files: ${fileCount} (hooks, controllers, templates${plan.version ? ', schema migration' : ''})`,
        plan.version ? `Schema migration ${plan.version}: ${plan.schema.steps.length} step(s)` : 'Schema: no changes',
        `Queries: ${Object.keys(plan.queries).length}`,
        `New API routes: ${plan.apis.length}`
    ]);
    plan.schema.steps.forEach(step => {
        const detail = step.type === 'alter' ? step.config.columns.map(c => `${c.type} ${c.name}`).join(', ') : Object.keys(step.config.schema).join(', ');
        log.info(`  ${step.type} ${step.config.name || step.config.schema.TBL_NAME}: ${detail}`);
    });
    plan.schema.warnings.forEach(warning => log.warn(warning));
    if (plan.schema.destructive.length) {
        log.warn(`Columns on the server but not in the workspace: ${plan.schema.destructive.join(', ')}`);
        log.warn(args['allow-drop'] ? 'They will be DROPPED with their values' : 'They are kept - pass --allow-drop to drop them, or --rename table.old=new if they were renamed');
    }
};

const runWorkspacePromote = async (orgAndApp, plan) => {
    const meta = { self: promote.selfKey(orgAndApp.organisation, orgAndApp.appName), directories: plan.archive.directories };
    const zipPath = await writeArchive(tempZip('workspace.zip'), meta, plan.archive.files);
    try {
        await importApp(orgAndApp, zipPath);
        log.success('Files imported');
    } finally {
        fs.rmSync(path.dirname(zipPath), { recursive: true, force: true });
    }

    if (plan.version) {
        await httpClient('PUT', '/database/schema/reapply', { version: plan.version }, orgAndApp);
        log.success(`Schema migration ${plan.version} applied`);
    }
    if (Object.keys(plan.queries).length) {
        await backendApi.pushQueries(orgAndApp, plan.queries);
        log.success('Queries saved and published');
    }
    for (const api of plan.apis) {
        await httpClient('POST', '/functions', api, orgAndApp);
    }
    if (plan.apis.length) {
        await httpClient('POST', '/functions/publish', {}, orgAndApp);
        log.success(`${plan.apis.length} API route(s) added and published`);
    }
};

class Transfer {
    // foctl app export [org app] [--database none|structure|data] [--include ...] [--skip ...] [--out file.zip]
    static async export(orgAndApp) {
        const options = promote.exportOptions(args);
        const filePath = path.resolve(args.out || `${orgAndApp.appName}-export.zip`);
        await exportApp(orgAndApp, options, filePath);
        log.success(`Export saved to ${filePath}`);
        if (args.json) log.json({ file: filePath, options });
    }

    // foctl app import [org app] <file.zip> [--yes]
    static async import(orgAndApp, filePath) {
        filePath = path.resolve(filePath || args.file || '');
        if (!(await confirmOrStop(`Import ${path.basename(filePath)} into ${orgAndApp.organisation}/${orgAndApp.appName}? Files are overwritten, and tables are replaced if the archive has data.`))) return;
        await importApp(orgAndApp, filePath);
        log.success('Import complete');
    }

    /**
     * foctl app promote [org app] - workspace -> app: schema migration, files, queries and API routes
     *   [--rename table.old=new] [--allow-drop] [--dry-run] [--yes]
     * foctl app promote [org app] --from-app <app> [--from-org <org>] - another app on the same platform -> app
     *   [--database none|structure|data] [--include ...] [--skip ...] [--yes]
     */
    static async promote(orgAndApp) {
        if (args['from-app']) return Transfer.promoteFromApp(orgAndApp);

        const plan = await planWorkspacePromote(orgAndApp);
        printPlan(orgAndApp, plan);
        if (args.json) log.json({ version: plan.version, steps: plan.schema.steps, destructive: plan.schema.destructive, files: Object.keys(plan.archive.files), queries: Object.keys(plan.queries), apis: plan.apis });
        if (args['dry-run']) return;
        if (!(await confirmOrStop('Promote these changes?'))) return;
        await runWorkspacePromote(orgAndApp, plan);
        log.success('Promote complete');
    }

    static async promoteFromApp(orgAndApp) {
        const source = { organisation: args['from-org'] || orgAndApp.organisation, appName: String(args['from-app']) };
        const options = promote.exportOptions(args, promote.PROMOTE_DEFAULTS);
        const replaces = options.database.type === promote.DATABASE_TYPES.data ? ' Its rows will be REPLACED with the source rows.' : '';
        log.info(`The target must replicate ${source.organisation}/${source.appName}, or the import is refused.`);
        if (args['dry-run']) {
            log.list([`Export ${source.organisation}/${source.appName} (${JSON.stringify(options)})`, `Import into ${orgAndApp.organisation}/${orgAndApp.appName}`]);
            return;
        }
        if (!(await confirmOrStop(`Promote ${source.organisation}/${source.appName} -> ${orgAndApp.organisation}/${orgAndApp.appName}?${replaces}`))) return;

        const zipPath = tempZip('export.zip');
        try {
            await exportApp(source, options, zipPath);
            log.success(`Exported ${source.organisation}/${source.appName}`);
            await importApp(orgAndApp, zipPath);
            log.success(`Imported into ${orgAndApp.organisation}/${orgAndApp.appName}`);
        } finally {
            fs.rmSync(path.dirname(zipPath), { recursive: true, force: true });
        }
    }
}

module.exports = Object.assign(Transfer, { missingApis, writeArchive, planWorkspacePromote, importApp, exportApp, tempZip });
