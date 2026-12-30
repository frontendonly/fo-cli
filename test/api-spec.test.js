const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { args } = require('../core/env');
const apiSpec = require('../core/api-spec');
const Apis = require('../core/actions/api');

const spec = {
    generatedAt: 1,
    groups: [
        { name: 'user', routes: [
            { METHOD: 'POST', URL: '/user/authorize', level: 0, AUTH_TYPE: 0 },
            { METHOD: 'GET', URL: '/user/me', level: 0, AUTH_TYPE: 1 }
        ] },
        { name: 'schedulers', routes: [
            { METHOD: 'GET', URL: '/v2/schedulers', level: 3, AUTH_TYPE: 1 }
        ] }
    ]
};

const serveSpec = body => new Promise(resolve => {
    const server = http.createServer((req, res) => {
        if (req.url !== '/apis/spec.json') { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
});

test('docsHostFrom: docs.<domain> beside api.<domain>', () => {
    assert.strictEqual(apiSpec.docsHostFrom('https://api.frontendonly.com'), 'https://docs.frontendonly.com');
    assert.strictEqual(apiSpec.docsHostFrom('http://api.frontendonly.local/'), 'http://docs.frontendonly.local');
    assert.strictEqual(apiSpec.docsHostFrom('https://example.com'), 'https://docs.example.com');
});

test('flattenSpec: every route in group order, or only the public ones', () => {
    assert.deepStrictEqual(apiSpec.flattenSpec(spec).map(apiSpec.routeKey), ['POST /user/authorize', 'GET /user/me', 'GET /v2/schedulers']);
    assert.deepStrictEqual(apiSpec.flattenSpec(spec, { publicOnly: true }).map(apiSpec.routeKey), ['POST /user/authorize', 'GET /user/me']);
    assert.throws(() => apiSpec.flattenSpec({}), /no groups/);
});

test('diffRoutes: added, removed and changed routes', () => {
    const before = [{ METHOD: 'GET', URL: '/a', level: 0 }, { METHOD: 'GET', URL: '/b', level: 0 }];
    const after = [{ METHOD: 'GET', URL: '/a', level: 1 }, { METHOD: 'GET', URL: '/c', level: 0 }];
    assert.deepStrictEqual(apiSpec.diffRoutes(before, after), { added: ['GET /c'], removed: ['GET /b'], changed: ['GET /a'] });
});

test('api spec: writes, then --check passes, and fails once the routes change', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-spec-'));
    const out = path.join(dir, '.api', 'api.json');
    let server = await serveSpec(spec);
    const saved = { out: args.out, docs: args.docs, check: args.check, public: args.public };
    const exitCode = process.exitCode;
    try {
        Object.assign(args, { out, docs: `http://127.0.0.1:${server.address().port}`, check: false, public: false });
        await Apis.spec();
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(out, 'utf8')), apiSpec.flattenSpec(spec));

        args.check = true;
        await Apis.spec();
        assert.ok(!process.exitCode, 'an up-to-date file passes --check');

        server.close();
        const changed = JSON.parse(JSON.stringify(spec));
        changed.groups[1].routes.push({ METHOD: 'GET', URL: '/v2/schedulers/logs', level: 3 });
        server = await serveSpec(changed);
        args.docs = `http://127.0.0.1:${server.address().port}`;
        await Apis.spec();
        assert.strictEqual(process.exitCode, 1, '--check fails on a stale file');
        assert.strictEqual(JSON.parse(fs.readFileSync(out, 'utf8')).length, 3, '--check writes nothing');

        process.exitCode = 0;
        args.check = false;
        args.public = true;
        await Apis.spec();
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(out, 'utf8')).map(apiSpec.routeKey), ['POST /user/authorize', 'GET /user/me']);
    } finally {
        server.close();
        Object.assign(args, saved);
        process.exitCode = exitCode;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('clientRoutes: routing fields only, app routes added, internal ones left out', () => {
    const platform = [
        { METHOD: 'GET', URL: '/v2/items/:id', level: 2, AUTH_TYPE: 1, regex: '/v2/items/([^/]+)$', pathParams: ['id'], payload: { a: 1 }, description: 'x' },
        { METHOD: 'POST', URL: '/admin/x', level: 0, AUTH_TYPE: 0 }
    ];
    const app = apiSpec.appRoutes({
        'post/admin/x': { AUTH_TYPE: 1, PROTECTED_API_ROLES: ['admin'], controller: 'X', payload: { id: {} } },
        'post/jobs/run': { AUTH_TYPE: 1, internal: true },
        schemas: {}
    });
    assert.deepStrictEqual(apiSpec.clientRoutes(platform, app), [
        { URL: '/v2/items/:id', METHOD: 'GET', AUTH_TYPE: 1, regex: '/v2/items/([^/]+)$', payload: { a: 1 } },
        { URL: '/admin/x', METHOD: 'POST', AUTH_TYPE: 1, payload: { id: {} } }
    ]);
});

test('api spec --client: writes the trimmed copy with the project routes and checks it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-spec-client-'));
    fs.writeFileSync(path.join(dir, 'fo.project.json'), JSON.stringify({ organisation: 'o', app: 'a' }));
    fs.mkdirSync(path.join(dir, 'backend', 'api'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'backend', 'api', 'routes.json'), JSON.stringify({ 'post/admin/reverse': { AUTH_TYPE: 1, PROTECTED_API_ROLES: ['owner'] } }));
    const server = await serveSpec(spec);
    const saved = { out: args.out, docs: args.docs, check: args.check, public: args.public, client: args.client };
    const cwd = process.cwd();
    const exitCode = process.exitCode;
    try {
        process.chdir(dir);
        Object.assign(args, { out: undefined, docs: `http://127.0.0.1:${server.address().port}`, check: false, public: false, client: 'src/shared/api.json' });
        await Apis.spec();
        const client = JSON.parse(fs.readFileSync(path.join(dir, 'src/shared/api.json'), 'utf8'));
        assert.deepStrictEqual(client.map(apiSpec.routeKey), ['POST /user/authorize', 'GET /user/me', 'GET /v2/schedulers', 'POST /admin/reverse']);
        assert.ok(client.every(route => !('level' in route) && !('PROTECTED_API_ROLES' in route)));
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.api/api.json'), 'utf8'))[0].level, 0, 'the full file keeps every field');

        args.check = true;
        await Apis.spec();
        assert.ok(!process.exitCode, 'both files up to date');

        fs.writeFileSync(path.join(dir, 'backend', 'api', 'routes.json'), JSON.stringify({ 'post/admin/other': { AUTH_TYPE: 1 } }));
        await Apis.spec();
        assert.strictEqual(process.exitCode, 1, 'a new app route makes the client copy stale');
    } finally {
        process.chdir(cwd);
        server.close();
        Object.assign(args, saved);
        process.exitCode = exitCode;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const withProject = async (projectJson, routesJson, fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-spec-project-'));
    fs.writeFileSync(path.join(dir, 'fo.project.json'), JSON.stringify(projectJson));
    if (routesJson) {
        fs.mkdirSync(path.join(dir, 'backend', 'api'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'backend', 'api', 'routes.json'), JSON.stringify(routesJson));
    }
    const server = await serveSpec(spec);
    const saved = { out: args.out, docs: args.docs, check: args.check, public: args.public, client: args.client, to: args.to };
    const cwd = process.cwd();
    try {
        process.chdir(dir);
        Object.assign(args, { out: undefined, docs: undefined, check: false, public: false, client: undefined, to: undefined });
        await fn(dir, `http://127.0.0.1:${server.address().port}`);
    } finally {
        process.chdir(cwd);
        server.close();
        Object.assign(args, saved);
        fs.rmSync(dir, { recursive: true, force: true });
    }
};

test('api spec: fo.project.json apiSpec sets out, client and docs without flags', async () => {
    await withProject({ organisation: 'o', app: 'a' }, { 'get/mine': { AUTH_TYPE: 2 } }, async (dir, liveDocs) => {
        fs.writeFileSync(path.join(dir, 'fo.project.json'), JSON.stringify({ organisation: 'o', app: 'a', apiSpec: { out: 'spec/full.json', client: 'src/shared/api.json', docs: liveDocs } }));
        fs.mkdirSync(path.join(dir, 'sub'));
        process.chdir(path.join(dir, 'sub'));
        await Apis.spec();
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'spec/full.json'), 'utf8')).length, 3, 'out is relative to the project');
        const client = JSON.parse(fs.readFileSync(path.join(dir, 'src/shared/api.json'), 'utf8'));
        assert.deepStrictEqual(client[client.length - 1], { URL: '/mine', METHOD: 'GET', AUTH_TYPE: 2 });

        args.client = path.join(dir, 'flag.json');
        await Apis.spec();
        assert.ok(fs.existsSync(path.join(dir, 'flag.json')), 'a flag wins over the project setting');
    });
});

test('api spec --client: without backend/api/routes.json the --to target\'s published routes are used', async () => {
    const backendApi = require('../core/backend-api');
    const Backend = require('../core/actions/backend');
    const original = { fetchRoutes: backendApi.fetchRoutes, appFor: Backend.appFor };
    const asked = [];
    Backend.appFor = async (config, name) => { asked.push(name); return { organisation: config.organisation, appName: config.app }; };
    backendApi.fetchRoutes = async app => ({ 'post/served': { AUTH_TYPE: 1, PROTECTED_API_ROLES: ['admin'] }, 'post/hidden': { AUTH_TYPE: 1, internal: true } });
    try {
        await withProject({ organisation: 'o', app: 'a' }, null, async (dir, docs) => {
            Object.assign(args, { docs, client: 'api.json', to: 'dev' });
            await Apis.spec();
            const client = JSON.parse(fs.readFileSync(path.join(dir, 'api.json'), 'utf8'));
            assert.deepStrictEqual(asked, ['dev']);
            assert.deepStrictEqual(client.filter(route => !['/user/authorize', '/user/me', '/v2/schedulers'].includes(route.URL)), [{ URL: '/served', METHOD: 'POST', AUTH_TYPE: 1 }]);
        });
        await withProject({ organisation: 'o', app: 'a', apiSpec: { client: true, to: 'staging' } }, null, async (dir, docs) => {
            args.docs = docs;
            await Apis.spec();
            assert.strictEqual(asked[asked.length - 1], 'staging', 'apiSpec.to picks the target');
            assert.ok(fs.existsSync(path.join(dir, '.api', 'api.client.json')), 'apiSpec.client: true writes the default copy');
            args.to = 'dev';
            await Apis.spec();
            assert.strictEqual(asked[asked.length - 1], 'dev', 'a flag wins over apiSpec.to');
        });
    } finally {
        Object.assign(backendApi, { fetchRoutes: original.fetchRoutes });
        Backend.appFor = original.appFor;
    }
});

test('project.validate: apiSpec takes out, client, docs and to only', () => {
    const project = require('../core/project');
    const base = { organisation: 'o', app: 'a' };
    assert.doesNotThrow(() => project.validate({ ...base, apiSpec: { client: 'src/shared/api.json' } }));
    assert.throws(() => project.validate({ ...base, apiSpec: { clients: 'x' } }), /apiSpec can't have clients/);
    assert.doesNotThrow(() => project.validate({ ...base, apiSpec: { client: true, to: 'dev' } }));
    assert.throws(() => project.validate({ ...base, apiSpec: { client: 1 } }), /apiSpec.client must be/);
    assert.throws(() => project.validate({ ...base, apiSpec: { to: true } }), /apiSpec.to must be/);
});
