const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { args } = require('../core/env');
const MobileRelease = require('../core/mobile');
const { leadsWithInstance } = require('../core/dispatcher');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-mobile-test-'));
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const account = { client_email: 'ci@acme.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: 'https://oauth2.example.test/token' };

const scriptedFetch = (calls, responses) => async (url, options) => {
    calls.push({ url, options });
    const [status, body] = responses.shift();
    return { status, ok: status < 400, json: async () => body };
};

const writeProject = (root, files) => Object.entries(files).forEach(([rel, content]) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
});

test('build numbers come from the version, BUILD_NUMBER only raises them', () => {
    assert.strictEqual(MobileRelease.versionCode('1.0.8'), 10008);
    assert.strictEqual(MobileRelease.versionCode('2.13.4'), 21304);
    assert.strictEqual(MobileRelease.versionCode('1.0.8', '20001'), 20001);
    assert.strictEqual(MobileRelease.versionCode('1.0.8', '5'), 10008);
});

test('the project reads version, app id and the root build script', () => {
    const root = tmp();
    writeProject(root, {
        'package.json': JSON.stringify({ scripts: { 'build:mobile': 'jeli build' } }),
        'mobile/package.json': JSON.stringify({ name: 'acme-app', version: '1.2.3' }),
        'mobile/capacitor.config.json': JSON.stringify({ appId: 'com.acme.app', appName: 'Acme' })
    });
    const mobile = MobileRelease.project(root);
    assert.deepStrictEqual([mobile.versionName, mobile.appId, mobile.name, mobile.build], ['1.2.3', 'com.acme.app', 'Acme', 'npm run build:mobile']);
    assert.throws(() => MobileRelease.project(root, { dir: 'nope' }), /No Capacitor project/);
});

test('local credentials come from keystore.properties, env vars win', () => {
    const root = tmp();
    writeProject(root, {
        'release/upload.keystore': 'x',
        'release/keystore.properties': '# local\nstoreFile=upload.keystore\nstorePassword=pw=1\nplayServiceAccount=play.json\nascKeyId=ABC\n'
    });
    const release = path.join(root, 'release');
    assert.deepStrictEqual(MobileRelease.readProperties(path.join(release, 'keystore.properties')).storePassword, 'pw=1');
    const creds = MobileRelease.credentials(release, {});
    assert.strictEqual(creds.signed, true);
    assert.strictEqual(creds.playServiceAccount, path.join(release, 'play.json'));
    assert.strictEqual(MobileRelease.credentials(release, { FOCTL_ASC_KEY_ID: 'ENV' }).ascKeyId, 'ENV');
    assert.strictEqual(MobileRelease.credentials(path.join(root, 'none'), {}).signed, false);
});

test('the cloud zip skips native and installed folders and refuses signing material', () => {
    const root = tmp();
    writeProject(root, {
        'package.json': '{}', 'www/index.html': '<html>', 'scripts/apply-settings.mjs': '',
        'node_modules/x/index.js': '', 'android/build.gradle': '', 'release/upload.keystore': 'x', 'www/node_modules/y.js': ''
    });
    assert.deepStrictEqual(MobileRelease.zipEntries(root).sort(), ['package.json', 'scripts/apply-settings.mjs', 'www/index.html']);
    writeProject(root, { 'www/play-service-account.json': '{}' });
    assert.throws(() => MobileRelease.zipEntries(root), /signing material: www\/play-service-account\.json/);
});

test('the service-account assertion is an RS256 JWT Google can verify', () => {
    const jwt = MobileRelease.serviceAccountJwt(account, 'scope-x', 1000);
    const [header, claims, signature] = jwt.split('.');
    const decode = part => JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
    assert.deepStrictEqual(decode(header), { alg: 'RS256', typ: 'JWT' });
    assert.deepStrictEqual(decode(claims), { iss: account.client_email, scope: 'scope-x', aud: account.token_uri, iat: 1000, exp: 4600 });
    const sig = Buffer.from(signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    assert.ok(crypto.createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, sig));
});

test('Play upload runs token, edit, bundle, track and commit in order', async () => {
    const aab = path.join(tmp(), 'app.aab');
    fs.writeFileSync(aab, 'PKAAB');
    const calls = [];
    const fetchFn = scriptedFetch(calls, [[200, { access_token: 'T' }], [200, { id: 'E1' }], [200, { versionCode: 10008 }], [200, {}], [200, { id: 'E1' }]]);
    const result = await MobileRelease.playPublish(account, 'com.acme.app', aab, 'internal', fetchFn);
    assert.deepStrictEqual(result, { track: 'internal', versionCode: '10008', status: 'completed' });
    assert.strictEqual(calls[0].url, account.token_uri);
    assert.match(calls[0].options.body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/);
    assert.match(calls[2].url, /\/upload\/androidpublisher\/v3\/applications\/com\.acme\.app\/edits\/E1\/bundles\?uploadType=media$/);
    assert.strictEqual(calls[2].options.headers['Content-Type'], 'application/octet-stream');
    assert.strictEqual(calls[2].options.body.toString(), 'PKAAB');
    assert.strictEqual(calls[2].options.headers.Authorization, 'Bearer T');
    assert.deepStrictEqual(JSON.parse(calls[3].options.body), { track: 'internal', releases: [{ versionCodes: ['10008'], status: 'completed' }] });
    assert.match(calls[4].url, /\/edits\/E1:commit$/);
});

test('Play upload sends the R8 mapping after the bundle, before the track', async () => {
    const dir = tmp();
    const aab = path.join(dir, 'app.aab');
    const mapping = path.join(dir, 'mapping.txt');
    fs.writeFileSync(aab, 'PKAAB');
    fs.writeFileSync(mapping, 'com.acme.A -> a:\n');
    const calls = [];
    const fetchFn = scriptedFetch(calls, [[200, { access_token: 'T' }], [200, { id: 'E1' }], [200, { versionCode: 10009 }], [200, {}], [200, {}], [200, { id: 'E1' }]]);
    await MobileRelease.playPublish(account, 'com.acme.app', aab, 'internal', fetchFn, mapping);
    assert.strictEqual(calls.length, 6);
    assert.match(calls[3].url, /\/upload\/androidpublisher\/v3\/applications\/com\.acme\.app\/edits\/E1\/apks\/10009\/deobfuscationFiles\/proguard\?uploadType=media$/);
    assert.strictEqual(calls[3].options.headers['Content-Type'], 'application/octet-stream');
    assert.strictEqual(calls[3].options.body.toString(), 'com.acme.A -> a:\n');
    assert.match(calls[4].url, /\/tracks\/internal$/);
    assert.match(calls[5].url, /\/edits\/E1:commit$/);
});

test('Play upload falls back to a draft release and reports Play errors', async () => {
    const aab = path.join(tmp(), 'app.aab');
    fs.writeFileSync(aab, 'PK');
    const calls = [];
    const draft = scriptedFetch(calls, [[200, { access_token: 'T' }], [200, { id: 'E2' }], [200, { versionCode: 9 }],
        [400, { error: { message: 'Only releases with status draft may be created on draft app.' } }], [200, {}], [200, {}]]);
    assert.strictEqual((await MobileRelease.playPublish(account, 'com.acme.app', aab, 'internal', draft)).status, 'draft');
    assert.strictEqual(JSON.parse(calls[4].options.body).releases[0].status, 'draft');
    const refused = scriptedFetch([], [[200, { access_token: 'T' }], [403, { error: { message: 'The caller does not have permission' } }]]);
    await assert.rejects(MobileRelease.playPublish(account, 'com.acme.app', aab, 'internal', refused), /could not start an edit: The caller does not have permission/);
    await assert.rejects(MobileRelease.playPublish(account, 'com.acme.app', aab, 'internal', scriptedFetch([], [[400, { error: 'invalid_grant' }]])), /refused the service account: invalid_grant/);
});

test('the App Store Connect key is copied under the name altool looks for', () => {
    const key = path.join(tmp(), 'my.p8');
    fs.writeFileSync(key, 'KEY');
    const dir = MobileRelease.ascKeyDir(key, 'ABC123');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'AuthKey_ABC123.p8'), 'utf-8'), 'KEY');
    fs.rmSync(dir, { recursive: true });
});

test('pending records are kept until sent', () => {
    const store = MobileRelease.pending(path.join(tmp(), 'sub', 'pending.json'));
    assert.deepStrictEqual(store.all(), []);
    store.save([{ id: 'b1' }]);
    assert.deepStrictEqual(store.all(), [{ id: 'b1' }]);
    store.save([]);
    assert.deepStrictEqual(store.all(), []);
});

test('a build id after "mobile status" is not taken as the organisation', () => {
    const Mobile = require('../core/actions/mobile');
    assert.strictEqual(leadsWithInstance(Mobile, 'status', ['btqjpoo029ed80f']), false);
    assert.strictEqual(leadsWithInstance(Mobile, 'status', ['Acme', 'app']), true);
    assert.strictEqual(leadsWithInstance(Mobile, 'cancel', ['btqjpoo029ed80f']), false);
});

test('release --dry-run checks the plan without calling the platform', async () => {
    const Mobile = require('../core/actions/mobile');
    const root = tmp();
    writeProject(root, {
        'fo.project.json': JSON.stringify({ organisation: 'Acme', app: 'acme' }),
        'package.json': JSON.stringify({ scripts: { 'build:mobile': 'echo build' } }),
        'mobile/package.json': JSON.stringify({ version: '1.0.8' }),
        'mobile/capacitor.config.json': JSON.stringify({ appId: 'com.acme.app' })
    });
    const cwd = process.cwd();
    const saved = { ...args };
    process.chdir(root);
    try {
        Object.assign(args, { 'dry-run': true });
        await assert.rejects(Mobile.release({ organisation: 'Acme', appName: 'acme' }), /No upload keystore/);
        writeProject(root, { 'mobile/release/k.keystore': 'x', 'mobile/release/keystore.properties': 'storeFile=k.keystore\n' });
        await Mobile.release({ organisation: 'Acme', appName: 'acme' });
        await assert.rejects((Object.assign(args, { instant: true }), Mobile.release({})), /No Google Play service account/);
        await assert.rejects((Object.assign(args, { instant: false, ios: true }), Mobile.release({})), /Android builds only/);
        await assert.rejects((Object.assign(args, { ios: false, track: 'nightly' }), Mobile.release({})), /Unknown Play track "nightly"/);
        await assert.rejects((Object.assign(args, { track: undefined, cloud: true, instant: true }), Mobile.release({})), /Pick one of --cloud and --instant/);
        Object.assign(args, { instant: false });
        await Mobile.release({});
    } finally {
        process.chdir(cwd);
        Object.keys(args).forEach(key => { if (!(key in saved)) delete args[key]; });
        Object.assign(args, saved);
    }
});

test('a JAVA_HOME older than 21 gives way to the bundled JDK', () => {
    const root = tmp();
    const jdk = (name, version) => { const d = path.join(root, name); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'release'), `JAVA_VERSION="${version}"\n`); return d; };
    const old = jdk('17', '17.0.12'), modern = jdk('21', '21.0.3'), studio = jdk('studio', '21.0.3');
    assert.strictEqual(MobileRelease.javaHome({ JAVA_HOME: modern }, studio), modern);
    assert.strictEqual(MobileRelease.javaHome({ JAVA_HOME: old }, studio), studio);
    assert.strictEqual(MobileRelease.javaHome({ JAVA_HOME: old }, path.join(root, 'none')), old);
    assert.strictEqual(MobileRelease.javaHome({}, path.join(root, 'none')), null);
});

test('mobile requests go to the core, not the app\'s deployment', () => {
    const Mobile = require('../core/actions/mobile');
    const env = require('../core/env');
    const httpRequest = require('../core/http.request');
    const saved = { ...env.config };
    Object.assign(env.config, { apiHost: 'https://core.example.test', appId: 'key' });
    try {
        const req = httpRequest.httpRequestObject('GET', '/v2/mobile/builds', null, Mobile.onCore({ organisation: 'Acme', appName: 'acme', env: 'box.example.test' }));
        assert.strictEqual(req.url, 'https://core.example.test/v2/mobile/builds');
    } finally {
        Object.keys(env.config).forEach(k => delete env.config[k]);
        Object.assign(env.config, saved);
    }
});

test('store-status asks for both stores by default, or the one picked', () => {
    const Mobile = require('../core/actions/mobile');
    const saved = { ...args };
    try {
        assert.deepStrictEqual(Mobile.storeQuery('com.acme.app'), { androidId: 'com.acme.app', iosId: 'com.acme.app' });
        Object.assign(args, { android: true });
        assert.deepStrictEqual(Mobile.storeQuery('com.acme.app'), { androidId: 'com.acme.app' });
        Object.assign(args, { android: false, ios: true, iosId: 'com.acme.ios' });
        assert.deepStrictEqual(Mobile.storeQuery('com.acme.app'), { iosId: 'com.acme.ios' });
        Object.assign(args, { ios: false, iosId: undefined });
        assert.throws(() => Mobile.storeQuery(null), /No app ID/);
    } finally {
        Object.keys(args).forEach(key => { if (!(key in saved)) delete args[key]; });
        Object.assign(args, saved);
    }
});

test('store-status tables show Play releases, App Store builds and per-store problems', () => {
    const Mobile = require('../core/actions/mobile');
    const tables = Mobile.storeTables({
        android: { status: 'ok', packageName: 'com.acme.app', maxVersionCode: 10008, tracks: [
            { track: 'production', releases: [{ name: '1.0.7', status: 'completed', versionCodes: ['10007'], userFraction: null }] },
            { track: 'beta', releases: [] }
        ] },
        ios: { status: 'not-configured', error: 'No App Store Connect API key is set up.' }
    });
    assert.strictEqual(tables[0].title, 'Google Play com.acme.app - highest version code 10008');
    assert.deepStrictEqual(tables[0].rows, [['production', '1.0.7', 'completed', '10007', '-'], ['beta', '-', '-', '-', '-']]);
    assert.strictEqual(tables[1].note, 'not-configured: No App Store Connect API key is set up.');
    const ios = Mobile.storeTables({ ios: { status: 'ok', bundleId: 'com.acme.app', app: { name: 'Acme' }, versions: [{ version: '1.0.7', state: 'READY_FOR_SALE', platform: 'IOS' }], builds: [{ version: '1.0.8', buildNumber: '12', processingState: 'VALID', uploadedDate: '2026-12-20', expired: false }] } });
    assert.deepStrictEqual(ios[1].rows, [['1.0.8', '12', 'VALID', '2026-12-20', 'no']]);
});
