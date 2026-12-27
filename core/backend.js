// An app's backend/ folder in its repo: read, write, compare with the server, and check locally. No network here.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const promote = require('./promote');

const STEP_TYPES = ['create', 'drop', 'rename', 'truncate', 'clone', 'rebuildIndex', 'alter', 'backfill', 'insert', 'upsert', 'update', 'delete', 'undelete'];
const VERSION_FILE = /^(\d+\.\d+\.\d+)\.json$/;
const SYSTEM_HOOKS = ['app', 'users'];
// platform collections (e.g. __app__/users) belong to the platform: not a table, ref or hook of the app
const isPlatformTable = name => String(name).startsWith('__app__/');
// server bookkeeping that differs per app and per write; never part of a table's definition
const VOLATILE_TABLE_KEYS = ['_hash', '_previousHash', '_records', 'lastModified', 'lastSyncedDate', 'created', 'lastInsertId',
    'action', 'proc', 'DB_NAME', 'data'];
// where each part lives in backend/ (foctl new, pull and the import all follow this)
const LAYOUT = {
    ref: 'database/ref.json',
    tables: 'database/tables',
    migrations: 'database/migrations',
    queries: 'database/queries',
    hooks: 'database/hooks',
    routes: 'api/routes.json',
    controllers: 'api/controllers',
    workflows: 'workflows',
    templates: 'templates',
    settings: 'app'
};

// app settings pushed through PUT /application/configuration; whole sections, except database where only these keys go
// (what GET /application/configuration returns, so a push can be checked against it)
const SETTINGS_KEYS = ['access_token_time', 'refresh_token_time', 'maximumTokenPerUser', 'maximumLoginAttempt', 'maximumAccountLockTimeout',
    'passwordExpiry', 'services', 'policies', 'authentication', 'whitelistedDomains', 'denyList', 'binPaths', 'database'];
const DATABASE_SETTINGS = ['storedQueriesOnly', 'connectionPool'];
// values that differ per environment: pull writes them to settings.<target>.json
const TARGET_SETTINGS = ['whitelistedDomains', 'denyList', 'binPaths'];
// the app's own keys and the engine's bookkeeping: never in a repo
const PRIVATE_SETTINGS = ['api_key', 'api_secret', 'nonce', 'ref', '_', 'time', 'replicas', 'authAppsRefs', 'published', 'version',
    'token_signing', 'tokenSigning', 'canCreateApplication', 'isProductionPhase'];
const settingsFile = target => target ? `${LAYOUT.settings}/settings.${target}.json` : `${LAYOUT.settings}/settings.json`;
// backend/ folder -> path in the platform's app folder (what the import archive carries)
const FILE_DIRS = {
    [LAYOUT.hooks]: 'functions/hooks',
    [LAYOUT.controllers]: 'functions/controller',
    [LAYOUT.workflows]: 'functions/workflows',
    [LAYOUT.templates]: 'templates'
};
// export archive entry ("directories/<platform path>") -> backend/ path, for the files pull takes from an export;
// hooks come through the hooks API instead (it renames a staging copy's classes)
const PULLED_FROM_EXPORT = [LAYOUT.controllers, LAYOUT.workflows, LAYOUT.templates];
const exportEntryToBackend = name => {
    const rel = String(name).replace(/^directories\/+/, '').replace(/^\/+/, '');
    if (rel === String(name) || rel.split('/').some(part => !part || part === '.' || part === '..')) return null;
    const folder = PULLED_FROM_EXPORT.find(f => rel.startsWith(`${FILE_DIRS[f]}/`));
    if (!folder) return null;
    const rest = rel.slice(FILE_DIRS[folder].length + 1);
    return /(^|\/)\.DS_Store$/.test(rest) ? null : `${folder}/${rest}`;
};

const fileDirOf = rel => Object.keys(FILE_DIRS).find(prefix => rel.startsWith(`${prefix}/`)) || null;

const readJsonDir = (dir, errors, label = path.basename(dir)) => {
    const out = {};
    if (!fs.existsSync(dir)) return out;
    fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort().forEach(name => {
        try {
            out[name.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf-8'));
        } catch (e) {
            errors.push(`${label}/${name}: not valid JSON (${e.message})`);
        }
    });
    return out;
};

// tables may sit in folders: a namespaced table such as "__app__/users" is database/tables/__app__/users.json
const readTables = (dir, errors, prefix = '') => {
    const out = {};
    if (!fs.existsSync(dir)) return out;
    fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).forEach(entry => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return Object.assign(out, readTables(full, errors, `${prefix}${entry.name}/`));
        if (!entry.name.endsWith('.json')) return;
        const name = `${prefix}${entry.name.slice(0, -5)}`;
        try {
            out[name] = JSON.parse(fs.readFileSync(full, 'utf-8'));
        } catch (e) {
            errors.push(`${LAYOUT.tables}/${name}.json: not valid JSON (${e.message})`);
        }
    });
    return out;
};

// hooks follow the same folder rule as tables: "__app__/users" is database/hooks/__app__/users.hook.php
const readHooks = (dir, prefix = '') => {
    const out = {};
    if (!fs.existsSync(dir)) return out;
    fs.readdirSync(dir, { withFileTypes: true }).forEach(entry => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return Object.assign(out, readHooks(full, `${prefix}${entry.name}/`));
        if (entry.name.endsWith('.hook.php')) out[`${prefix}${entry.name.slice(0, -'.hook.php'.length)}`] = fs.readFileSync(full, 'utf-8');
    });
    return out;
};

const read = dir => {
    const errors = [];
    const hooksDir = path.join(dir, LAYOUT.hooks);
    const hooks = readHooks(hooksDir);
    const migrationsDir = path.join(dir, LAYOUT.migrations);
    const migrations = {};
    if (fs.existsSync(migrationsDir)) {
        fs.readdirSync(migrationsDir).filter(name => name.endsWith('.json')).forEach(name => {
            const match = VERSION_FILE.exec(name);
            if (!match) return errors.push(`${LAYOUT.migrations}/${name}: name it <major>.<minor>.<patch>.json`);
            try {
                migrations[match[1]] = JSON.parse(fs.readFileSync(path.join(migrationsDir, name), 'utf-8'));
            } catch (e) {
                errors.push(`${LAYOUT.migrations}/${name}: not valid JSON (${e.message})`);
            }
        });
    }
    const readJson = (rel, fallback) => {
        const file = path.join(dir, rel);
        if (!fs.existsSync(file)) return fallback;
        try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (e) { errors.push(`${rel}: not valid JSON (${e.message})`); return fallback; }
    };
    const settingsTargets = {};
    const settingsDir = path.join(dir, LAYOUT.settings);
    if (fs.existsSync(settingsDir)) {
        fs.readdirSync(settingsDir).map(name => /^settings\.([\w-]+)\.json$/.exec(name)).filter(Boolean)
            .forEach(match => { settingsTargets[match[1]] = readJson(`${LAYOUT.settings}/${match[0]}`, {}); });
    }
    return {
        settings: readJson(settingsFile(null), null),
        settingsTargets,
        ref: readJson(LAYOUT.ref, null),
        routes: readJson(LAYOUT.routes, {}),
        tables: readTables(path.join(dir, LAYOUT.tables), errors),
        queries: readJsonDir(path.join(dir, LAYOUT.queries), errors, LAYOUT.queries),
        migrations,
        hooks,
        errors
    };
};

// API routes as the platform stores them (mapping.json): { "<method>/<path>": { controller, AUTH_TYPE, ... } }.
// The API speaks another shape (JFunctionsService::toJSON) and keeps only protection levels 0 and 3.
const ROUTE_DEFAULTS = { PROTECTED_API_LEVEL: 0, AUTH_TYPE: 0, description: '', payload: null, PROTECTED_API_ROLES: [], strictValidation: false,
    workflow: null, internal: false, requiredScopes: [], NO_CTRL: false, language: null };
const routeKey = /^[a-z]+\/\S*$/;

const routeToApi = (key, config) => {
    const [method, ...rest] = key.split('/');
    const api = Object.assign({}, config, { METHOD: method, URL: `/${rest.join('/')}`, PROTECTED_API: !!config.PROTECTED_API_LEVEL, CTRL_NAME: config.controller || '' });
    delete api.controller;
    delete api.PROTECTED_API_LEVEL;
    if (!api.operationId) api.operationId = method;
    return api;
};

const routeFromApi = api => {
    const config = Object.assign({}, api);
    const key = `${String(api.METHOD).toLowerCase()}${api.URL}`;
    config.PROTECTED_API_LEVEL = api.PROTECTED_API ? 3 : 0;
    if (api.CTRL_NAME) config.controller = api.CTRL_NAME;
    ['METHOD', 'URL', 'PROTECTED_API', 'CTRL_NAME', 'OLD_URL', 'OLD_METHOD'].forEach(k => delete config[k]);
    return [key, config];
};

// the fields the platform keeps, with its defaults, so a round trip through the API compares equal
const normalizeRoute = (key, config) => {
    const out = Object.assign({}, ROUTE_DEFAULTS, config);
    out.PROTECTED_API_LEVEL = out.PROTECTED_API_LEVEL ? 3 : 0;
    out.AUTH_TYPE = Number(out.AUTH_TYPE) || 0;
    if (!out.payload || (typeof out.payload === 'object' && !Object.keys(out.payload).length)) out.payload = null;
    if (out.PROTECTED_API_ROLES == null) out.PROTECTED_API_ROLES = [];
    if (!out.workflow) out.operationId = out.operationId || key.split('/')[0];
    else ['controller', 'operationId', 'NO_CTRL', 'language'].forEach(k => delete out[k]);
    return out;
};

// shared settings with a target's file over them (sections replace; database keys merge)
const settingsFor = (local, target) => {
    const base = local.settings || {};
    const over = (local.settingsTargets || {})[target] || {};
    if (!local.settings && !Object.keys(over).length) return null;
    const merged = Object.assign({}, base, over);
    if (base.database || over.database) merged.database = Object.assign({}, base.database || {}, over.database || {});
    return merged;
};

// the pushable part of an app's configuration (GET /application/configuration)
const pickSettings = config => {
    const out = {};
    SETTINGS_KEYS.filter(key => key in (config || {})).forEach(key => {
        out[key] = key === 'database'
            ? Object.fromEntries(DATABASE_SETTINGS.filter(k => k in (config.database || {})).map(k => [k, config.database[k]]))
            : config[key];
    });
    if (out.database && !Object.keys(out.database).length) delete out.database;
    return out;
};

// local ⊆ server: a local object only has to match the keys it lists (the server fills defaults); scalars compare as text
const covers = (server, local) => {
    if (Array.isArray(local)) return Array.isArray(server) && same(local, server);
    if (local && typeof local === 'object') return !!server && typeof server === 'object' && Object.keys(local).every(k => covers(server[k], local[k]));
    return String(local) === String(server);
};

// settings sections that differ from the server's
const diffSettings = (local, serverConfig) => local
    ? Object.keys(local).filter(key => SETTINGS_KEYS.includes(key) && !covers((serverConfig || {})[key], local[key]))
    : [];

// what PUT /application/configuration gets: changed sections whole; database = the server's section with ours over it
const settingsPayload = (keys, local, serverConfig) => Object.fromEntries(keys.map(key => [key,
    key === 'database' ? Object.assign({}, (serverConfig || {}).database || {}, local.database) : local[key]]));

// entries named ".something" (e.g. ".collections/.default") are the platform's own, not tables
const onlyTables = tables => Object.fromEntries(Object.entries(tables || {}).filter(([name]) => !name.startsWith('.') && !isPlatformTable(name)));

const cleanTable = table => {
    const copy = JSON.parse(JSON.stringify(table || {}));
    VOLATILE_TABLE_KEYS.forEach(key => delete copy[key]);
    return copy;
};

const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};

// the database ref kept in the repo: the tables the database registers (its resource manifest, minus the server's
// sync bookkeeping). The engine's own settings and the app's keys stay on the server.
const refOf = registered => ({ tables: Object.keys(onlyTables(registered || {})).sort() });

// server state -> backend/ (ref, tables, queries, hooks, routes); files for things the server doesn't have are left alone
// the controller files routes.json names: routes with their own controller (not NO_CTRL, not a workflow)
const routeControllers = routes => [...new Set(Object.values(routes || {})
    .filter(config => config && config.controller && !config.NO_CTRL && !config.workflow).map(config => String(config.controller)))].sort();

// a route method per controller: /functions/implementation requires one alongside ext (only other languages use it)
const controllerMethods = routes => {
    const out = {};
    Object.entries(routes || {}).forEach(([key, config]) => {
        if (config && config.controller && !out[config.controller]) out[config.controller] = key.split('/')[0];
    });
    return out;
};

const write = (dir, { tables = {}, queries = {}, hooks = {}, routes = null, registered = null, settings = null, settingsTarget = null, controllers = {} }) => {
    if (settings) {
        const shared = Object.fromEntries(Object.entries(settings).filter(([key]) => !TARGET_SETTINGS.includes(key)));
        const perTarget = Object.fromEntries(Object.entries(settings).filter(([key]) => TARGET_SETTINGS.includes(key)));
        writeJson(path.join(dir, settingsFile(null)), shared);
        if (settingsTarget && Object.keys(perTarget).length) writeJson(path.join(dir, settingsFile(settingsTarget)), perTarget);
    }
    if (registered) writeJson(path.join(dir, LAYOUT.ref), refOf(registered));
    if (routes) writeJson(path.join(dir, LAYOUT.routes), Object.fromEntries(Object.keys(routes).sort().map(key => [key, routes[key]])));
    Object.entries(onlyTables(tables)).forEach(([name, table]) => {
        const file = path.join(dir, LAYOUT.tables, ...String(name).split('/').map(safeName)) + '.json';
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeJson(file, cleanTable(table));
    });
    Object.entries(queries).forEach(([id, query]) => writeJson(path.join(dir, LAYOUT.queries, `${safeName(id)}.json`), query));
    Object.entries(hooks).forEach(([name, code]) => {
        const file = path.join(dir, LAYOUT.hooks, ...String(name).split('/').map(safeName)) + '.hook.php';
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, code);
    });
    // a controller name may have folders (admin/Users); each segment is checked
    Object.entries(controllers).forEach(([name, code]) => {
        const file = path.join(dir, LAYOUT.controllers, ...String(name).split('/').map(safeName)) + '.php';
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, code);
    });
};

const safeName = name => {
    if (typeof name !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(name) || name === '.' || name === '..') {
        throw new Error(`Refusing to use unsafe name in a path: ${JSON.stringify(name)}`);
    }
    return name;
};

// key order is not a difference (the server writes JSON in its own order)
const canonical = value => Array.isArray(value) ? value.map(canonical)
    : (value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value);
const same = (a, b) => JSON.stringify(canonical(a === undefined ? null : a)) === JSON.stringify(canonical(b === undefined ? null : b));
const sameCode = (a, b) => String(a || '').replace(/\s+$/gm, '').trim() === String(b || '').replace(/\s+$/gm, '').trim();
const hash = value => crypto.createHash('sha1').update(typeof value === 'string' ? value.replace(/\s+$/gm, '').trim() : JSON.stringify(canonical(value))).digest('hex');

// a fingerprint per item, kept after a pull so a push can tell what changed on the server since
const fingerprint = ({ tables = {}, queries = {}, hooks = {}, routes = {} }) => ({
    tables: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, hash(cleanTable(v))])),
    queries: Object.fromEntries(Object.entries(queries).map(([k, v]) => [k, hash(v)])),
    hooks: Object.fromEntries(Object.entries(hooks).map(([k, v]) => [k, hash(v)])),
    routes: Object.fromEntries(Object.entries(routes || {}).map(([k, v]) => [k, hash(normalizeRoute(k, v))]))
});

const pendingMigrations = (local = {}, server = {}) => {
    const applied = server.current || '0.0.0';
    return Object.keys(local).filter(v => promote.compareVersions(v, applied) > 0).sort(promote.compareVersions);
};

/**
 * What a push would change: pending migrations, then table differences left over, queries and hooks.
 * `server` is { tables, queries, hooks, versions }.
 */
const diff = (local, server) => {
    const pending = pendingMigrations(local.migrations, server.versions);
    const tables = promote.schemaSteps(local.tables, server.tables || {});
    const queries = { added: [], changed: [], serverOnly: [] };
    Object.keys(local.queries).forEach(id => {
        if (!(id in (server.queries || {}))) queries.added.push(id);
        else if (!same(local.queries[id], server.queries[id])) queries.changed.push(id);
    });
    Object.keys(server.queries || {}).filter(id => !(id in local.queries)).forEach(id => queries.serverOnly.push(id));
    const hooks = { added: [], changed: [] };
    Object.keys(local.hooks).forEach(name => {
        if (!(name in (server.hooks || {}))) hooks.added.push(name);
        else if (!sameCode(local.hooks[name], server.hooks[name])) hooks.changed.push(name);
    });
    const routes = { added: [], changed: [], serverOnly: [] };
    const serverRoutes = server.routes || {};
    Object.keys(local.routes || {}).forEach(key => {
        if (!(key in serverRoutes)) routes.added.push(key);
        else if (!same(normalizeRoute(key, local.routes[key]), normalizeRoute(key, serverRoutes[key]))) routes.changed.push(key);
    });
    Object.keys(serverRoutes).filter(key => !(key in (local.routes || {}))).forEach(key => routes.serverOnly.push(key));
    // tables the database registers vs database/ref.json (reported; migrations are what register tables)
    const listed = ((local.ref || {}).tables) || [];
    const registered = Object.keys(onlyTables(server.registered || {}));
    const ref = local.ref && server.registered
        ? { notListed: registered.filter(t => !listed.includes(t)), notRegistered: listed.filter(t => !registered.includes(t)) }
        : { notListed: [], notRegistered: [] };
    return { pending, tables, queries, hooks, routes, ref };
};

// items both changed locally (vs the server now) and changed on the server since the last pull
const conflicts = (changes, snapshot, server) => {
    if (!snapshot) return [];
    const now = fingerprint(server);
    const out = [];
    changes.queries.changed.forEach(id => { if (snapshot.queries && snapshot.queries[id] !== now.queries[id]) out.push(`query ${id}`); });
    changes.hooks.changed.forEach(name => { if (snapshot.hooks && snapshot.hooks[name] !== now.hooks[name]) out.push(`hook ${name}`); });
    ((changes.routes || {}).changed || []).forEach(key => { if (snapshot.routes && snapshot.routes[key] !== now.routes[key]) out.push(`route ${key}`); });
    return out;
};

const extendsError = queries => {
    for (const id of Object.keys(queries)) {
        const seen = [];
        let current = id;
        while (queries[current] && queries[current].extends) {
            if (seen.includes(current)) return `${id}: extends loop (${seen.concat(current).join(' -> ')})`;
            seen.push(current);
            current = queries[current].extends;
            if (!queries[current]) return `${id}: extends ${current}, which doesn't exist`;
        }
    }
    return null;
};

const phpAvailable = () => {
    try { execFileSync('php', ['-v'], { stdio: 'ignore' }); return true; } catch (e) { return false; }
};

/** Local checks, no server: { errors, warnings }. org/app give hooks' expected class names. */
const check = (dir, { organisation, app } = {}, { php = phpAvailable() } = {}) => {
    const local = read(dir);
    const errors = local.errors.slice();
    const warnings = [];
    const tableNames = Object.keys(local.tables);

    Object.entries(local.tables).forEach(([name, table]) => {
        // [] is a table without declared columns (rows are free-form)
        const columns = Array.isArray(table.columns) ? (table.columns[0] || {}) : null;
        const where = `${LAYOUT.tables}/${name}.json`;
        if (!columns || typeof columns !== 'object') errors.push(`${where}: "columns" must be [ { <column>: { type, ... } } ] or []`);
        else Object.entries(columns).forEach(([column, def]) => {
            if (!def || !def.type) errors.push(`${where}: column ${column} has no type`);
        });
        if (table.maxRecords != null && !(Number.isInteger(table.maxRecords) && table.maxRecords > 0)) errors.push(`${where}: "maxRecords" must be a positive whole number`);
        if (table.TBL_NAME && table.TBL_NAME !== name) errors.push(`${where}: TBL_NAME is "${table.TBL_NAME}", the file name says "${name}"`);
    });

    const checkSettings = (rel, values) => {
        if (!values || typeof values !== 'object' || Array.isArray(values)) return errors.push(`${rel}: must be an object of settings`);
        Object.keys(values).forEach(key => {
            if (PRIVATE_SETTINGS.includes(key)) errors.push(`${rel}: ${key} is the app's own and never goes in a repo`);
            else if (!SETTINGS_KEYS.includes(key)) errors.push(`${rel}: ${key} is not a pushable setting (${SETTINGS_KEYS.join(', ')})`);
        });
        Object.keys(values.database || {}).filter(k => !DATABASE_SETTINGS.includes(k))
            .forEach(k => errors.push(`${rel}: database.${k} belongs to the engine; only ${DATABASE_SETTINGS.join(', ')} are settings`));
        if (values.authentication !== undefined && (typeof values.authentication !== 'object' || Array.isArray(values.authentication))) errors.push(`${rel}: authentication must be an object`);
    };
    if (local.settings) checkSettings(settingsFile(null), local.settings);
    Object.entries(local.settingsTargets || {}).forEach(([name, values]) => checkSettings(settingsFile(name), values));

    if (local.ref) {
        const listed = Array.isArray(local.ref.tables) ? local.ref.tables : null;
        if (!listed) errors.push(`${LAYOUT.ref}: "tables" must be a list of table names`);
        else {
            listed.filter(name => !tableNames.includes(name)).forEach(name => warnings.push(`${LAYOUT.ref}: ${name} is registered but has no ${LAYOUT.tables}/${name}.json`));
            tableNames.filter(name => !listed.includes(name)).forEach(name => warnings.push(`${LAYOUT.tables}/${name}.json: not in ${LAYOUT.ref} - a migration has to create it`));
        }
    }

    Object.entries(local.migrations).forEach(([version, steps]) => {
        const where = `${LAYOUT.migrations}/${version}.json`;
        if (!Array.isArray(steps)) return errors.push(`${where}: must be a list of steps`);
        steps.forEach((step, i) => {
            if (!step || !STEP_TYPES.includes(step.type)) return errors.push(`${where} step ${i + 1}: type must be one of ${STEP_TYPES.join(', ')}`);
            const config = step.config || {};
            // on an existing table a migration's create adds/updates the columns it lists and keeps the others
            if (step.type === 'create' && !(config.schema || {}).TBL_NAME) errors.push(`${where} step ${i + 1}: create needs config.schema.TBL_NAME`);
            if (step.type === 'alter' && (!config.name || !Array.isArray(config.columns))) errors.push(`${where} step ${i + 1}: alter needs config.name and config.columns`);
            const nonEmpty = value => value && typeof value === 'object' && Object.keys(value).length > 0;
            if (['insert', 'upsert', 'update', 'delete', 'undelete', 'truncate'].includes(step.type) && !config.name) errors.push(`${where} step ${i + 1}: ${step.type} needs config.name`);
            if (['insert', 'upsert'].includes(step.type)) {
                if (config.select ? !(config.select || {}).from : !(Array.isArray(config.records) && config.records.length)) {
                    errors.push(`${where} step ${i + 1}: ${step.type} needs config.records (a non-empty list) or config.select with from`);
                }
            }
            if (['update', 'delete', 'undelete'].includes(step.type) && !nonEmpty(config.where)) errors.push(`${where} step ${i + 1}: ${step.type} needs a non-empty config.where${step.type === 'delete' ? ' (use truncate to empty a table)' : ''}`);
            if (step.type === 'update' && !nonEmpty(config.set)) errors.push(`${where} step ${i + 1}: update needs config.set`);
        });
    });

    const loop = extendsError(local.queries);
    if (loop) errors.push(`${LAYOUT.queries}/${loop}`);
    const knownTable = name => tableNames.includes(name) || String(name).startsWith('__app__/');
    Object.entries(local.queries).forEach(([id, query]) => {
        // a computed role list ("@context.allowedRoles") is the platform's own form
        if (query.allowedRoles !== undefined && !Array.isArray(query.allowedRoles) && !/^@/.test(String(query.allowedRoles))) {
            errors.push(`${LAYOUT.queries}/${id}.json: allowedRoles must be a list`);
        }
        if (query.extends) return;
        // a realtime query reads several tables at once
        const tables = query.tableName ? [query.tableName] : Object.keys(query.tables || {});
        if (!tables.length) return errors.push(`${LAYOUT.queries}/${id}.json: no tableName (or tables)`);
        tables.filter(name => tableNames.length && !knownTable(name))
            .forEach(name => warnings.push(`${LAYOUT.queries}/${id}.json: table ${name} isn't in ${LAYOUT.tables}/`));
    });

    Object.entries(local.hooks).forEach(([name, code]) => {
        const where = `${LAYOUT.hooks}/${name}.hook.php`;
        if (!SYSTEM_HOOKS.includes(name) && tableNames.length && !tableNames.includes(name)) errors.push(`${where}: no table ${name} in ${LAYOUT.tables}/ (hooks belong to a table, or app/users)`);
        if (organisation && app) {
            const className = classPrefix(organisation, app) + name.replace(/[^A-Za-z0-9_]/g, '_');
            if (!new RegExp(`class\\s+${className}\\b`).test(code)) errors.push(`${where}: the class must be named ${className}`);
        }
        if (php) {
            try {
                execFileSync('php', ['-l', path.join(dir, LAYOUT.hooks, `${name}.hook.php`)], { stdio: 'pipe' });
            } catch (e) {
                errors.push(`${where}: ${String(e.stdout || e.message).split('\n').find(line => /error/i.test(line)) || 'PHP syntax error'}`);
            }
        }
    });
    const controllers = new Set(walk(path.join(dir, LAYOUT.controllers)).map(rel => rel.replace(/\.php$/, '')));
    Object.entries(local.routes || {}).forEach(([key, config]) => {
        if (!routeKey.test(key)) return errors.push(`${LAYOUT.routes}: "${key}" must be <method>/<path>, e.g. post/contact-us`);
        const route = normalizeRoute(key, config || {});
        if (![0, 3].includes(Number(config.PROTECTED_API_LEVEL || 0))) warnings.push(`${LAYOUT.routes}: ${key} protection level ${config.PROTECTED_API_LEVEL} becomes 3 when pushed (the API keeps 0 or 3)`);
        if (!route.workflow && !route.NO_CTRL && route.controller && controllers.size && !controllers.has(route.controller)) {
            warnings.push(`${LAYOUT.routes}: ${key} uses controller ${route.controller}, which isn't in ${LAYOUT.controllers}/ (the platform would create an empty one)`);
        }
    });
    if (!php && Object.keys(local.hooks).length) warnings.push('php is not installed: hook syntax was not checked');
    return { errors, warnings };
};

// the platform's hook class prefix (JHook::getHookClassPrefix): non [A-Za-z0-9_] -> _, a leading digit gets a _
const classPrefix = (organisation, app) => {
    const prefix = `${String(organisation).replace(/[^A-Za-z0-9_]/g, '_')}_${String(app).replace(/[^A-Za-z0-9_]/g, '_')}_`;
    return /^\d/.test(prefix) ? `_${prefix}` : prefix;
};
const escape = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// backend/ keeps the live app's class names; another app's copy (staging) is renamed by the platform when it loads,
// so its code is renamed back before it is compared or pulled
const renameHookClass = (code, organisation, fromApp, toApp) => {
    if (!fromApp || !toApp || fromApp === toApp) return code;
    return String(code).replace(new RegExp(`\\b${escape(classPrefix(organisation, fromApp))}`, 'g'), classPrefix(organisation, toApp));
};

// import archive files: hooks/controllers/templates and the migrations to upload
const archiveFiles = (dir, versions = []) => {
    const files = {};
    Object.entries(FILE_DIRS).forEach(([folder, target]) => {
        const base = path.join(dir, folder);
        walk(base).forEach(rel => { files[`${target}/${rel}`] = { filePath: path.join(base, rel) }; });
    });
    versions.forEach(version => { files[`schema/${version}.json`] = { filePath: path.join(dir, LAYOUT.migrations, `${version}.json`) }; });
    return files;
};

// a hash per backend/ file the import carries (hooks, controllers, workflows, templates, migrations), to tell what changed since a push
const fileFingerprint = dir => {
    const out = {};
    // migrations too, so an edited version file is uploaded again (the engine only re-runs it on reapply)
    Object.keys(FILE_DIRS).concat(LAYOUT.migrations).forEach(folder => walk(path.join(dir, folder)).forEach(rel => {
        out[`${folder}/${rel}`] = crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, folder, rel))).digest('hex');
    }));
    return out;
};

const changedFiles = (now, before) => Object.keys(now).filter(rel => !before || before[rel] !== now[rel]);

/**
 * One import archive for an app (the platform's import format, see services/import/core.php):
 * files at their platform paths (hooks, controllers, workflows, templates, every migration as schema/<v>.json),
 * storedQuery.json / routes.json beside meta.json, and meta { schemaRequired, pruneRoutes } for the importer.
 * queries: the whole set to save (the import replaces the app's set) or null to leave them; routes likewise.
 */
const pack = (dir, local, { queries = null, routes = null, schemaRequired = null, pruneRoutes = false } = {}) => {
    const versions = Object.keys(local.migrations || {}).sort(promote.compareVersions);
    const files = archiveFiles(dir, versions);
    const rootFiles = {};
    if (queries) rootFiles['storedQuery.json'] = JSON.stringify({ queries });
    if (routes) rootFiles['routes.json'] = JSON.stringify(routes);
    const meta = {};
    if (schemaRequired) meta.schemaRequired = schemaRequired;
    if (pruneRoutes) meta.pruneRoutes = true;
    return { files, rootFiles, meta, versions };
};

// changed paths (relative to backend/) -> what dev mode pushes; editor temp files and deletions are left out
const devPlan = (rels, dir) => {
    const plan = { files: [], queries: false, routes: false, migrations: [], tables: false, hooks: [], settings: false };
    const exists = rel => !dir || fs.existsSync(path.join(dir, rel));
    [...new Set(rels.map(rel => String(rel).split(path.sep).join('/')))].forEach(rel => {
        const base = rel.split('/').pop();
        if (!base || /^\.|~$|\.swp$|\.tmp$/.test(base)) return;
        const under = folder => rel.startsWith(`${folder}/`);
        const fileDir = fileDirOf(rel);
        if (fileDir) {
            if (!exists(rel)) return;
            plan.files.push(rel);
            if (fileDir === LAYOUT.hooks) plan.hooks.push(base.replace(/\.hook\.php$/, ''));
        } else if (under(LAYOUT.queries) && rel.endsWith('.json')) plan.queries = true;
        else if (rel === LAYOUT.routes) plan.routes = true;
        else if (under(LAYOUT.migrations) && VERSION_FILE.test(base) && exists(rel)) plan.migrations.push(VERSION_FILE.exec(base)[1]);
        else if (under(LAYOUT.tables) && rel.endsWith('.json')) plan.tables = true;
        else if (under(LAYOUT.settings) && /^settings(\.[\w-]+)?\.json$/.test(base)) plan.settings = true;
    });
    plan.migrations.sort(promote.compareVersions);
    return plan;
};

// just these backend/ files, at their platform paths
const archiveSubset = (dir, rels) => {
    const files = {};
    rels.forEach(rel => {
        const fileDir = fileDirOf(rel);
        if (fileDir) files[`${FILE_DIRS[fileDir]}/${rel.slice(fileDir.length + 1)}`] = { filePath: path.join(dir, rel) };
    });
    return files;
};

const lintPhp = file => {
    try {
        execFileSync('php', ['-l', file], { stdio: 'pipe' });
        return null;
    } catch (e) {
        return String(e.stdout || e.message).split('\n').find(line => /error/i.test(line)) || 'PHP syntax error';
    }
};

const walk = (dir, rel = '') => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.name !== '.DS_Store' && entry.name !== '.gitkeep')
        .flatMap(entry => {
            const relPath = rel ? `${rel}/${entry.name}` : entry.name;
            return entry.isDirectory() ? walk(path.join(dir, entry.name), relPath) : [relPath];
        });
};

// the import's meta.directories for a set of files: files first, then folders deepest first
const archiveDirectories = files => {
    const folders = new Set();
    Object.keys(files).forEach(rel => {
        const parts = rel.split('/');
        for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
    });
    const depth = rel => rel.split('/').length;
    return Object.keys(files).map(rel => ({ path: rel, isFile: true }))
        .concat([...folders].sort((a, b) => depth(b) - depth(a)).map(rel => ({ path: rel, isFile: false })));
};

module.exports = {
    covers, same, writeJson, routeControllers, controllerMethods, exportEntryToBackend, PULLED_FROM_EXPORT, STEP_TYPES, SYSTEM_HOOKS, LAYOUT, FILE_DIRS, refOf, read, write, cleanTable, fingerprint, diff, conflicts, pendingMigrations,
    isPlatformTable, extendsError, check, archiveFiles, archiveDirectories, sameCode, safeName, renameHookClass, classPrefix, onlyTables, routeToApi, routeFromApi, normalizeRoute, devPlan, archiveSubset, lintPhp, phpAvailable, fileFingerprint, changedFiles, pack, SETTINGS_KEYS, DATABASE_SETTINGS, TARGET_SETTINGS, PRIVATE_SETTINGS, settingsFile, settingsFor, pickSettings, diffSettings, settingsPayload
};
