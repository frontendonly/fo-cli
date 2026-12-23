// Every API call fo-cli makes must be in the platform's published route list (the docs' /apis/spec.json).
// FOCTL_DOCS_URL points at another docs host; the test is skipped when the spec can't be fetched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const specUrl = `${(process.env.FOCTL_DOCS_URL || 'https://docs.frontendonly.com').replace(/\/$/, '')}/apis/spec.json`;

// platform-admin routes the core marks internal (kept out of the published docs on purpose)
const INTERNAL = ['GET /v2/core-logs', 'GET /v2/core-logs/entries'];

const sourceFiles = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : (entry.name.endsWith('.js') ? [full] : []);
});

// httpClient('METHOD', '/path' | `/path/${x}`) plus the path constants some modules pass in;
// deployments-api.js's `${route}` takes the names its callers pass to deploymentRequest()
const calls = () => {
    const sources = sourceFiles(path.join(__dirname, '../core')).map(file => [file, fs.readFileSync(file, 'utf8')]);
    const deploymentRoutes = [...new Set(sources.flatMap(([, source]) => [...source.matchAll(/deploymentRequest\([^,]+,[^,]+,\s*'(\w+)'/g)].map(m => m[1])))];
    return sources.flatMap(([file, source]) => {
        const constants = Object.fromEntries([...source.matchAll(/const (\w+) = '(\/[^']+)'/g)].map(m => [m[1], m[2]]));
        return [...source.matchAll(/httpClient\(\s*'([A-Z]+)',\s*(?:'([^']+)'|`([^`]+)`|(\w+))/g)]
            .map(m => ({ method: m[1], path: m[2] || m[3] || constants[m[4]], file: path.basename(file) }))
            .filter(call => call.path && call.path.startsWith('/'))
            .flatMap(call => call.path.includes('${route}') ? deploymentRoutes.map(route => Object.assign({}, call, { path: call.path.replace('${route}', route) })) : [call]);
    });
};

const fetchSpec = async () => {
    try {
        const response = await fetch(specUrl, { signal: AbortSignal.timeout(10000) });
        return response.ok ? await response.json() : null;
    } catch (e) {
        return null;
    }
};

// a spec entry matches its URL exactly, or its regex for routes with path params
const matches = (route, method, callPath) => {
    if (route.METHOD !== method) return false;
    if (route.URL === callPath) return true;
    if (route.regex && new RegExp(`^${route.regex}`).test(callPath)) return true;
    // strict param regexes (ids, enums) reject the placeholder, so also match :param as any one segment
    const pattern = route.URL.split('/').map(s => s.startsWith(':') ? '[^/]+' : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/');
    return new RegExp(`^${pattern}$`).test(callPath);
};

test('every fo-cli API call is in the published route list', async t => {
    const spec = await fetchSpec();
    if (!spec) return t.skip(`could not fetch ${specUrl}`);
    const routes = spec.groups.flatMap(group => group.routes);
    const missing = calls().filter(({ method, path: callPath }) => {
        if (INTERNAL.includes(`${method} ${callPath}`)) return false;
        const concrete = callPath.replace(/\$\{[^}]+\}/g, 'x');
        return !routes.some(route => matches(route, method, concrete));
    });
    assert.deepStrictEqual(missing.map(c => `${c.method} ${c.path} (${c.file})`), []);
});
