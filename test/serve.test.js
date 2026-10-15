const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { args } = require('../core/env');
const Serve = require('../core/actions/serve');

const get = (port, urlPath, method = 'GET') => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method }, res => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body }));
    });
    req.on('error', reject);
    req.end();
});

test('serve: local-only, safe paths, SPA fallback, survives bad URLs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-serve-'));
    fs.mkdirSync(path.join(root, 'site', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'site', 'index.html'), '<h1>app</h1>');
    fs.writeFileSync(path.join(root, 'site', 'assets', 's.css'), 'a{}');
    fs.writeFileSync(path.join(root, 'secret.txt'), 'SECRET');
    fs.symlinkSync(path.join(root, 'secret.txt'), path.join(root, 'site', 'leak.txt'));

    const port = 18700 + (process.pid % 200);
    args.port = port;
    const created = [];
    const original = http.createServer;
    http.createServer = (...a) => { const s = original(...a); created.push(s); return s; };
    try {
        await Serve.start(path.join(root, 'site'));
        await new Promise(r => setTimeout(r, 150));
        const server = created[0];
        assert.strictEqual(server.address().address, '127.0.0.1');

        assert.deepStrictEqual(await get(port, '/assets/s.css'), { status: 200, type: 'text/css', body: 'a{}' });
        assert.strictEqual((await get(port, '/some/route')).body, '<h1>app</h1>');
        assert.strictEqual((await get(port, '/%E0%A4%A')).status, 400);
        assert.strictEqual((await get(port, '/..%2f..%2fsecret.txt')).status, 403);
        assert.strictEqual((await get(port, '/leak.txt')).status, 403);
        assert.strictEqual((await get(port, '/', 'POST')).status, 405);
        assert.strictEqual((await get(port, '/')).status, 200, 'still serving after a bad request');
        server.close();
    } finally {
        http.createServer = original;
        delete args.port;
    }
});
