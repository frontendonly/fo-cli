const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const { execFile } = require('child_process');
const env = require('./env');
const httpRequest = require('./http.request');
const { getConfigPath } = require('./utils');
const { log } = require('./ui');

// Sign-in through the IdP (OAuth authorization code + PKCE, a loopback redirect), for platform admin commands (foctl node):
// the core accepts only IdP tokens there, never the app session `foctl login` keeps. Tokens live in ~/.foctl/idp-session.
// replaceable in tests: where tokens are kept, how the browser is opened
const hooks = { file: () => getConfigPath('idp-session'), open: url => openBrowser(url) };
const file = () => hooks.file();
const b64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function settings() {
    const issuer = String(env.config.idpIssuer || '').replace(/\/$/, '');
    const clientId = env.config.idpClientId;
    const port = Number(env.config.idpPort || 8765);
    if (!issuer || !clientId) {
        throw new Error(`The IdP sign-in isn't set up for "${env.env}": foctl config set --env.${env.env}.idpIssuer=<OAUTH_ISSUER> --env.${env.env}.idpClientId=<foctl client id>`);
    }
    return { issuer, clientId, port, redirectUri: `http://127.0.0.1:${port}/callback` };
}

const readAll = () => {
    try { return JSON.parse(fs.readFileSync(file(), 'utf8')); } catch (e) { return {}; }
};
const read = () => readAll()[env.env] || null;
function write(tokens) {
    const all = readAll();
    if (tokens) all[env.env] = tokens; else delete all[env.env];
    fs.writeFileSync(file(), JSON.stringify(all, null, 2), { mode: 0o600 });
}

async function tokenRequest(issuer, body) {
    const res = await fetch(`${issuer}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) throw new Error(data.error_description || data.message || data.error || `IdP answered ${res.status}`);
    return { access_token: data.access_token, refresh_token: data.refresh_token, expires_at: Date.now() + Number(data.expires_in || 3600) * 1000 };
}

function openBrowser(url) {
    const [cmd, argv] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
    execFile(cmd, argv, () => {});
}

// the code comes back to a one-shot server on 127.0.0.1; state ties it to this sign-in
function waitForCode(port, state, timeoutMs) {
    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            const url = new URL(req.url, `http://127.0.0.1:${port}`);
            if (url.pathname !== '/callback') { res.writeHead(404); return res.end(); }
            const ok = url.searchParams.get('state') === state && url.searchParams.get('code');
            res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/plain' });
            res.end(ok ? 'Signed in - you can close this tab and go back to the terminal.' : 'Sign-in failed - go back to the terminal.');
            clearTimeout(timer);
            server.close();
            if (ok) resolve(url.searchParams.get('code'));
            else reject(new Error(url.searchParams.get('error_description') || url.searchParams.get('error') || 'Sign-in state mismatch'));
        });
        const timer = setTimeout(() => { server.close(); reject(new Error('No sign-in within 5 minutes')); }, timeoutMs);
        server.on('error', err => { clearTimeout(timer); reject(err.code === 'EADDRINUSE' ? new Error(`Port ${port} is busy - set --env.${env.env}.idpPort`) : err); });
        server.listen(port, '127.0.0.1');
    });
}

async function login() {
    const { issuer, clientId, port, redirectUri } = settings();
    const verifier = b64url(crypto.randomBytes(32));
    const state = b64url(crypto.randomBytes(16));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const url = `${issuer}/oauth/authorize?` + new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256'
    });
    const code = waitForCode(port, state, 5 * 60 * 1000);
    log.info(`Opening the IdP sign-in in your browser. If it doesn't open, visit:\n  ${url}`);
    hooks.open(url);
    const tokens = await tokenRequest(issuer, { grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri, code: await code, code_verifier: verifier });
    write(tokens);
    return tokens;
}

function logout() {
    write(null);
}

// a valid access token: the stored one, else refreshed (the IdP rotates refresh tokens on every use)
async function accessToken() {
    const stored = read();
    if (stored && stored.access_token && stored.expires_at - 60000 > Date.now()) return stored.access_token;
    if (stored && stored.refresh_token) {
        try {
            const { issuer, clientId } = settings();
            const tokens = await tokenRequest(issuer, { grant_type: 'refresh_token', client_id: clientId, refresh_token: stored.refresh_token });
            write(tokens);
            return tokens.access_token;
        } catch (e) {
            write(null);
        }
    }
    throw new Error('Not signed in through the IdP - run "foctl node login"');
}

// a core request carrying the IdP token instead of the app session
async function request(method, route, body) {
    const token = await accessToken();
    const { organisation, appName, apiHost } = env.config;
    const req = {
        method,
        url: `${apiHost}${route}`,
        headers: {
            'User-Agent': 'JELI-CLI Version 1.0.0',
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`,
            'X-REQ-OPTS': Buffer.from(`${organisation}:${appName}::${Math.floor(Date.now() / 1000) * 1000}:`).toString('base64'),
            'origin': apiHost
        }
    };
    if (String(method).toLowerCase() === 'get') req.params = body; else req.data = body;
    return httpRequest.httpClient(req);
}

module.exports = { login, logout, accessToken, request, settings, hooks };
