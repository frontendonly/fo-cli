// Export/import/promote helpers - mirrors the admin console's Export options and the server's import archive format.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATABASE_TYPES = { none: -1, structure: 0, data: 1 };
const INCLUDES = ['dir', 'var', 'config', 'sites'];
const SKIPS = ['files', 'functions', 'schema', 'sessions', 'templates', 'www'];
// same defaults as the console's Export page
const EXPORT_DEFAULTS = { database: 'none', include: INCLUDES, skip: ['schema', 'sessions', 'www'] };
// local variables and configuration rarely belong on the target, so promote leaves them out
const PROMOTE_DEFAULTS = { database: 'structure', include: ['dir', 'sites'], skip: ['schema', 'sessions', 'www'] };
// workspace folders that become app files on the server
const WORKSPACE_DIRS = ['functions/hooks', 'functions/controller', 'templates'];

const toList = (value, fallback) => {
    if (value === undefined || value === null || value === true) return fallback;
    return String(value).split(',').map(item => item.trim()).filter(Boolean);
};

const assertKnown = (names, known, flag) => {
    const unknown = names.filter(name => !known.includes(name));
    if (unknown.length) throw new Error(`Unknown ${flag} value(s): ${unknown.join(', ')} - use ${known.join(', ')}`);
    return names;
};

// --database none|structure|data, --include dir,var,config,sites, --skip files,functions,schema,sessions,templates,www
const exportOptions = (args = {}, defaults = EXPORT_DEFAULTS) => {
    const database = String(args.database || defaults.database);
    if (!(database in DATABASE_TYPES)) throw new Error(`Unknown --database value: ${database} - use ${Object.keys(DATABASE_TYPES).join(', ')}`);
    const include = assertKnown(toList(args.include, defaults.include), INCLUDES, '--include');
    const skip = assertKnown(toList(args.skip, defaults.skip), SKIPS, '--skip');
    return {
        database: { format: 'json', type: DATABASE_TYPES[database] },
        includes: Object.fromEntries(INCLUDES.map(name => [name, include.includes(name)])),
        ignore: skip
    };
};

// the import accepts an archive only from the same org/app (Utils::getSelf on the server)
const selfKey = (organisation, appName) => crypto.createHash('sha1').update(`J${organisation}*${appName}`).digest('hex');

const columnsOf = table => ((table && table.columns) || [])[0] || {};
const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

// --rename users.email=contactEmail,orders.qty=quantity
const parseRenames = value => toList(value, []).reduce((accum, item) => {
    const match = /^([^.=]+)\.([^=]+)=(.+)$/.exec(item);
    if (!match) throw new Error(`Invalid --rename "${item}" - use table.oldColumn=newColumn`);
    (accum[match[1]] = accum[match[1]] || {})[match[2]] = match[3];
    return accum;
}, {});

/**
 * Migration steps that turn the server's tables into the workspace's: `create` for new tables, `alter` for column,
 * index and key changes, and a `create` + `forceCreate` carrying only events/policies when those differ.
 * Dropped columns are destructive and are only included with allowDrop.
 */
const schemaSteps = (localTables = {}, serverTables = {}, { renames = {}, allowDrop = false } = {}) => {
    const steps = [];
    const destructive = [];
    const warnings = [];

    Object.keys(serverTables).filter(name => !localTables[name]).forEach(name => {
        warnings.push(`Table ${name} exists on the server but not in the workspace - it is left as is`);
    });

    Object.keys(localTables).forEach(name => {
        const local = localTables[name] || {};
        const server = serverTables[name];
        if (!server) {
            steps.push({ type: 'create', config: { schema: Object.assign({}, local, { TBL_NAME: name }) } });
            return;
        }

        const columns = [];
        const localColumns = columnsOf(local);
        const serverColumns = Object.assign({}, columnsOf(server));
        Object.entries(renames[name] || {}).forEach(([oldName, newName]) => {
            if (!serverColumns[oldName] || !localColumns[newName]) {
                throw new Error(`Cannot rename ${name}.${oldName} to ${newName}: ${oldName} must exist on the server and ${newName} in the workspace`);
            }
            columns.push({ type: 'rename', name: oldName, definition: newName });
            serverColumns[newName] = serverColumns[oldName];
            delete serverColumns[oldName];
        });

        Object.keys(localColumns).forEach(column => {
            if (!same(localColumns[column], serverColumns[column])) {
                columns.push({ type: 'column', name: column, definition: localColumns[column] });
            }
        });
        Object.keys(serverColumns).filter(column => !(column in localColumns)).forEach(column => {
            destructive.push(`${name}.${column}`);
            if (allowDrop) columns.push({ type: 'drop', name: column });
        });

        const localIndex = local.index || {};
        const serverIndex = server.index || {};
        Object.keys(localIndex).forEach(field => {
            if (!same(localIndex[field], serverIndex[field])) columns.push({ type: 'index', name: field, definition: localIndex[field] });
        });
        Object.keys(serverIndex).filter(field => !(field in localIndex) && field in localColumns).forEach(field => {
            columns.push({ type: 'index', name: field, definition: false });
        });

        if (local.primaryKey && local.primaryKey !== server.primaryKey) columns.push({ type: 'primary', name: local.primaryKey });

        const localForeign = local.foreignKey || {};
        const serverForeign = server.foreignKey || {};
        Object.keys(localForeign).forEach(field => {
            if (localForeign[field] !== serverForeign[field]) columns.push({ type: 'foreign', name: field, definition: localForeign[field] });
        });
        Object.keys(serverForeign).filter(field => !(field in localForeign) && field in localColumns).forEach(field => {
            columns.push({ type: 'foreign', name: field, definition: '' });
        });

        Object.keys(local.allowedMode || {}).filter(mode => !(server.allowedMode || {})[mode]).forEach(mode => {
            columns.push({ type: 'mode', name: mode });
        });

        if (columns.length) steps.push({ type: 'alter', config: { name, columns } });

        const keyed = ['events', 'policies'].filter(key => key in local && !same(local[key], server[key]));
        if (keyed.length) {
            const schema = { TBL_NAME: name };
            keyed.forEach(key => { schema[key] = local[key]; });
            steps.push({ type: 'create', config: { forceCreate: true, schema } });
        }
    });

    return { steps, destructive, warnings };
};

const compareVersions = (a, b) => {
    const pa = String(a).split('.').map(Number);
    const pb = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const diff = (pa[i] || 0) - (pb[i] || 0);
        if (diff) return diff;
    }
    return 0;
};

// the patch after the newest version the app has applied or has on disk
const nextVersion = (info = {}) => {
    const known = [info.current, info.required].concat(info.availableVersions || []).filter(v => /^\d+(\.\d+)*$/.test(String(v || '')));
    if (!known.length) return '1.0.0';
    const [major = 0, minor = 0, patch = 0] = known.sort(compareVersions).pop().split('.').map(Number);
    return `${major}.${minor}.${patch + 1}`;
};

const walk = (dir, rel = '') => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.name !== '.DS_Store')
        .flatMap(entry => {
            const relPath = rel ? `${rel}/${entry.name}` : entry.name;
            return entry.isDirectory() ? walk(path.join(dir, entry.name), relPath) : [relPath];
        });
};

/**
 * Archive entries in the server's export format. Meta paths are relative to the app's files root and listed so that
 * the importer (which walks them in reverse) creates each folder before its files: files first, then folders deepest first.
 */
const archiveEntries = (appDir, extraFiles = {}) => {
    const files = {};
    WORKSPACE_DIRS.forEach(folder => {
        walk(path.join(appDir, folder)).forEach(rel => { files[`${folder}/${rel}`] = { filePath: path.join(appDir, folder, rel) }; });
    });
    Object.entries(extraFiles).forEach(([rel, content]) => { files[rel] = { content }; });

    const folders = new Set();
    Object.keys(files).forEach(rel => {
        const parts = rel.split('/');
        for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
    });
    const depth = rel => rel.split('/').length;
    const directories = Object.keys(files).map(rel => ({ path: rel, isFile: true }))
        .concat([...folders].sort((a, b) => depth(b) - depth(a)).map(rel => ({ path: rel, isFile: false })));
    return { files, directories };
};

module.exports = {
    DATABASE_TYPES, INCLUDES, SKIPS, EXPORT_DEFAULTS, PROMOTE_DEFAULTS, WORKSPACE_DIRS,
    exportOptions, selfKey, parseRenames, schemaSteps, nextVersion, compareVersions, archiveEntries
};
