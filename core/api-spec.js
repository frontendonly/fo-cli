// the platform's route list as the docs server publishes it (GET <docs>/apis/spec.json, rebuilt when a route file
// changes) - flattened to the docs page's download format, which projects keep in .api/api.json
const fs = require('fs');
const path = require('path');

const routeKey = route => `${route.METHOD} ${route.URL}`;

// docs.<domain> beside api.<domain>: https://api.frontendonly.com -> https://docs.frontendonly.com
function docsHostFrom(apiHost) {
    const url = new URL(apiHost);
    url.hostname = url.hostname.replace(/^api\./, 'docs.');
    if (!url.hostname.startsWith('docs.')) url.hostname = `docs.${url.hostname}`;
    url.pathname = '';
    return url.origin;
}

// public = what the docs page's plain download holds: routes with no protection level
function flattenSpec(spec, { publicOnly = false } = {}) {
    if (!spec || !Array.isArray(spec.groups)) throw new Error('the docs spec has no groups');
    const routes = spec.groups.flatMap(group => group.routes || []);
    return publicOnly ? routes.filter(route => !route.level) : routes;
}

function diffRoutes(current, next) {
    const before = new Map((current || []).map(route => [routeKey(route), JSON.stringify(route)]));
    const after = new Map(next.map(route => [routeKey(route), JSON.stringify(route)]));
    return {
        added: [...after.keys()].filter(key => !before.has(key)),
        removed: [...before.keys()].filter(key => !after.has(key)),
        changed: [...after.keys()].filter(key => before.has(key) && before.get(key) !== after.get(key))
    };
}

function readRoutes(file) {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        return [];
    }
}

// one compact line, like the docs download, written atomically
function writeRoutes(file, routes) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(routes));
    fs.renameSync(tmp, file);
}

async function fetchSpec(docsHost) {
    const url = `${docsHost.replace(/\/$/, '')}/apis/spec.json`;
    const response = await fetch(url, { headers: { 'Cache-Control': 'no-cache' } });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response.json();
}

// what a client app bundles: routing fields only, matching the server's own client view of /functions
const CLIENT_FIELDS = ['URL', 'METHOD', 'AUTH_TYPE', 'regex', 'payload'];
const toClientRoute = route => {
    const ret = {};
    for (const key of CLIENT_FIELDS) if (route[key] !== undefined && route[key] !== null) ret[key] = route[key];
    ret.METHOD = String(ret.METHOD || 'GET').toUpperCase();
    ret.AUTH_TYPE = Number(ret.AUTH_TYPE) || 0;
    return ret;
};

// app routes come keyed "post/admin/x" as in backend/api/routes.json; internal ones never reach a client
function appRoutes(routesJson) {
    return Object.entries(routesJson || {})
        .filter(([key, config]) => /^[a-z]+\/\S*$/.test(key) && config && !config.internal)
        .map(([key, config]) => {
            const [method, ...rest] = key.split('/');
            return Object.assign({}, config, { METHOD: method, URL: `/${rest.join('/')}` });
        });
}

// platform routes, then the app's own; an app route replaces a platform one with the same method and URL
function clientRoutes(platform, app = []) {
    const byKey = new Map();
    for (const route of [...platform, ...app].map(toClientRoute)) byKey.set(routeKey(route), route);
    return [...byKey.values()];
}

module.exports = { docsHostFrom, flattenSpec, diffRoutes, readRoutes, writeRoutes, fetchSpec, routeKey, toClientRoute, appRoutes, clientRoutes };
