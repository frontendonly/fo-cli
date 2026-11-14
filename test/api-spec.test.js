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
