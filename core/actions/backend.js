// foctl backend pull|check|diff|pack|push|dev|staging create - the app's backend/ folder in its repo, see core/backend.js
const fs = require('fs');
const { execSync } = require('child_process');
const path = require('path');
const httpClient = require('../http');
const utils = require('../utils');
const { args } = require('../env');
const { prompt } = require('../prompt');
const { log } = require('../ui');
const project = require('../project');
const backend = require('../backend');
const backendApi = require('../backend-api');
const services = require('../backend-services');
const servicesApi = require('../backend-services-api');
const sites = require('../backend-sites');
const sitesApi = require('../backend-sites-api');
const promote = require('../promote');
const Transfer = require('../transfer');

// what API calls get for a target: org and app, and its standalone deployment host as "env" - http.request reads an app
// object's env as a deployment host (https://<env>/api), so the target's environment name must never go there
// sign-in and the role request go to the target's apiHost (the platform); the app's own requests go to its standalone
// deployment when it has one - http.request sends them to https://<env>/api. Which deployment: the target's
// "deployment" (a host, or a deployment name looked up), else the standalone deployment named like the target's env;
// "deployment": false keeps everything on apiHost.
const resolvedHosts = {};
const appFor = async (config, name) => {
    const t = project.target(config, name);
    const app = { organisation: t.organisation, appName: t.appName, restart: t.restart };
    if (t.deployment === false) return app;
    if (t.deployment && project.isHostName(t.deployment)) return Object.assign(app, { env: t.deployment });
    const wanted = t.deployment || t.env;
    if (!wanted) return app;
    const key = `${t.organisation}/${t.appName}/${wanted}`;
    if (!(key in resolvedHosts)) {
        let deployments = [];
        try {
            deployments = await require('../deployments-api').loadDeployments(app, true);
        } catch (e) {
            if (t.deployment) throw e;
            log.warn(`Could not read ${t.organisation}/${t.appName}'s deployments (${e.message || e}); using ${t.apiHost || 'the environment\'s API host'}`);
        }
        const standalone = deployments.filter(d => t.deployment || d.standalone);
        resolvedHosts[key] = t.deployment || standalone.some(d => d.envName === wanted) ? project.deploymentHost(standalone, wanted) : null;
        if (resolvedHosts[key]) log.info(`${t.appName} runs on its "${wanted}" deployment: ${resolvedHosts[key]}`);
        else if (t.deployment) log.info(`${t.appName}'s "${wanted}" deployment is served by the platform (${require('../env').config.apiHost})`);
    }
    return resolvedHosts[key] ? Object.assign(app, { env: resolvedHosts[key] }) : app;
};

// controllers, workflows and templates as the server has them: one structure-only export (no rows, variables or config)
const PULL_EXPORT = { database: { format: 'json', type: -1 }, includes: { dir: true, var: false, config: false, sites: false }, ignore: ['files', 'schema', 'sessions', 'www'] };
const exportedFiles = async app => {
    const zipPath = Transfer.tempZip('pull.zip');
    try {
        await Transfer.exportApp(app, PULL_EXPORT, zipPath);
        const files = {};
        require('../unzip').readZip(fs.readFileSync(zipPath)).forEach(entry => {
            const rel = backend.exportEntryToBackend(entry.name);
            if (rel) files[rel] = entry.data;
        });
        return files;
    } finally {
        fs.rmSync(path.dirname(zipPath), { recursive: true, force: true });
    }
};

const loadProject = () => {
    const config = project.read();
    if (!config) throw new Error(`No ${project.FILE} here or above - run "foctl new <app> --org <org>" or create one`);
    return config;
};

// a standalone deployment has its own copy of the backend, so its own snapshot
const snapshotFile = app => utils.getPath(utils.safeSegment(app.organisation), utils.safeSegment(app.appName),
    app.env ? `snapshot.${utils.safeSegment(app.env)}.json` : 'snapshot.json');
const readSnapshot = app => utils.readFile(snapshotFile(app), true);
const saveSnapshot = (app, state, files = null, servicesState = null, sitesState = null) => {
    const file = snapshotFile(app);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const previous = utils.readFile(file, true) || {};
    fs.writeFileSync(file, JSON.stringify(Object.assign({ pulledAt: new Date().toISOString() }, backend.fingerprint(state),
        { files: files || previous.files || null, services: servicesState ? Object.assign({}, previous.services, services.fingerprint(servicesState)) : (previous.services || null),
            sites: sitesState ? Object.assign({}, previous.sites, sites.fingerprint(sitesState)) : (previous.sites || null) }), null, 2));
};

// jobs, topics, Kafka and email for a target: what backend/ wants, what the server has, the difference
const servicesChanges = async (config, name, app) => {
    const local = services.read(project.backendDir(config));
    if (local.errors.length) throw new Error(local.errors.join('\n'));
    const wanted = services.forTarget(local, name);
    const keys = Object.keys(wanted);
    if (!keys.length) return null;
    const fetched = await servicesApi.fetchServices(app, keys);
    return Object.assign({ wanted, changes: services.diff(wanted, fetched.server) }, fetched);
};

const printServices = (result, opts = {}) => {
    if (!result) return;
    log.list(services.summary(result.changes));
    Object.entries(result.unavailable).forEach(([key, message]) => log.warn(`${key}: ${message}`));
};

// the SEO part of each site's config.json for a target: what backend/sites/ wants, what the server has, the difference
const sitesChanges = async (config, name, app) => {
    const local = sites.read(project.backendDir(config));
    if (local.errors.length) throw new Error(local.errors.join('\n'));
    const wanted = sites.forTarget(local, name);
    if (!Object.keys(wanted).length) return null;
    const fetched = await sitesApi.fetchSites(app, Object.keys(wanted));
    return Object.assign({ wanted, changes: sites.diff(wanted, fetched.server) }, fetched);
};

const printSites = result => {
    if (!result) return;
    log.list(sites.summary(result.changes));
    Object.entries(result.unavailable).forEach(([name, message]) => log.warn(`site ${name}: ${message}`));
};

const sitesCheck = (config, dir) => sites.check(dir, project.siteNames(config), Object.keys(config.targets || {}));

// changed keys go out per site; the server merges them into config.json and publishes (robots.txt and sitemap.xml with it)
const pushSites = async (app, result) => {
    for (const [name, keys] of Object.entries(result.changes)) {
        if (!keys || !keys.length) continue;
        await sitesApi.pushSite(app, name, sites.payload(keys, result.wanted[name], result.raw[name], app));
        log.success(`Site ${name} saved and published: ${keys.join(', ')}`);
    }
    const after = await sitesApi.fetchSites(app, Object.keys(result.wanted));
    const left = sites.diff(result.wanted, after.server);
    Object.entries(left).filter(([, keys]) => keys && keys.length).forEach(([name, keys]) => log.warn(`Site ${name} still differs after the push: ${keys.join(', ')}`));
    return after.server;
};

const confirmOrStop = async message => {
    if (args.yes) return true;
    const { ok } = await prompt({ type: 'confirm', name: 'ok', default: false, message });
    return ok;
};

const label = app => `${app.organisation}/${app.appName}`;

// what the server holds, with its hooks' class names as backend/ (the live app) writes them
const fetchAsLive = async (config, app) => {
    const state = await backendApi.fetchState(app);
    Object.keys(state.hooks).forEach(name => { state.hooks[name] = backend.renameHookClass(state.hooks[name], config.organisation, app.appName, config.app); });
    return state;
};

// settings that differ for this target: shared settings.json with settings.<target>.json over it
const settingsChanges = (local, name, server) => {
    const wanted = backend.settingsFor(local, name);
    const keys = backend.diffSettings(wanted, server.config);
    return { keys, payload: keys.length ? backend.settingsPayload(keys, wanted, server.config) : null };
};

const printChanges = (app, changes) => {
    log.title(`backend/ -> ${label(app)}`);
    const lines = [];
    lines.push(changes.pending.length ? `Migrations to apply: ${changes.pending.join(', ')}` : 'Migrations: none pending');
    const steps = changes.tables.steps;
    lines.push(!steps.length ? 'Tables: match' : changes.pending.length
        ? `Tables: ${steps.length} difference(s) from the server's current tables - the pending migrations should cover them`
        : `Tables: ${steps.length} difference(s) no migration covers - not pushed; write a migration`);
    lines.push(`Queries: ${changes.queries.added.length} new, ${changes.queries.changed.length} changed${changes.queries.serverOnly.length ? `, ${changes.queries.serverOnly.length} only on the server (kept; --prune removes them)` : ''}`);
    lines.push(`Hooks: ${changes.hooks.added.length} new, ${changes.hooks.changed.length} changed`);
    if (changes.settings) lines.push(`Settings: ${changes.settings.keys.length ? changes.settings.keys.join(', ') : 'match'}`);
    if (changes.files) lines.push(`Files (hooks, controllers, workflows, templates): ${changes.files.length} changed since the last push`);
    lines.push(`Routes: ${changes.routes.added.length} new, ${changes.routes.changed.length} changed${changes.routes.serverOnly.length ? `, ${changes.routes.serverOnly.length} only on the server (kept; --prune removes them)` : ''}`);
    log.list(lines);
    steps.forEach(step => {
        const detail = step.type === 'alter' ? step.config.columns.map(c => `${c.type} ${c.name}`).join(', ') : Object.keys(step.config.schema).join(', ');
        log.info(`  ${step.type} ${step.config.name || step.config.schema.TBL_NAME}: ${detail}`);
    });
    changes.queries.added.concat(changes.queries.changed).forEach(id => log.info(`  query ${id}`));
    changes.hooks.added.concat(changes.hooks.changed).forEach(name => log.info(`  hook ${name}`));
    changes.routes.added.concat(changes.routes.changed).forEach(key => log.info(`  route ${key}`));
    changes.tables.warnings.forEach(warning => log.warn(warning));
    if (changes.ref.notListed.length) log.warn(`Registered on ${label(app)} but not in ${backend.LAYOUT.ref}: ${changes.ref.notListed.join(', ')}`);
    if (changes.ref.notRegistered.length) log.warn(`In ${backend.LAYOUT.ref} but not registered on ${label(app)}: ${changes.ref.notRegistered.join(', ')} (a migration creates them)`);
    if (changes.tables.destructive.length) log.warn(`Columns on the server but not in ${backend.LAYOUT.tables}/: ${changes.tables.destructive.join(', ')} (kept - write a migration to drop them)`);
};

// the platform answers a settings save with success even for sections it kept as they were (services on an unpaid
// plan, see ConfigUtils::updateAppConfiguration), so what was saved is read back; returns the sections left unchanged
const reportSettings = (app, sent, stillDifferent) => {
    const kept = sent.filter(key => stillDifferent.includes(key));
    const saved = sent.filter(key => !kept.includes(key));
    if (saved.length) log.success(`Settings saved: ${saved.join(', ')}`);
    if (kept.length) {
        log.warn(`${label(app)} kept ${kept.join(', ')} as they were${kept.includes('services') ? ' - services only change while the app\'s plan is paid' : ''}`);
    }
    return kept;
};

// tables/ differences are reported, not pushed: migrations are the only thing that changes the schema
const hasChanges = (changes, opts = {}) => changes.pending.length || changes.queries.added.length || changes.queries.changed.length
    || changes.hooks.added.length || changes.hooks.changed.length || changes.routes.added.length || changes.routes.changed.length
    || (changes.files || []).length || ((changes.settings || {}).keys || []).length || (opts.prune && (changes.queries.serverOnly.length || changes.routes.serverOnly.length))
    || (changes.services && services.hasChanges(changes.services.changes, opts)) || (changes.sites && sites.hasChanges(changes.sites.changes));

// the app whose key signs an archive: a replica (staging) is imported under its source app's key
const keyAppName = (config, name) => project.target(config, name).replicaOf || project.target(config, name).appName;

// writes one archive and imports it; returns the importer's result { done, queries, routes, schema }
const importArchive = async (app, keyApp, files, rootFiles = {}, extraMeta = {}) => {
    const meta = Object.assign({ self: promote.selfKey(app.organisation, keyApp), directories: backend.archiveDirectories(files) }, extraMeta);
    const zipPath = await Transfer.writeArchive(Transfer.tempZip('backend.zip'), meta, files, rootFiles);
    try {
        return (await Transfer.importApp(app, zipPath)) || {};
    } finally {
        fs.rmSync(path.dirname(zipPath), { recursive: true, force: true });
    }
};

// an older platform imports the files but ignores storedQuery.json, routes.json and schemaRequired without saying so
const assertImported = (app, sent, result = {}) => {
    const missed = [['queries', sent.queries], ['routes', sent.routes], ['schema', sent.schema]].filter(([key, wasSent]) => wasSent && result[key] === undefined).map(([key]) => key);
    if (missed.length) {
        throw new Error(`${label(app)}'s platform imported the files but not the ${missed.join(', ')}: it predates backend imports - update jeli.web.svc there (and restart the API), then push again`);
    }
};

const reportImport = (app, result = {}) => {
    if (result.queries !== undefined) log.success(`Queries saved and published (${result.queries})`);
    if (result.routes) log.success(`Routes saved and published (${result.routes} changed)`);
    const schema = result.schema;
    if (schema) {
        if (schema.applied && schema.applied.length) log.success(`Migrations applied by the database engine: ${schema.applied.join(', ')} (now ${schema.current})`);
        if (schema.skipped) log.warn(`Migrations not run yet (${schema.skipped}); the engine applies them up to ${schema.required} on its next fresh connection`);
    }
};

// the push steps, shared by push and dev: check, compare, then one import the platform applies (files, queries, routes,
// schema target); the database engine runs the migrations itself
const pushTarget = async (config, name, opts = {}) => {
    const app = await appFor(config, name);
    const dir = project.backendDir(config);
    const errors = backend.check(dir, { organisation: config.organisation, app: config.app }).errors.concat(services.check(dir).errors, sitesCheck(config, dir).errors);
    if (errors.length) {
        errors.forEach(e => log.error(e));
        throw new Error('Fix the errors above (foctl backend check) before pushing');
    }

    const local = backend.read(dir);
    const server = await fetchAsLive(config, app);
    const changes = backend.diff(local, server);
    changes.settings = settingsChanges(local, name, server);
    const snapshot = readSnapshot(app);
    const files = backend.fileFingerprint(dir);
    changes.files = backend.changedFiles(files, snapshot && snapshot.files);
    printChanges(app, changes);
    changes.services = await servicesChanges(config, name, app);
    printServices(changes.services);
    changes.sites = await sitesChanges(config, name, app);
    printSites(changes.sites);
    const servicesPlan = changes.services ? services.plan(changes.services.wanted, changes.services.server, changes.services.changes,
        { prune: !!opts.prune, secrets: services.readSecrets(services.secretsFile(config.root, name)), ids: changes.services.ids }) : null;
    if (servicesPlan && servicesPlan.missing.length && hasChanges(changes, opts) && !opts.dryRun) {
        throw new Error(`Secrets missing for ${name}: ${servicesPlan.missing.join(', ')} - add them to ${services.secretsFile(config.root, name)} (KEY=value, kept outside the repo)`);
    }
    const conflicts = backend.conflicts(changes, snapshot, server)
        .concat(changes.services ? services.conflicts(changes.services.changes, snapshot && snapshot.services, changes.services.server) : [])
        .concat(changes.sites ? sites.conflicts(changes.sites.changes, snapshot && snapshot.sites, changes.sites.server) : []);
    if (conflicts.length) {
        log.warn(`Changed on the server since your last pull: ${conflicts.join(', ')}`);
        if (!opts.force) throw new Error('Pull first (foctl backend pull), or pass --force to overwrite them');
    }
    if (opts.json) log.json(Object.assign({}, changes, { services: changes.services && { changes: changes.services.changes, requests: servicesPlan.requests.map(r => r.label) },
        sites: changes.sites && changes.sites.changes }));
    if (opts.dryRun || !hasChanges(changes, opts)) {
        if (!hasChanges(changes, opts)) log.success('Nothing to push');
        return changes;
    }
    if (!opts.yes && !(await confirmOrStop(`Push these changes to ${label(app)}?`))) return changes;

    const queriesChanged = changes.queries.added.length || changes.queries.changed.length || (opts.prune && changes.queries.serverOnly.length);
    const routesChanged = changes.routes.added.length || changes.routes.changed.length || (opts.prune && changes.routes.serverOnly.length);
    const built = backend.pack(dir, local, {
        // the import replaces the app's whole set: the server's others are kept unless --prune
        queries: queriesChanged ? (opts.prune ? local.queries : Object.assign({}, server.queries, local.queries)) : null,
        routes: routesChanged ? local.routes : null,
        pruneRoutes: !!opts.prune,
        schemaRequired: changes.pending.length ? changes.pending[changes.pending.length - 1] : null
    });
    const needsImport = changes.pending.length || queriesChanged || routesChanged || changes.files.length || changes.hooks.added.length || changes.hooks.changed.length;
    if (needsImport) {
        log.step(`Importing ${Object.keys(built.files).length} file(s)${built.meta.schemaRequired ? `, schema target ${built.meta.schemaRequired}` : ''}...`);
        const result = await importArchive(app, keyAppName(config, name), built.files, built.rootFiles, built.meta);
        assertImported(app, { queries: !!built.rootFiles['storedQuery.json'], routes: !!built.rootFiles['routes.json'], schema: !!built.meta.schemaRequired }, result);
        reportImport(app, result);
    }
    if (changes.settings.payload) {
        await backendApi.pushSettings(app, changes.settings.payload);
        reportSettings(app, changes.settings.keys, backend.diffSettings(backend.settingsFor(local, name), await backendApi.fetchConfig(app)));
    }
    let servicesAfter = null;
    if (servicesPlan && servicesPlan.requests.some(r => r.path === '/v2/schedulers' && r.method === 'PUT')) {
        // the scheduler only calls routes the target has; the import above published backend/'s routes
        const missing = services.missingJobRoutes(changes.services.wanted.jobs, Object.keys(await backendApi.fetchRoutes(app)));
        if (missing.length) {
            throw new Error(`${label(app)} has no route for ${missing.map(([job, svc]) => `${job} (${svc})`).join(', ')} - add it to ${backend.LAYOUT.routes} and push again; jobs, topics, Kafka and email were not pushed`);
        }
    }
    if (servicesPlan && servicesPlan.requests.length) {
        await servicesApi.sendPlan(app, servicesPlan.requests, changes.services.ids, request => log.success(`Saved ${request.label}`));
        servicesAfter = (await servicesApi.fetchServices(app, Object.keys(changes.services.wanted))).server;
    } else if (changes.services) servicesAfter = changes.services.server;
    const sitesAfter = changes.sites ? (sites.hasChanges(changes.sites.changes) ? await pushSites(app, changes.sites) : changes.sites.server) : null;

    const after = await fetchAsLive(config, app);
    saveSnapshot(app, after, files, servicesAfter, sitesAfter);
    const left = promote.schemaSteps(local.tables, after.tables || {});
    if (left.steps.length) log.warn(`${backend.LAYOUT.tables}/ still differs from ${label(app)} by ${left.steps.length} step(s) - write a migration in ${backend.LAYOUT.migrations}/ for them`);
    if (changes.hooks.added.length || changes.hooks.changed.length) {
        if (app.restart) await restartTarget(app);
        else log.warn('Hooks load on the next API server restart');
    }
    log.success(`Pushed to ${label(app)}`);
    return changes;
};

// the command comes from the repo's fo.project.json: show it and ask first (--yes runs it); asked once per run
const restartAnswers = new Map();
const restartTarget = async app => {
    if (!restartAnswers.has(app.restart)) {
        let run = false;
        try {
            ({ runRestart: run } = await require('../prompt').prompt({ type: 'confirm', name: 'runRestart', default: false, message: `Run the restart command "${app.restart}"?` }));
        } catch (e) {
            if (e.code !== 'ERR_FOCTL_INPUT') throw e;
        }
        restartAnswers.set(app.restart, run);
    }
    if (!restartAnswers.get(app.restart)) return log.warn(`Restart skipped (pass --yes to run "${app.restart}"); restart the API server yourself so hooks load`);
    log.info(`Restarting: ${app.restart}`);
    try {
        execSync(app.restart, { stdio: 'inherit' });
    } catch (e) {
        log.warn(`The restart command failed (${e.status}); restart the API server yourself so hooks load`);
    }
};

// one batch of saved files -> just those changes on the target
const devPush = async (config, app, dir, rels) => {
    const plan = backend.devPlan(rels, dir);
    plan.services = rels.some(rel => services.FOLDERS.some(folder => String(rel).split(path.sep).join('/').startsWith(`${folder}/`)));
    plan.sites = rels.some(rel => String(rel).split(path.sep).join('/').startsWith(`${sites.FOLDER}/`));
    if (!plan.files.length && !plan.queries && !plan.routes && !plan.migrations.length && !plan.tables && !plan.settings && !plan.services && !plan.sites) return;
    const started = Date.now();
    const errors = backend.check(dir, { organisation: config.organisation, app: config.app }, { php: false }).errors.concat(services.check(dir).errors, sitesCheck(config, dir).errors);
    if (backend.phpAvailable()) plan.hooks.forEach(name => {
        const problem = backend.lintPhp(path.join(dir, backend.LAYOUT.hooks, `${name}.hook.php`));
        if (problem) errors.push(`${backend.LAYOUT.hooks}/${name}.hook.php: ${problem}`);
    });
    if (errors.length) {
        errors.forEach(e => log.error(e));
        return log.warn('Not pushed - fix the errors above and save again');
    }
    const local = backend.read(dir);
    const done = [];

    const keyApp = keyAppName(config, args.to || 'local');
    if (plan.files.length) {
        await importArchive(app, keyApp, backend.archiveSubset(dir, plan.files));
        done.push(`${plan.files.length} file(s)`);
    }
    if (plan.migrations.length) {
        const pending = backend.pendingMigrations(Object.fromEntries(plan.migrations.map(v => [v, local.migrations[v]])), await backendApi.fetchVersions(app));
        if (pending.length) {
            // the migration files and the new target; the database engine applies them
            const files = Object.fromEntries(pending.map(v => [`schema/${v}.json`, { filePath: path.join(dir, backend.LAYOUT.migrations, `${v}.json`) }]));
            const result = await importArchive(app, keyApp, files, {}, { schemaRequired: pending[pending.length - 1] });
            assertImported(app, { schema: true }, result);
            reportImport(app, result);
            done.push(`migration ${pending.join(', ')}`);
        }
    }
    if (plan.tables) {
        const left = promote.schemaSteps(local.tables, await backendApi.fetchTables(app));
        if (left.steps.length) log.warn(`${backend.LAYOUT.tables}/ differs from ${label(app)} by ${left.steps.length} step(s) - not applied while you edit; run "foctl backend push --to ${args.to || 'local'}" to turn them into a migration`);
    }
    if (plan.queries) {
        const result = await backendApi.pushQueries(app, local.queries);
        done.push(`queries (${result.total}, published)`);
    }
    if (plan.routes) {
        const routes = backend.diff({ tables: {}, migrations: {}, queries: {}, hooks: {}, routes: local.routes }, { routes: await backendApi.fetchRoutes(app) }).routes;
        const count = await backendApi.pushRoutes(app, local.routes, routes);
        if (count) done.push(`${count} route(s)`);
    }
    if (plan.settings) {
        const wanted = backend.settingsFor(local, args.to || 'local');
        const serverConfig = await backendApi.fetchConfig(app);
        const keys = backend.diffSettings(wanted, serverConfig);
        if (keys.length) {
            await backendApi.pushSettings(app, backend.settingsPayload(keys, wanted, serverConfig));
            const kept = reportSettings(app, keys, backend.diffSettings(wanted, await backendApi.fetchConfig(app)));
            if (kept.length < keys.length) done.push(`settings (${keys.filter(key => !kept.includes(key)).join(', ')})`);
        }
    }
    if (plan.services) {
        const target = args.to || 'local';
        const result = await servicesChanges(config, target, app);
        if (result) {
            const planned = services.plan(result.wanted, result.server, result.changes, { secrets: services.readSecrets(services.secretsFile(config.root, target)), ids: result.ids });
            const noRoute = planned.requests.some(r => r.path === '/v2/schedulers' && r.method === 'PUT')
                ? services.missingJobRoutes(result.wanted.jobs, Object.keys(await backendApi.fetchRoutes(app))) : [];
            if (planned.missing.length) log.warn(`Not pushed - secrets missing: ${planned.missing.join(', ')} (${services.secretsFile(config.root, target)})`);
            else if (noRoute.length) log.warn(`Not pushed - ${label(app)} has no route for ${noRoute.map(([job, svc]) => `${job} (${svc})`).join(', ')}`);
            else if (planned.requests.length) {
                await servicesApi.sendPlan(app, planned.requests, result.ids);
                done.push(planned.requests.map(r => r.label).join(', '));
            }
        }
    }
    if (plan.sites) {
        const result = await sitesChanges(config, args.to || 'local', app);
        if (result && sites.hasChanges(result.changes)) {
            await pushSites(app, result);
            done.push(`site config (${Object.entries(result.changes).filter(([, keys]) => keys && keys.length).map(([name]) => name).join(', ')})`);
        }
    }
    if (plan.hooks.length && app.restart) await restartTarget(app);
    if (done.length) log.success(`${new Date().toLocaleTimeString()} pushed ${done.join(', ')} to ${label(app)} (${Date.now() - started} ms)${plan.hooks.length && !app.restart ? ' - restart the API server for hook changes' : ''}`);
};

class Staging {
    // foctl backend staging create [--name <app>] - replicates the live app, structure only: no rows, no variables
    static async create() {
        const config = loadProject();
        const name = String(args.name || config.staging || `${config.app}-staging`);
        if (!(await confirmOrStop(`Create ${config.organisation}/${name} as a structure-only copy of ${config.organisation}/${config.app}?`))) return;
        await httpClient('POST', '/application/replicate', { name, organisation: config.organisation, fromApp: config.app, fromOrg: config.organisation, includeDB: true, type: 0 },
            await appFor(config, 'live'));
        // a replica's imports are signed with its source app's key
        const live = project.target(config, 'live');
        config.targets = Object.assign({}, config.targets || {}, { staging: { env: live.env || undefined, app: name, replicaOf: live.appName, apiHost: live.apiHost } });
        delete config.staging;
        project.write(config.root, config);
        log.success(`Created ${config.organisation}/${name}; ${project.FILE} now points "staging" at it`);
    }
}

class Backend {
    // foctl backend pull [--from live|staging] - server tables, queries, hooks, services and site SEO config -> backend/
    static async pull() {
        const config = loadProject();
        const app = await appFor(config, args.from || 'live');
        const state = await fetchAsLive(config, app);
        const dir = project.backendDir(config);
        backend.write(dir, Object.assign({}, state, { settings: backend.pickSettings(state.config), settingsTarget: args.from || 'live' }));

        // controllers, workflows and templates come from an export; without one (it needs an admin), controllers one by one
        let files = null;
        try {
            files = await exportedFiles(app);
        } catch (e) {
            log.warn(`Could not export ${label(app)} (${e.message || e}): workflows and templates not pulled, controllers fetched one by one`);
        }
        if (files) {
            Object.entries(files).forEach(([rel, data]) => {
                fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
                fs.writeFileSync(path.join(dir, rel), data);
            });
        } else {
            const missing = [];
            const controllers = await backendApi.fetchControllers(app, backend.routeControllers(state.routes),
                (name, why) => missing.push(why ? `${name} (${why})` : name), backend.controllerMethods(state.routes));
            backend.write(dir, { controllers });
            if (missing.length) log.warn(`Controllers routes.json names but ${label(app)} has no file for: ${missing.join(', ')}`);
        }
        const pulledFiles = Object.keys(backend.fileFingerprint(dir)).filter(rel => files ? rel in files : rel.startsWith(`${backend.LAYOUT.controllers}/`));
        const countIn = folder => pulledFiles.filter(rel => rel.startsWith(`${folder}/`)).length;
        // a part goes in backend/ when backend/ already manages it or the server has something for it
        const managed = Object.keys(services.read(dir).parts);
        const fetched = await servicesApi.fetchServices(app, services.PARTS.map(part => part.key));
        const keep = Object.fromEntries(Object.entries(fetched.server).filter(([key, value]) => services.PARTS.some(p => p.key === key)
            && (managed.includes(key) || services.hasContent(key, value))));
        services.write(dir, keep, args.from || 'live');
        // a site goes in backend/sites/ when it is managed there already or its config has SEO values
        const managedSites = Object.keys(sites.read(dir).sites);
        const siteNames = [...new Set(project.siteNames(config).concat(managedSites))];
        const fetchedSites = siteNames.length ? await sitesApi.fetchSites(app, siteNames) : { server: {}, unavailable: {} };
        const keepSites = Object.fromEntries(Object.entries(fetchedSites.server).filter(([name, value]) => managedSites.includes(name) || Object.keys(value).length));
        sites.write(dir, keepSites, args.from || 'live');
        Object.entries(fetchedSites.unavailable).forEach(([name, message]) => log.warn(`site ${name} not pulled: ${message}`));
        // only the files just written match the server; others keep their last-push state
        const written = Object.fromEntries(Object.entries(backend.fileFingerprint(dir))
            .filter(([rel]) => rel.startsWith(`${backend.LAYOUT.hooks}/`) || pulledFiles.includes(rel)));
        saveSnapshot(app, state, Object.assign({}, (readSnapshot(app) || {}).files || {}, written), fetched.server, fetchedSites.server);
        if (Object.keys(keep).length) log.info(`Also pulled: ${Object.keys(keep).join(', ')}`);
        if (Object.keys(keepSites).length) log.info(`Site config pulled: ${Object.keys(keepSites).join(', ')}`);
        // schedulers always get a line: the platform's own jobs are left out on purpose
        if (fetched.unavailable.jobs) log.warn(`Scheduler not pulled: ${fetched.unavailable.jobs}`);
        else {
            const all = ((fetched.raw.jobs || {}).jobs || []);
            const own = Object.keys(fetched.server.jobs || {}).length;
            log.info(`Scheduler: ${own} app job(s) pulled${all.length > own ? `, ${all.length - own} platform job(s) left out (they belong to the platform)` : ''}`);
        }
        Object.entries(fetched.unavailable).filter(([key]) => managed.includes(key)).forEach(([key, message]) => log.warn(`${key} not pulled: ${message}`));
        log.success(`Pulled ${label(app)}: ${Object.keys(state.tables).length} tables, ${Object.keys(state.queries).length} queries, ${Object.keys(state.hooks).length} hooks, ${Object.keys(state.routes).length} routes, ${countIn(backend.LAYOUT.controllers)} controllers${files ? `, ${countIn(backend.LAYOUT.workflows)} workflow files, ${countIn(backend.LAYOUT.templates)} templates` : ''}`);
        if (state.queryState.draft) log.warn('The server has unpublished query changes; they were pulled as they are');
    }

    // foctl backend check - local only
    static async check() {
        const config = loadProject();
        const result = backend.check(project.backendDir(config), { organisation: config.organisation, app: config.app });
        const servicesResult = services.check(project.backendDir(config));
        const sitesResult = sitesCheck(config, project.backendDir(config));
        result.errors.push(...servicesResult.errors, ...sitesResult.errors);
        result.warnings.push(...servicesResult.warnings, ...sitesResult.warnings);
        result.warnings.forEach(w => log.warn(w));
        result.errors.forEach(e => log.error(e));
        if (args.json) log.json(result);
        if (result.errors.length) {
            process.exitCode = 1;
            return;
        }
        log.success(`backend/ looks right${result.warnings.length ? ` (${result.warnings.length} warning(s))` : ''}`);
    }

    // foctl backend diff [--to live|staging]
    static async diff() {
        const config = loadProject();
        const app = await appFor(config, args.to || 'live');
        const local = backend.read(project.backendDir(config));
        if (local.errors.length) throw new Error(local.errors.join('\n'));
        const server = await fetchAsLive(config, app);
        const changes = backend.diff(local, server);
        changes.settings = settingsChanges(local, args.to || 'live', server);
        printChanges(app, changes);
        const servicesResult = await servicesChanges(config, args.to || 'live', app);
        printServices(servicesResult);
        const sitesResult = await sitesChanges(config, args.to || 'live', app);
        printSites(sitesResult);
        if (args.json) log.json(Object.assign({}, changes, { services: servicesResult && servicesResult.changes, sites: sitesResult && sitesResult.changes }));
    }

    /**
     * foctl backend pack [--to <target>] [--out backend.zip] - the import archive push would send, written to a file
     * (also importable with "foctl app import" or the console's Import page). With --to the queries are merged over that
     * app's set and the schema target is set only when it has pending migrations; without it the archive holds backend/ as is
     * (its queries replace the app's set on import).
     */
    static async pack() {
        const config = loadProject();
        const dir = project.backendDir(config);
        const errors = backend.check(dir, { organisation: config.organisation, app: config.app }).errors;
        if (errors.length) {
            errors.forEach(e => log.error(e));
            throw new Error('Fix the errors above (foctl backend check) before packing');
        }
        const local = backend.read(dir);
        const name = args.to || null;
        const versions = Object.keys(local.migrations).sort(promote.compareVersions);
        let options = { queries: local.queries, routes: local.routes, schemaRequired: versions[versions.length - 1] || null };
        if (name) {
            const server = await fetchAsLive(config, await appFor(config, name));
            const pending = backend.pendingMigrations(local.migrations, server.versions);
            options = { queries: Object.assign({}, server.queries, local.queries), routes: local.routes, schemaRequired: pending[pending.length - 1] || null };
        } else {
            log.warn('No --to: the archive\'s queries replace the app\'s whole set when imported');
        }
        const built = backend.pack(dir, local, options);
        const keyApp = name ? keyAppName(config, name) : config.app;
        const meta = Object.assign({ self: promote.selfKey(config.organisation, keyApp), directories: backend.archiveDirectories(built.files) }, built.meta);
        const out = path.resolve(String(args.out || `${config.app}-backend.zip`));
        await Transfer.writeArchive(out, meta, built.files, built.rootFiles);
        log.success(`Wrote ${out}: ${Object.keys(built.files).length} file(s), ${Object.keys(options.queries || {}).length} queries, ${Object.keys(options.routes || {}).length} routes${built.meta.schemaRequired ? `, schema target ${built.meta.schemaRequired}` : ''}`);
    }

    // foctl backend push --to local|staging|live [--dry-run] [--yes] [--draft] [--prune] [--force]
    static async push() {
        const config = loadProject();
        await pushTarget(config, args.to || project.DEFAULT_TARGET, { dryRun: !!args['dry-run'], yes: !!args.yes, force: !!args.force,
            prune: !!args.prune, draft: !!args.draft, json: !!args.json });
    }

    /**
     * foctl backend dev [--to local] [--no-initial] - watches backend/ and pushes each change to the target as it is saved;
     * runs the target's "restart" command after hook changes (hooks only load on restart). Local only unless --force.
     */
    static async dev() {
        const config = loadProject();
        const name = args.to || 'local';
        if (name !== 'local' && !args.force) throw new Error(`dev pushes on every save, so it only runs against "local" - pass --force to point it at ${name}`);
        const app = await appFor(config, name);
        const dir = project.backendDir(config);
        if (args.initial !== false) await pushTarget(config, name, { yes: true, force: true });
        log.title(`Watching ${path.relative(process.cwd(), dir) || dir} -> ${label(app)} (Ctrl+C to stop)`);
        if (!app.restart) log.info(`No restart command for "${name}": hook changes load after you restart the API server (set targets.${name}.restart)`);

        let queued = new Set();
        let timer = null;
        let running = Promise.resolve();
        const flush = () => {
            const rels = [...queued];
            queued = new Set();
            running = running.then(() => devPush(config, app, dir, rels)).catch(e => log.error(e.message || String(e)));
        };
        fs.watch(dir, { recursive: true }, (event, filename) => {
            if (!filename) return;
            queued.add(filename);
            clearTimeout(timer);
            timer = setTimeout(flush, 400);
        });
        await new Promise(() => {});
    }

    static staging = Staging;
}

module.exports = Backend;
