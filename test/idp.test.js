const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

// a stand-in IdP: /oauth/token checks PKCE and rotates refresh tokens; the "browser" follows the authorize URL to the callback
const env = require('../core/env');
const httpRequest = require('../core/http.request');
const idp = require('../core/idp');

const b64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

test('IdP sign-in: PKCE through a loopback redirect, refresh on expiry, the token on node requests', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-idp-'));
    const grants = [];
    let challenge = null;
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : {};
            grants.push(body.grant_type);
            const ok = body.grant_type === 'authorization_code'
                ? body.code === 'code-1' && b64url(crypto.createHash('sha256').update(body.code_verifier).digest()) === challenge
                : body.refresh_token === 'rt-1';
            res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(ok ? { access_token: `at-${grants.length}`, refresh_token: `rt-${grants.length}`, expires_in: 3600 } : { error: 'invalid_grant' }));
        });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const saved = { ...env.config };
    const sent = [];
    const realClient = httpRequest.httpClient;
    try {
        Object.assign(env.config, { idpIssuer: `http://127.0.0.1:${server.address().port}/`, idpClientId: 'foctl-client', idpPort: 18765, apiHost: 'http://api.test', organisation: 'CORE', appName: 'core' });
        idp.hooks.file = () => path.join(dir, 'idp-session');
        idp.hooks.open = url => {
            const u = new URL(url);
            assert.strictEqual(u.pathname, '/oauth/authorize');
            assert.strictEqual(u.searchParams.get('code_challenge_method'), 'S256');
            challenge = u.searchParams.get('code_challenge');
            http.get(`${u.searchParams.get('redirect_uri')}?code=code-1&state=${u.searchParams.get('state')}`, res => res.resume());
        };
        const log = console.log;
        console.log = () => {};
        try { await idp.login(); } finally { console.log = log; }
        assert.strictEqual(fs.statSync(path.join(dir, 'idp-session')).mode & 0o777, 0o600);
        assert.strictEqual(await idp.accessToken(), 'at-1');

        const stored = JSON.parse(fs.readFileSync(path.join(dir, 'idp-session'), 'utf8'));
        stored[env.env].expires_at = Date.now() - 1;
        fs.writeFileSync(path.join(dir, 'idp-session'), JSON.stringify(stored));
        assert.strictEqual(await idp.accessToken(), 'at-2', 'refreshed');
        assert.deepStrictEqual(grants, ['authorization_code', 'refresh_token']);

        httpRequest.httpClient = async req => { sent.push(req); return { status: 'success', result: {} }; };
        await idp.request('GET', '/v2/nodes', { limit: 5 });
        assert.strictEqual(sent[0].headers.Authorization, 'Bearer at-2');
        assert.strictEqual(sent[0].url, 'http://api.test/v2/nodes');
        assert.deepStrictEqual(sent[0].params, { limit: 5 });

        idp.logout();
        await assert.rejects(() => idp.accessToken(), /foctl node login/);
    } finally {
        httpRequest.httpClient = realClient;
        Object.keys(env.config).forEach(k => delete env.config[k]);
        Object.assign(env.config, saved);
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a callback with the wrong state is refused', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-idp-'));
    const saved = { ...env.config };
    try {
        Object.assign(env.config, { idpIssuer: 'http://127.0.0.1:9', idpClientId: 'foctl-client', idpPort: 18766 });
        idp.hooks.file = () => path.join(dir, 'idp-session');
        idp.hooks.open = url => {
            const u = new URL(url);
            http.get(`${u.searchParams.get('redirect_uri')}?code=x&state=forged`, res => res.resume());
        };
        const log = console.log;
        console.log = () => {};
        try { await assert.rejects(() => idp.login(), /state mismatch/); } finally { console.log = log; }
    } finally {
        Object.keys(env.config).forEach(k => delete env.config[k]);
        Object.assign(env.config, saved);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
