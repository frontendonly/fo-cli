// foctl mobile release: the Capacitor project, local credentials, store uploads and the project zip (no prompts here)
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const TRACKS = { android: ['internal', 'alpha', 'beta', 'production'], ios: ['testflight'] };
// never zipped for --cloud: built or installed on the build host, or local signing material
const ZIP_SKIP_DIRS = ['node_modules', 'android', 'ios', 'release', 'build-ios', '.git'];
const SECRET_FILE = /(\.(keystore|jks|p12|p8|pem|mobileprovision)$)|(^keystore\.properties$)|(^\.env(\..*)?$)|(service[-_]?account.*\.json$)/i;
const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const PLAY_API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/';
const PLAY_UPLOAD = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/';

class MobileRelease {
    static TRACKS = TRACKS;

    // 1.0.8 -> 10008; BUILD_NUMBER (or --build) wins when it is higher
    static versionCode(versionName, override) {
        const [major, minor, patch] = String(versionName).split('.').map(n => parseInt(n, 10) || 0);
        const derived = major * 10000 + minor * 100 + patch;
        const given = parseInt(override, 10);
        return given > derived ? given : derived;
    }

    static project(root, mobileConfig = {}) {
        const dir = path.resolve(root, mobileConfig.dir || 'mobile');
        const pkgFile = path.join(dir, 'package.json');
        if (!fs.existsSync(pkgFile)) throw new Error(`No Capacitor project at ${dir} - set "mobile": { "dir": "<folder>" } in fo.project.json`);
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf-8'));
        const capFile = path.join(dir, 'capacitor.config.json');
        const cap = fs.existsSync(capFile) ? JSON.parse(fs.readFileSync(capFile, 'utf-8')) : {};
        const rootPkgFile = path.join(root, 'package.json');
        const rootScripts = fs.existsSync(rootPkgFile) ? (JSON.parse(fs.readFileSync(rootPkgFile, 'utf-8')).scripts || {}) : {};
        return {
            root,
            dir,
            releaseDir: path.join(dir, 'release'),
            versionName: pkg.version || '1.0.0',
            appId: cap.appId || null,
            name: cap.appName || pkg.name || '',
            build: mobileConfig.build || (rootScripts['build:mobile'] ? 'npm run build:mobile' : null)
        };
    }

    // key=value lines (gradle .properties); values may not contain newlines
    static readProperties(file) {
        if (!fs.existsSync(file)) return {};
        return Object.fromEntries(fs.readFileSync(file, 'utf-8').split(/\r?\n/)
            .map(line => line.trim()).filter(line => line && !line.startsWith('#') && line.includes('='))
            .map(line => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1).trim()]));
    }

    // store credentials for --instant: env vars, else mobile/release/keystore.properties (paths relative to release/)
    static credentials(releaseDir, env = process.env) {
        const props = MobileRelease.readProperties(path.join(releaseDir, 'keystore.properties'));
        const filePath = value => value ? path.resolve(releaseDir, value) : null;
        return {
            signed: !!props.storeFile && fs.existsSync(path.resolve(releaseDir, props.storeFile)),
            playServiceAccount: env.FOCTL_PLAY_SERVICE_ACCOUNT ? path.resolve(env.FOCTL_PLAY_SERVICE_ACCOUNT) : filePath(props.playServiceAccount),
            ascKeyId: env.FOCTL_ASC_KEY_ID || props.ascKeyId || null,
            ascIssuerId: env.FOCTL_ASC_ISSUER_ID || props.ascIssuerId || null,
            ascKeyPath: env.FOCTL_ASC_KEY_PATH ? path.resolve(env.FOCTL_ASC_KEY_PATH) : filePath(props.ascKeyPath)
        };
    }

    // Capacitor 8's gradle needs JDK 21+; an older JAVA_HOME gives way to Android Studio's bundled JDK
    static javaHome(env = process.env, studio = '/Applications/Android Studio.app/Contents/jbr/Contents/Home') {
        const major = home => {
            try {
                const m = fs.readFileSync(path.join(home, 'release'), 'utf8').match(/JAVA_VERSION="(\d+)/);
                return m ? Number(m[1]) : 0;
            } catch (e) { return 0; }
        };
        if (env.JAVA_HOME && major(env.JAVA_HOME) >= 21) return env.JAVA_HOME;
        if (fs.existsSync(studio)) return studio;
        return env.JAVA_HOME || null;
    }

    static run(command, args, options = {}) {
        return new Promise((resolve, reject) => {
            const child = spawn(command, args, Object.assign({ stdio: 'inherit' }, options));
            child.on('error', reject);
            child.on('close', code => code === 0 ? resolve() : reject(new Error(`${[command].concat(args).join(' ')} exited with ${code}`)));
        });
    }

    // files under the mobile project that go into the --cloud zip; throws when a secret would be included
    static zipEntries(dir) {
        const entries = [];
        const secrets = [];
        const walk = rel => {
            fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).forEach(item => {
                const child = rel ? `${rel}/${item.name}` : item.name;
                if (item.isDirectory()) {
                    if (!(rel === '' && ZIP_SKIP_DIRS.includes(item.name)) && item.name !== 'node_modules') walk(child);
                } else if (item.isFile()) {
                    (SECRET_FILE.test(item.name) ? secrets : entries).push(child);
                }
            });
        };
        walk('');
        if (secrets.length) throw new Error(`Refusing to upload signing material: ${secrets.join(', ')} - move it into ${path.join(dir, 'release')}`);
        return entries;
    }

    static zip(dir, entries, filePath, top = 'project') {
        const { ZipArchive } = require('archiver');
        return new Promise((resolve, reject) => {
            const output = fs.createWriteStream(filePath);
            const archive = new ZipArchive({ zlib: { level: 9 } });
            output.on('close', () => resolve(filePath));
            archive.on('error', reject);
            archive.pipe(output);
            entries.forEach(rel => archive.file(path.join(dir, rel), { name: `${top}/${rel}` }));
            archive.finalize();
        });
    }

    static sha256(file) {
        return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }

    static base64url(value) {
        return Buffer.from(value).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    }

    // RS256 service-account assertion for Google's token endpoint
    static serviceAccountJwt(account, scope, now = Math.floor(Date.now() / 1000)) {
        const header = MobileRelease.base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
        const claims = MobileRelease.base64url(JSON.stringify({ iss: account.client_email, scope, aud: account.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
        const signature = crypto.createSign('RSA-SHA256').update(`${header}.${claims}`).sign(account.private_key);
        return `${header}.${claims}.${MobileRelease.base64url(signature)}`;
    }

    static async playToken(account, fetchFn = fetch) {
        const res = await fetchFn(account.token_uri || 'https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: MobileRelease.serviceAccountJwt(account, PLAY_SCOPE) }).toString()
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.access_token) throw new Error(`Google refused the service account: ${body.error_description || body.error || res.status}`);
        return body.access_token;
    }

    // same edit -> bundle -> mapping -> track -> commit sequence as the platform's PlayPublisher, draft for never-published apps
    static async playPublish(account, packageName, aabPath, track, fetchFn = fetch, mappingPath = null) {
        const token = await MobileRelease.playToken(account, fetchFn);
        const app = PLAY_API + encodeURIComponent(packageName);
        const call = async (method, url, body, raw = false) => {
            const res = await fetchFn(url, {
                method,
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': raw ? 'application/octet-stream' : 'application/json' },
                body: raw ? body : JSON.stringify(body || {})
            });
            return { code: res.status, body: await res.json().catch(() => null) };
        };
        const expect = (response, step) => {
            if (response.code >= 400 || !response.body) {
                const message = (response.body && response.body.error && response.body.error.message) || JSON.stringify(response.body);
                throw new Error(`Google Play could not ${step}: ${String(message).slice(0, 300)}`);
            }
            return response.body;
        };
        const edit = expect(await call('POST', `${app}/edits`, {}), 'start an edit');
        const editId = encodeURIComponent(edit.id);
        const bundle = expect(await call('POST', `${PLAY_UPLOAD}${encodeURIComponent(packageName)}/edits/${editId}/bundles?uploadType=media`, fs.readFileSync(aabPath), true), 'upload the bundle');
        const versionCode = String(bundle.versionCode);
        if (mappingPath && fs.existsSync(mappingPath) && fs.statSync(mappingPath).size > 0) {
            expect(await call('POST', `${PLAY_UPLOAD}${encodeURIComponent(packageName)}/edits/${editId}/apks/${versionCode}/deobfuscationFiles/proguard?uploadType=media`, fs.readFileSync(mappingPath), true), 'upload the R8 mapping file');
        }
        const release = status => call('PUT', `${app}/edits/${editId}/tracks/${encodeURIComponent(track)}`, { track, releases: [{ versionCodes: [versionCode], status }] });
        let status = 'completed';
        let result = await release(status);
        if (result.code >= 400 && JSON.stringify(result.body || '').toLowerCase().includes('draft')) {
            status = 'draft';
            result = await release(status);
        }
        expect(result, `set the release on the ${track} track`);
        expect(await call('POST', `${app}/edits/${editId}:commit`, {}), 'commit the release');
        return { track, versionCode, status };
    }

    // altool only finds a key named AuthKey_<id>.p8 in API_PRIVATE_KEYS_DIR
    static ascKeyDir(keyPath, keyId) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-asc-'));
        fs.copyFileSync(keyPath, path.join(dir, `AuthKey_${keyId}.p8`));
        fs.chmodSync(path.join(dir, `AuthKey_${keyId}.p8`), 0o600);
        return dir;
    }

    static exportOptions(file) {
        fs.writeFileSync(file, [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            '<plist version="1.0"><dict>',
            '<key>method</key><string>app-store-connect</string>',
            '<key>destination</key><string>export</string>',
            '<key>signingStyle</key><string>automatic</string>',
            '</dict></plist>',
            ''
        ].join('\n'));
        return file;
    }

    // records the platform did not take (offline, expired session) wait here for foctl mobile record --retry
    static pending(file) {
        return {
            all: () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : [],
            save: list => {
                if (!list.length) { if (fs.existsSync(file)) fs.unlinkSync(file); return; }
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, JSON.stringify(list, null, 2), { mode: 0o600 });
            }
        };
    }
}

module.exports = MobileRelease;
