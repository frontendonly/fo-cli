// An app's backend on the server: read tables, queries, hooks and schema versions; save and publish queries.
const httpClient = require('./http');
const backend = require('./backend');

const unwrap = response => (response && response.result !== undefined ? response.result : response);

const fetchTables = async app => {
    // tableName "[]" = every table (the server decodes a JSON list; an empty table name fails on older builds)
    const response = unwrap(await httpClient('GET', '/database/schema', null, Object.assign({}, app, { tableName: '[]' }))) || {};
    return Array.isArray(response.schemas) ? {} : backend.onlyTables(response.schemas);
};

// { version, draft, queries } - queries is the whole set at the newest revision (a draft when draft is true)
const fetchQueryState = async app => {
    const response = unwrap(await httpClient('GET', '/database/queries', null, app)) || {};
    return { version: response.version || 0, draft: !!response.draft, queries: response.queries || {} };
};

const fetchVersions = async app => unwrap(await httpClient('GET', '/database/schema/versions', null, app)) || {};

// app, users and one per table; a hook the server doesn't have is left out
const fetchHooks = async (app, tableNames) => {
    const hooks = {};
    for (const name of backend.SYSTEM_HOOKS.concat(tableNames)) {
        try {
            const response = unwrap(await httpClient('GET', '/database/hooks/implementation', { name }, app)) || {};
            if (response.content) hooks[name] = response.content;
        } catch (e) {}
    }
    return hooks;
};

// published routes, in the stored form backend/routes.json uses
const fetchRoutes = async app => {
    const list = unwrap(await httpClient('GET', '/functions', null, app)) || [];
    return Object.fromEntries((Array.isArray(list) ? list : []).map(backend.routeFromApi));
};

// the tables the database registers (its resource manifest; sync bookkeeping only per table)
const fetchRegistered = async app => {
    const response = unwrap(await httpClient('GET', '/database/resource', null, app)) || {};
    const registered = ((response.resource || response).resourceManager) || {};
    return Object.fromEntries(Object.entries(registered).filter(([name]) => !backend.isPlatformTable(name)));
};

// the app's configuration as the console reads it (no keys, no database tokens)
// controller code by name; one the server has no file for is left out (and reported)
const fetchControllers = async (app, names, onMissing = () => {}, methods = {}) => {
    const out = {};
    for (const name of names) {
        try {
            const response = unwrap(await httpClient('GET', '/functions/implementation', { CTRL_NAME: name, ext: 'php', method: methods[name] || 'get' }, app)) || {};
            if (typeof response.content === 'string' && response.content.length) out[name] = response.content;
            else onMissing(name);
        } catch (e) {
            onMissing(name, (e && e.message) || String(e));
        }
    }
    return out;
};

const fetchConfig = async app => unwrap(await httpClient('GET', '/application/configuration', null, app)) || {};

const pushSettings = async (app, payload) => httpClient('PUT', '/application/configuration', payload, app);

const fetchState = async app => {
    const tables = await fetchTables(app);
    const [queryState, versions, hooks, routes, registered, config] = await Promise.all([fetchQueryState(app), fetchVersions(app),
        fetchHooks(app, Object.keys(tables)), fetchRoutes(app), fetchRegistered(app), fetchConfig(app)]);
    return { tables, queries: queryState.queries, queryState, versions, hooks, routes, registered, config };
};

// adds new routes, updates changed ones, removes server-only ones with prune, then publishes the draft
const pushRoutes = async (app, localRoutes, changes, { prune = false } = {}) => {
    for (const key of changes.added) await httpClient('POST', '/functions', backend.routeToApi(key, localRoutes[key]), app);
    for (const key of changes.changed) await httpClient('PUT', '/functions', backend.routeToApi(key, localRoutes[key]), app);
    const removed = prune ? changes.serverOnly : [];
    for (const key of removed) {
        const api = backend.routeToApi(key, {});
        await httpClient('DELETE', '/functions', { METHOD: api.METHOD, URL: api.URL }, app);
    }
    const total = changes.added.length + changes.changed.length + removed.length;
    if (total) await httpClient('POST', '/functions/publish', {}, app);
    return total;
};

/**
 * Saves local queries over the server's set (PUT replaces the whole set, so the server's others are kept unless prune),
 * then publishes them unless draft. PUT /database/queries alone only writes a draft revision.
 */
const pushQueries = async (app, localQueries, { prune = false, draft = false, state = null } = {}) => {
    const current = state || await fetchQueryState(app);
    const merged = prune ? Object.assign({}, localQueries) : Object.assign({}, current.queries, localQueries);
    await httpClient('PUT', '/database/queries', { version: current.version, draft: true, queries: merged }, app);
    if (!draft) await httpClient('POST', '/database/queries/publish', {}, app);
    return { saved: Object.keys(localQueries).length, published: !draft, total: Object.keys(merged).length };
};

module.exports = { unwrap, fetchControllers, fetchConfig, pushSettings, fetchRegistered, fetchTables, fetchQueryState, fetchVersions, fetchHooks, fetchRoutes, fetchState, pushQueries, pushRoutes };
