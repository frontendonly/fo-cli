const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// isolated home, so the real ~/.foctl/session is never touched
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-home-'));
delete process.env.FOCTL_OTP;
// its own environment, so the tests never depend on (or read) a developer's ~/.foctl
fs.mkdirSync(path.join(process.env.HOME, '.foctl'), { recursive: true });
fs.writeFileSync(path.join(process.env.HOME, '.foctl', '.env'), JSON.stringify({ default: 'prod', prod: { apiHost: 'https://api.test', appId: 'test-key', organisation: 'TestOrg', appName: 'testApp' } }));

const calls = [];
let server = () => { throw new Error('no handler'); };
const httpRequest = require('../core/http.request');
httpRequest.httpClient = async req => { calls.push({ url: req.url.replace(/^https?:\/\/[^/]+/, ''), data: req.data }); return server(req.url.replace(/^https?:\/\/[^/]+/, ''), req.data); };

const { args } = require('../core/env');
const session = require('../core/session');
const Authenticator = require('../core/apis/authenticator');

const TOKENS = { bearer: 'b1', refresh_token: 'r1', expires_at: Date.now() + 3600e3 };
const login = () => Authenticator.connect(true);
const reset = () => { calls.length = 0; for (const k of ['code', 'remember-device', 'email', 'password']) delete args[k]; args.email = 'a@b.c'; process.env.FOCTL_PASSWORD = 'pw'; };

test('without 2FA the session is stored straight away', async () => {
    reset();
    server = () => ({ tokens: TOKENS, userInfo: { email: 'a@b.c' } });
    await login();
    assert.strictEqual(session.get().tokens.bearer, 'b1');
    assert.deepStrictEqual(calls.map(c => c.url), ['/user/authorize']);
});

test('mfa_required: the code completes sign-in; --remember-device keeps a device token', async () => {
    reset();
    args.code = '123 456';
    args['remember-device'] = true;
    server = (url, data) => url === '/user/authorize'
        ? { status: 'mfa_required', challenge_id: 'ch1', methods: ['totp'] }
        : (data.code === '123456' ? { tokens: { ...TOKENS, bearer: 'b2' }, userInfo: { email: 'a@b.c' }, deviceToken: 'dev1' } : Promise.reject({ message: 'Invalid code' }));
    await login();
    assert.deepStrictEqual(calls[1], { url: '/user/authorize/mfa', data: { challenge_id: 'ch1', code: '123456', rememberDevice: true } });
    assert.strictEqual(session.get().tokens.bearer, 'b2');
    assert.strictEqual(session.getDeviceToken(), 'dev1');
});

test('a trusted device signs in without a code, and the token survives the new login', async () => {
    reset();
    server = (url, data) => url === '/user/authorize'
        ? { status: 'mfa_required', challenge_id: 'ch2' }
        : (data.deviceToken === 'dev1' ? { tokens: { ...TOKENS, bearer: 'b3' } } : Promise.reject({ message: 'no' }));
    await login();
    assert.deepStrictEqual(calls[1].data, { challenge_id: 'ch2', deviceToken: 'dev1' });
    assert.strictEqual(session.get().tokens.bearer, 'b3');
    assert.strictEqual(session.getDeviceToken(), 'dev1');
});

test('an expired device token falls back to a code and is forgotten', async () => {
    reset();
    args.code = '654321';
    server = (url, data) => url === '/user/authorize'
        ? { status: 'mfa_required', challenge_id: 'ch3' }
        : (data.deviceToken ? Promise.reject({ message: 'Device not trusted' }) : { tokens: { ...TOKENS, bearer: 'b4' } });
    await login();
    assert.deepStrictEqual(calls.map(c => Object.keys(c.data || {}).sort().join(',')), ['email,password', 'challenge_id,deviceToken', 'challenge_id,code,rememberDevice']);
    assert.strictEqual(session.get().tokens.bearer, 'b4');
    assert.strictEqual(session.getDeviceToken(), null);
});

test('a wrong code fails and stores nothing; required-but-not-set-up 2FA explains what to do', async () => {
    reset();
    args.code = '000000';
    server = url => url === '/user/authorize' ? { status: 'mfa_required', challenge_id: 'ch4' } : Promise.reject({ message: 'Invalid code' });
    await assert.rejects(login(), /Two-step sign-in failed: Invalid code/);
    assert.strictEqual(session.get().tokens.bearer, 'b4', 'previous session untouched');

    reset();
    server = () => ({ status: 'mfa_setup_required', message: 'mfa_setup_required', tokens: { bearer: 'setup-only' } });
    await assert.rejects(login(), /set up two-step sign-in first/);
    assert.strictEqual(session.get().tokens.bearer, 'b4', 'the setup-only token is never saved as a session');
});

test('the session file stays owner-only', { skip: process.platform === 'win32' }, () => {
    assert.strictEqual(fs.statSync(path.join(process.env.HOME, '.foctl', 'session')).mode & 0o777, 0o600);
});

test('--auth reads credentials from a private file; env vars and flags win over it', async () => {
    const { execFileSync } = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-auth-'));
    const file = path.join(dir, 'auth.env');
    fs.writeFileSync(file, 'FOCTL_EMAIL=file@x.y\nFOCTL_PASSWORD="p w#1"\n', { mode: 0o600 });
    let seen = null;
    server = (url, data) => { seen = data; return { tokens: TOKENS, userInfo: { email: data.email } }; };

    reset(); delete args.email; delete process.env.FOCTL_PASSWORD;
    args.auth = file;
    await login();
    assert.deepStrictEqual(seen, { email: 'file@x.y', password: 'p w#1' });

    process.env.FOCTL_PASSWORD = 'from-env';
    args.email = 'flag@x.y';
    await login();
    assert.deepStrictEqual(seen, { email: 'flag@x.y', password: 'from-env' });
    delete process.env.FOCTL_PASSWORD;
    delete args.auth;
});

test('--auth refuses files other users can read, or that git could commit', { skip: process.platform === 'win32' }, async () => {
    const { execFileSync } = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-auth-'));
    const file = path.join(dir, 'auth.env');
    fs.writeFileSync(file, 'FOCTL_EMAIL=a@b.c\nFOCTL_PASSWORD=x\n');
    reset(); delete args.email; delete process.env.FOCTL_PASSWORD;

    fs.chmodSync(file, 0o644);
    args.auth = file;
    await assert.rejects(login(), /readable by other users - run: chmod 600/);

    fs.chmodSync(file, 0o600);
    execFileSync('git', ['init', '-q', dir]);
    args.auth = path.join(dir, '.', 'auth.env');
    await assert.rejects(login(), /inside a git repository and not ignored/);
    delete args.auth;
});

test('assuming a role reads the server\'s { accessToken } and caches it; no token is an error, not a silent null', async () => {
    reset();
    server = () => ({ tokens: TOKENS, userInfo: { email: 'a@b.c' } });
    await login();
    server = url => (url === '/oauth/assume/role' ? { accessToken: 'app-token' } : {});
    assert.strictEqual(await Authenticator.assumeRole({ organisation: 'Acme', appName: 'shop' }, true), 'app-token');
    server = url => (url === '/oauth/assume/role' ? {} : {});
    await assert.rejects(() => Authenticator.assumeRole({ organisation: 'Acme', appName: 'other' }, true), /returned no token/);
});

test('foctl auth set / show / rm: owner-only files the sign-in finds, password never shown', () => {
    const { execFileSync } = require('child_process');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-auth-home-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-auth-cwd-'));
    fs.mkdirSync(path.join(home, '.foctl'), { recursive: true });
    fs.writeFileSync(path.join(home, '.foctl', '.env'), JSON.stringify({ default: 'local', local: { apiHost: 'http://x' }, prod: { apiHost: 'https://y' } }));
    const run = (argv, extraEnv = {}) => execFileSync(process.execPath, [path.join(__dirname, '../index.js'), 'auth', ...argv],
        { cwd, env: Object.assign({}, process.env, { HOME: home, FOCTL_PASSWORD: '' }, extraEnv) }).toString();
    run(['set', '--env', 'prod', '--email', 'ops@example.com'], { FOCTL_PASSWORD: 'p"w # with#hash' });
    run(['set', '--shared', '--email', 'dev@example.com'], { FOCTL_PASSWORD: 'local-pw' });
    const prodFile = path.join(home, '.foctl', 'auth.prod.env');
    assert.strictEqual(fs.statSync(prodFile).mode & 0o777, 0o600);
    const { parseEnvFile } = require('../core/envfile');
    assert.deepStrictEqual(parseEnvFile(fs.readFileSync(prodFile, 'utf8')), { FOCTL_EMAIL: 'ops@example.com', FOCTL_PASSWORD: 'p"w # with#hash' }, 'any password reads back exactly');
    const shown = JSON.parse(run(['show', '--json']));
    assert.deepStrictEqual(shown, [{ environment: 'local', file: 'auth.env', email: 'dev@example.com' }, { environment: 'prod', file: 'auth.prod.env', email: 'ops@example.com' }]);
    assert.ok(!run(['show']).includes('pw'), 'passwords are never printed');
    run(['set', '--env', 'prod'], { FOCTL_PASSWORD: 'new-pw' });
    assert.strictEqual(parseEnvFile(fs.readFileSync(prodFile, 'utf8')).FOCTL_EMAIL, 'ops@example.com', 'changing the password keeps the email');
    run(['rm', '--env', 'prod', '--yes']);
    assert.ok(!fs.existsSync(prodFile));
});
