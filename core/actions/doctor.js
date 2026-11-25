const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const axios = require('axios');
const env = require('../env');
const session = require('../session');
const utils = require('../utils');
const { log, color } = require('../ui');

// foctl doctor [--json]: checks this machine/project setup; exits 1 when something is broken
const ok = (check, detail) => ({ check, status: 'ok', detail });
const warn = (check, detail) => ({ check, status: 'warn', detail });
const fail = (check, detail) => ({ check, status: 'fail', detail });

const isPrivate = file => process.platform === 'win32' || !(fs.statSync(file).mode & 0o077);

function gitIgnored(file) {
    const dir = path.dirname(path.resolve(file));
    try {
        execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' });
    } catch (e) {
        return null; // not in a repository
    }
    try {
        execFileSync('git', ['-C', dir, 'check-ignore', '-q', path.resolve(file)], { stdio: 'ignore' });
        return true;
    } catch (e) {
        return false;
    }
}

module.exports = async () => {
    const results = [];
    const major = Number(process.versions.node.split('.')[0]);
    results.push(major >= 18 ? ok('Node.js', process.versions.node) : fail('Node.js', `${process.versions.node} - fo-cli needs 18 or newer`));

    const host = env.config.apiHost;
    let parsed = null;
    try { parsed = new URL(host); } catch (e) {}
    if (!parsed) {
        results.push(fail('API host', `invalid apiHost "${host}" in ${utils.getConfigPath('.env')}`));
    } else {
        const local = /^(localhost|127\.|.*\.local$)/.test(parsed.hostname);
        results.push(parsed.protocol === 'https:' || local ? ok('API host', `${host} (env "${env.env}")`) : warn('API host', `${host} is not https - credentials travel unencrypted`));
        const started = Date.now();
        try {
            // the same headers as a real request (X-REQ-OPTS, app key) - the API rejects requests without them
            let headers = {};
            try { headers = require('../http.request').httpRequestObject('GET', '/health/check', null, null, true).headers; } catch (e) {}
            const res = await axios.get(`${host.replace(/\/$/, '')}/health/check`, { timeout: 10000, validateStatus: () => true, headers });
            const took = Date.now() - started;
            const message = res.data && typeof res.data === 'object' && res.data.message ? ` - ${res.data.message}` : '';
            if (res.status >= 500) {
                results.push(fail('API reachable', `HTTP ${res.status}${message} (the server is up but failing - check its log)`));
            } else {
                results.push(ok('API reachable', `HTTP ${res.status} in ${took} ms`));
            }
            // macOS resolves *.local through mDNS first; without a ::1 hosts entry every connection waits ~5s
            if (took > 4000 && parsed.hostname.endsWith('.local')) {
                results.push(warn('Slow name lookup', `${parsed.hostname} took ${took} ms - add "::1 ${parsed.hostname}" to /etc/hosts (or use a .test name)`));
            }
        } catch (e) {
            const slowLocal = e.code === 'ECONNABORTED' && parsed.hostname.endsWith('.local');
            results.push(fail('API reachable', slowLocal
                ? `timed out - ${parsed.hostname} is a .local name: add "::1 ${parsed.hostname}" to /etc/hosts so macOS stops waiting on mDNS`
                : (e.code || e.message)));
        }
    }

    const appKey = env.config.appId || env.config.apiKey || env.config.appKey;
    results.push(appKey ? ok('App key', `set for "${env.env}"`) : fail('App key', `missing for "${env.env}" - add "appId" to ${utils.getConfigPath('.env')}`));
    results.push(env.config.organisation && env.config.appName
        ? ok('Platform app', `${env.config.organisation}/${env.config.appName}`)
        : fail('Platform app', `"organisation"/"appName" not set for "${env.env}" - the API rejects every request; run: foctl config set --env.${env.env}.organisation=<org> --env.${env.env}.appName=<app>`));

    const current = session.get();
    if (!current || !current.tokens || !current.tokens.bearer) {
        results.push(warn('Session', 'not logged in - run "foctl login"'));
    } else {
        const expires = current.tokens.expires_at;
        const who = (current.userInfo && current.userInfo.email) || 'unknown user';
        results.push(ok('Session', `${who}${expires ? `, token ${Date.now() < expires ? 'valid until' : 'expired at (renews on next use)'} ${new Date(expires).toLocaleString()}` : ''}`));
    }

    for (const [label, file] of [['Session file', utils.getHomePath('session')], ['Project config', utils.getConfigPath('.env')]]) {
        if (!fs.existsSync(file)) continue;
        results.push(isPrivate(file) ? ok(label, `${file} (owner only)`) : fail(label, `${file} is readable by other users - run: chmod 600 "${file}"`));
    }

    if (utils.folders.mode === 'legacy') results.push(warn('Data folder', `${path.resolve(utils.LEGACY_FOLDER)} is inside this repo - run "foctl migrate" to move it to ~/.foctl`));
    else results.push(ok('Data folder', utils.getPath()));
    const dataFolder = utils.getPath();
    const ignored = gitIgnored(path.join(dataFolder, '.env'));
    if (ignored === false) results.push(fail('Git ignore', `${dataFolder}/ is inside a git repository and not ignored - add it to .gitignore`));
    else if (ignored === true) results.push(ok('Git ignore', `${dataFolder}/ is ignored`));

    const orgs = Object.keys(utils.foJson.get());
    results.push(orgs.length ? ok('Local data', `${orgs.length} organisation(s) loaded`) : warn('Local data', 'no organisations - run "foctl org load"'));

    if (fs.existsSync('jeli.json')) {
        try {
            const projects = Object.keys(JSON.parse(fs.readFileSync('jeli.json', 'utf8')).projects || {});
            results.push(ok('jeli.json', `${projects.length} project(s): ${projects.join(', ')}`));
        } catch (e) {
            results.push(fail('jeli.json', e.message));
        }
        if (fs.existsSync('fo.deploy.json')) {
            try {
                JSON.parse(fs.readFileSync('fo.deploy.json', 'utf8'));
                results.push(ok('fo.deploy.json', 'valid'));
            } catch (e) {
                results.push(fail('fo.deploy.json', e.message));
            }
        }
    }

    if (results.some(r => r.status === 'fail')) process.exitCode = 1;
    if (env.args.json) return log.json(results);
    const icon = { ok: color.green('✔'), warn: color.yellow('⚠'), fail: color.red('✖') };
    results.forEach(r => log.plain(`${icon[r.status]} ${color.bold(r.check)}  ${r.detail}`));
};
