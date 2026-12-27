const fs = require('fs');
const zlib = require('zlib');
const os = require('os');
const path = require('path');
const httpClient = require('../http');
const httpRequest = require('../http.request');
const httpMiddleWare = require('../http.middleware');
const env = require('../env');
const utils = require('../utils');
const project = require('../project');
const MobileRelease = require('../mobile');
const { log, color } = require('../ui');

const { args } = env;
const AAB = 'android/app/build/outputs/bundle/release/app-release.aab';
const MAPPING = 'android/app/build/outputs/mapping/release/mapping.txt';

// the R8 mapping of this build, when minify is on
const mappingFile = p => {
    const file = path.join(p.mobile.dir, MAPPING);
    return fs.existsSync(file) && fs.statSync(file).size > 0 ? file : null;
};

// signing keys and build records live on the core, never on the app's deployment
const onCore = orgAndApp => Object.assign({}, orgAndApp, { env: null });

const pendingStore = () => MobileRelease.pending(utils.getPath('mobile-pending.json'));

// raw-body upload; axios' 10 MB body limit would refuse most bundles
const putBundle = (url, file, orgAndApp, { gzip = false } = {}) => {
    const bytes = fs.readFileSync(file);
    const req = httpRequest.httpRequestObject('PUT', url, gzip ? zlib.gzipSync(bytes) : bytes, orgAndApp);
    req.headers['Content-Type'] = 'application/octet-stream';
    Object.assign(req, { maxBodyLength: Infinity, maxContentLength: Infinity, timeout: 0 });
    return httpMiddleWare(req, orgAndApp);
};

const record = async (orgAndApp, id, body) => {
    try {
        return await httpClient('POST', `/v2/mobile/builds/${id}/record`, body, orgAndApp);
    } catch (err) {
        const store = pendingStore();
        store.save(store.all().concat([{ organisation: orgAndApp.organisation, appName: orgAndApp.appName, id, body, at: new Date().toISOString() }]));
        log.warn(`The platform did not take the record (${(err && err.message) || err}) - saved; send it later with ${color.bold('foctl mobile record --retry')}`);
        return null;
    }
};

const plan = (orgAndApp) => {
    const config = project.read();
    if (!config) throw new Error(`Run this inside a project with ${project.FILE}`);
    project.validate(config);
    const mobile = MobileRelease.project(config.root, config.mobile || {});
    const platform = args.ios ? 'ios' : 'android';
    const mode = args.cloud ? 'cloud' : (args.instant ? 'instant' : 'local');
    const track = String(args.track || (platform === 'ios' ? 'testflight' : 'internal'));
    const versionCode = MobileRelease.versionCode(mobile.versionName, args.build || process.env.BUILD_NUMBER);
    const appId = String(args.appId || mobile.appId || '');
    if (args.cloud && args.instant) throw new Error('Pick one of --cloud and --instant');
    if (!/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(appId)) throw new Error('No app ID - set appId in capacitor.config.json or pass --appId');
    if (!MobileRelease.TRACKS[platform].includes(track)) throw new Error(`Unknown ${platform === 'ios' ? 'App Store destination' : 'Play track'} "${track}" - use ${MobileRelease.TRACKS[platform].join(', ')}`);
    if (platform === 'ios' && mode === 'local') throw new Error('The platform publishes Android builds only - use --instant (upload from this Mac) or --cloud for iOS');
    if (platform === 'ios' && mode === 'instant' && process.platform !== 'darwin') throw new Error('iOS builds need Xcode on a Mac - use --cloud');
    return { orgAndApp, mobile, platform, mode, track, versionCode, appId, machine: os.hostname().slice(0, 64) };
};

const buildWeb = async p => {
    if (args['skip-web']) return log.info('Skipping the web build (--skip-web)');
    if (!p.mobile.build) throw new Error('No web build command - add a "build:mobile" script or "mobile": { "build": "<command>" } in fo.project.json');
    log.step(`Building the app: ${p.mobile.build}`);
    await MobileRelease.run(p.mobile.build, [], { cwd: p.mobile.root, shell: true, env: Object.assign({}, process.env, { BUILD_NUMBER: String(p.versionCode) }) });
};

const buildAndroid = async p => {
    const javaHome = MobileRelease.javaHome();
    if (!javaHome) throw new Error('No JDK - set JAVA_HOME (Android Studio ships one)');
    const androidDir = path.join(p.mobile.dir, 'android');
    if (!fs.existsSync(androidDir)) throw new Error(`No Android project in ${p.mobile.dir} - run npx cap add android there first`);
    // a mapping left by an earlier build must not go out with this one
    fs.rmSync(path.join(p.mobile.dir, MAPPING), { force: true });
    log.step('Building the signed bundle (gradle bundleRelease)');
    await MobileRelease.run('./gradlew', ['--console=plain', 'bundleRelease'], { cwd: androidDir, env: Object.assign({}, process.env, { JAVA_HOME: javaHome }) });
    const aab = path.join(p.mobile.dir, AAB);
    if (!fs.existsSync(aab)) throw new Error(`gradle finished without ${aab}`);
    return aab;
};

const buildIos = async (p, creds) => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-ios-'));
    const auth = ['-allowProvisioningUpdates', '-authenticationKeyPath', creds.ascKeyPath, '-authenticationKeyID', creds.ascKeyId, '-authenticationKeyIssuerID', creds.ascIssuerId];
    const archive = path.join(work, 'App.xcarchive');
    log.step('Archiving the iOS app (xcodebuild)');
    await MobileRelease.run('xcodebuild', ['-workspace', 'App/App.xcworkspace', '-scheme', 'App', '-configuration', 'Release', '-destination', 'generic/platform=iOS', '-archivePath', archive, 'archive', `CURRENT_PROJECT_VERSION=${p.versionCode}`].concat(auth), { cwd: path.join(p.mobile.dir, 'ios') });
    await MobileRelease.run('xcodebuild', ['-exportArchive', '-archivePath', archive, '-exportPath', path.join(work, 'out'), '-exportOptionsPlist', MobileRelease.exportOptions(path.join(work, 'export.plist'))].concat(auth));
    const ipa = fs.readdirSync(path.join(work, 'out')).find(f => f.endsWith('.ipa'));
    if (!ipa) throw new Error('xcodebuild exported no .ipa');
    return path.join(work, 'out', ipa);
};

const uploadInstant = async (p, file, creds) => {
    if (p.platform === 'android') {
        const account = JSON.parse(fs.readFileSync(creds.playServiceAccount, 'utf-8'));
        log.step(`Uploading to Google Play (${p.track}) as ${account.client_email}`);
        const mapping = mappingFile(p);
        if (mapping) log.info('Sending the R8 mapping file with the bundle');
        return MobileRelease.playPublish(account, p.appId, file, p.track, fetch, mapping);
    }
    const keyDir = MobileRelease.ascKeyDir(creds.ascKeyPath, creds.ascKeyId);
    try {
        log.step('Uploading to TestFlight (xcrun altool)');
        await MobileRelease.run('xcrun', ['altool', '--upload-app', '-f', file, '-t', 'ios', '--apiKey', creds.ascKeyId, '--apiIssuer', creds.ascIssuerId], { env: Object.assign({}, process.env, { API_PRIVATE_KEYS_DIR: keyDir }) });
        return { track: 'testflight', versionCode: String(p.versionCode), status: 'uploaded' };
    } finally {
        fs.rmSync(keyDir, { recursive: true, force: true });
    }
};

// local credentials are checked before a build number is reserved
const checkCredentials = p => {
    const creds = MobileRelease.credentials(p.mobile.releaseDir);
    if (p.platform === 'android' && !creds.signed) throw new Error(`No upload keystore - add ${path.join(p.mobile.releaseDir, 'keystore.properties')} (storeFile, storePassword, keyAlias, keyPassword)`);
    if (p.mode === 'instant' && p.platform === 'android' && !(creds.playServiceAccount && fs.existsSync(creds.playServiceAccount))) {
        throw new Error('No Google Play service account - set playServiceAccount=<file> in keystore.properties or FOCTL_PLAY_SERVICE_ACCOUNT');
    }
    if (p.mode === 'instant' && p.platform === 'ios' && !(creds.ascKeyId && creds.ascIssuerId && creds.ascKeyPath && fs.existsSync(creds.ascKeyPath))) {
        throw new Error('No App Store Connect key - set ascKeyId, ascIssuerId and ascKeyPath in keystore.properties or FOCTL_ASC_KEY_ID/FOCTL_ASC_ISSUER_ID/FOCTL_ASC_KEY_PATH');
    }
    return creds;
};

const releaseCloud = async p => {
    await buildWeb(p);
    const entries = MobileRelease.zipEntries(p.mobile.dir);
    const zipFile = path.join(os.tmpdir(), `foctl-mobile-${process.pid}-${Date.now()}.zip`);
    try {
        await MobileRelease.zip(p.mobile.dir, entries, zipFile, path.basename(p.mobile.dir));
        log.step(`Queueing a cloud build (${entries.length} files)`);
        const build = await httpClient('POST', '/v2/mobile/builds', {
            formData: {
                project: fs.createReadStream(zipFile),
                platform: p.platform, appId: p.appId, name: p.mobile.name,
                versionName: p.mobile.versionName, versionCode: String(p.versionCode), track: p.track
            }
        }, p.orgAndApp);
        log.success(`Cloud build ${build.id} queued (${p.platform} ${p.mobile.versionName} / ${p.versionCode}) - follow it with ${color.bold(`foctl mobile status ${build.id}`)}`);
        if (log.jsonMode) log.json(build);
    } finally {
        if (fs.existsSync(zipFile)) fs.unlinkSync(zipFile);
    }
};

const releaseLocal = async p => {
    const creds = checkCredentials(p);
    const build = await httpClient('POST', '/v2/mobile/builds/reserve', {
        platform: p.platform, appId: p.appId, versionName: p.mobile.versionName, versionCode: p.versionCode,
        track: p.track, source: p.mode === 'instant' ? 'instant' : 'local', machine: p.machine
    }, p.orgAndApp);
    log.info(`Reserved build ${build.id} for ${p.mobile.versionName} (${p.versionCode})`);

    let file;
    try {
        await buildWeb(p);
        file = p.platform === 'ios' ? await buildIos(p, creds) : await buildAndroid(p);
    } catch (err) {
        await record(p.orgAndApp, build.id, { status: 'failed', error: String(err.message || err).slice(0, 300) });
        throw err;
    }
    const facts = { sha256: MobileRelease.sha256(file), size: fs.statSync(file).size };

    if (p.mode === 'local') {
        const mapping = mappingFile(p);
        if (mapping) {
            log.step('Sending the R8 mapping file to the platform');
            await putBundle(`/v2/mobile/builds/${build.id}/mapping`, mapping, p.orgAndApp, { gzip: true });
        }
        log.step(`Sending the bundle (${utils.sizeConversion ? utils.sizeConversion(facts.size) : facts.size}) to the platform for Google Play`);
        const done = await putBundle(`/v2/mobile/builds/${build.id}/publish`, file, p.orgAndApp);
        if (done.status !== 'succeeded') throw new Error(`Google Play refused the bundle: ${(done.play && done.play.error) || done.error || 'unknown error'}`);
        log.success(`${p.mobile.versionName} (${p.versionCode}) is on the ${p.track} track (${done.play.status})`);
        if (log.jsonMode) log.json(done);
        return;
    }

    let store;
    try {
        store = await uploadInstant(p, file, creds);
    } catch (err) {
        await record(p.orgAndApp, build.id, Object.assign({ status: 'failed', error: String(err.message || err).slice(0, 300) }, facts));
        throw err;
    }
    await record(p.orgAndApp, build.id, Object.assign({ status: 'succeeded', store }, facts));
    log.success(`${p.mobile.versionName} (${p.versionCode}) uploaded to ${p.platform === 'ios' ? 'TestFlight' : `the ${p.track} track (${store.status})`}`);
    log.info(`Bundle kept at ${file}`);
};

// store-status query: both stores by default, --android / --ios pick one; IDs default to the Capacitor appId
const storeQuery = (appId) => {
    const both = !args.android && !args.ios;
    const query = {};
    if (both || args.android) query.androidId = String(args.androidId || appId || '');
    if (both || args.ios) query.iosId = String(args.iosId || appId || '');
    Object.keys(query).forEach(key => { if (!query[key]) delete query[key]; });
    if (!Object.keys(query).length) throw new Error('No app ID - set appId in capacitor.config.json or pass --androidId / --iosId');
    return query;
};

const storeTables = (result) => {
    const tables = [];
    const android = result.android;
    if (android) {
        if (android.status !== 'ok') tables.push({ title: 'Google Play', note: `${android.status}: ${android.error}` });
        else tables.push({
            title: `Google Play ${android.packageName} - highest version code ${android.maxVersionCode ?? '-'}`,
            head: ['Track', 'Release', 'Status', 'Version codes', 'Rollout'],
            rows: (android.tracks || []).flatMap(t => (t.releases.length ? t.releases : [{}]).map(r => [
                t.track, r.name || '-', r.status || '-', (r.versionCodes || []).join(', ') || '-', r.userFraction != null ? `${Math.round(r.userFraction * 100)}%` : '-'
            ]))
        });
    }
    const ios = result.ios;
    if (ios) {
        if (ios.status !== 'ok') tables.push({ title: 'App Store', note: `${ios.status}: ${ios.error}` });
        else if (!ios.app) tables.push({ title: 'App Store', note: `no app record for ${ios.bundleId}` });
        else {
            tables.push({ title: `App Store versions - ${ios.app.name || ios.bundleId}`, head: ['Version', 'State', 'Platform'], rows: (ios.versions || []).map(v => [v.version || '-', v.state || '-', v.platform || '-']) });
            tables.push({ title: 'App Store builds', head: ['Version', 'Build', 'Processing', 'Uploaded', 'Expired'], rows: (ios.builds || []).map(b => [b.version || '-', b.buildNumber || '-', b.processingState || '-', b.uploadedDate || '-', b.expired ? 'yes' : 'no']) });
        }
    }
    return tables;
};

class Mobile {
    // a build id after "status" is not an org name
    static withInstance = { skip: [], action: { release: false, record: false, status: false, cancel: false, list: false, 'store-status': false, 'discard-drafts': false }, verbs: { status: /^b[a-z0-9]{6,32}$/, cancel: /^b[a-z0-9]{6,32}$/ } };

    // default: build + sign here, the platform publishes to Play; --instant: upload from here; --cloud: the build queue
    static async release(orgAndApp) {
        orgAndApp = onCore(orgAndApp);
        const p = plan(orgAndApp);
        log.title(`${p.appId} ${p.mobile.versionName} (${p.versionCode}) -> ${p.platform === 'ios' ? 'TestFlight' : `Play ${p.track}`} [${p.mode}]`);
        if (args['dry-run']) {
            const creds = p.mode === 'cloud' ? null : checkCredentials(p);
            log.list([
                `project ${p.mobile.dir}`,
                `web build: ${args['skip-web'] ? 'skipped' : p.mobile.build}`,
                p.mode === 'cloud' ? `zip ${MobileRelease.zipEntries(p.mobile.dir).length} files -> POST /v2/mobile/builds` : `reserve -> build (${p.platform === 'ios' ? 'xcodebuild' : 'gradle bundleRelease'}) -> ${p.mode === 'local' ? 'PUT /v2/mobile/builds/:id/mapping (when R8 is on) -> PUT /v2/mobile/builds/:id/publish' : 'store upload from this machine -> POST /v2/mobile/builds/:id/record'}`,
                creds ? `signing: ${p.platform === 'ios' ? 'App Store Connect key' : (creds.signed ? 'keystore.properties' : 'missing')}` : 'signing: the platform\'s stored keys'
            ]);
            return;
        }
        if (p.mode === 'cloud') return releaseCloud(p);
        return releaseLocal(p);
    }

    // --retry sends records the platform did not take earlier
    static async record(orgAndApp) {
        orgAndApp = onCore(orgAndApp);
        const store = pendingStore();
        const all = store.all();
        if (!args.retry) {
            if (!all.length) return log.info('No records are waiting');
            return log.table(['Build', 'App', 'Status', 'Saved'], all.map(r => [r.id, `${r.organisation}/${r.appName}`, r.body.status, r.at]));
        }
        const left = [];
        for (const entry of all) {
            if (entry.organisation !== orgAndApp.organisation || entry.appName !== orgAndApp.appName) { left.push(entry); continue; }
            try {
                await httpClient('POST', `/v2/mobile/builds/${entry.id}/record`, entry.body, orgAndApp);
                log.success(`Recorded ${entry.id} (${entry.body.status})`);
            } catch (err) {
                // already recorded counts as sent
                if (err && err.status === 409) { log.info(`${entry.id} was already recorded`); continue; }
                left.push(entry);
                log.fail(`${entry.id}: ${(err && err.message) || err}`);
            }
        }
        store.save(left);
    }

    static async status(orgAndApp, id = args.id) {
        orgAndApp = onCore(orgAndApp);
        if (!id) throw new Error('Usage: foctl mobile status <build id>');
        const build = await httpClient('GET', `/v2/mobile/builds/${id}`, null, orgAndApp);
        if (log.jsonMode) return log.json(build);
        const store = build.play || build.testflight;
        log.list([
            `${build.platform} ${build.appId} ${build.versionName} (${build.versionCode}) ${build.track || ''}`,
            `status: ${build.status}${build.source ? ` (${build.source}${build.machine ? ` on ${build.machine}` : ''})` : ''}`,
            store ? `store: ${store.status}${store.error ? ` - ${store.error}` : ''}` : null,
            build.error ? `error: ${build.error}` : null
        ].filter(Boolean));
        if (args.log && build.log) log.plain(build.log);
    }

    static async cancel(orgAndApp, id = args.id) {
        orgAndApp = onCore(orgAndApp);
        if (!id) throw new Error('Usage: foctl mobile cancel <build id>');
        const build = await httpClient('POST', `/v2/mobile/builds/${id}/cancel`, {}, orgAndApp);
        if (log.jsonMode) return log.json(build);
        log.success(`Build ${build.id} (${build.versionName} / ${build.versionCode}) is ${build.status}`);
    }

    static async list(orgAndApp) {
        orgAndApp = onCore(orgAndApp);
        const builds = await httpClient('GET', '/v2/mobile/builds', null, orgAndApp);
        if (log.jsonMode) return log.json(builds);
        log.table(['Build', 'Platform', 'Version', 'Track', 'Source', 'Status', 'Store'], (builds || []).slice(0, Number(args.limit) || 20).map(b => [
            b.id, b.platform, `${b.versionName} (${b.versionCode})`, b.track || '-', b.source || 'cloud', b.status, ((b.play || b.testflight) || {}).status || '-'
        ]));
    }
    // read-only: what Google Play and App Store Connect hold for this app
    // removes draft releases from one Play track; other releases stay
    static async 'discard-drafts'(orgAndApp) {
        orgAndApp = onCore(orgAndApp);
        if (!args.track) throw new Error('Usage: foctl mobile discard-drafts --track=<internal|alpha|beta|production>');
        const config = project.read();
        const appId = config ? MobileRelease.project(config.root, config.mobile || {}).appId : null;
        const androidId = String(args.androidId || appId || '');
        if (!androidId) throw new Error('No app ID - set appId in capacitor.config.json or pass --androidId');
        const result = await httpClient('POST', '/v2/mobile/store/play/discard-drafts', { androidId, track: String(args.track) }, orgAndApp);
        if (log.jsonMode) return log.json(result);
        if (!result.discarded.length) return log.info(`No draft on the ${result.track} track`);
        result.discarded.forEach(release => log.success(`Discarded draft ${release.name || release.versionCodes.join(', ')} from ${result.track}`));
    }

    static async 'store-status'(orgAndApp) {
        orgAndApp = onCore(orgAndApp);
        const config = project.read();
        const appId = config ? MobileRelease.project(config.root, config.mobile || {}).appId : null;
        const result = await httpClient('GET', '/v2/mobile/store-status', storeQuery(appId), orgAndApp);
        if (log.jsonMode) return log.json(result);
        for (const table of storeTables(result || {})) {
            log.title(table.title);
            if (table.note) log.info(table.note);
            else if (!table.rows.length) log.info('nothing yet');
            else log.table(table.head, table.rows);
        }
    }
}

Mobile.onCore = onCore;
Mobile.storeQuery = storeQuery;
Mobile.storeTables = storeTables;
module.exports = Mobile;
