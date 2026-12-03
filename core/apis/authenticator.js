const { prompt } = require('../prompt');
const session = require('../session');
const httpRequestClient = require('../http.request');
const { log } = require('../ui');
const fs = require('fs');
const path = require('path');
const utils = require('../utils');
const { parseEnvFile } = require('../envfile');
const env = require('../env');

// API responses arrive either bare or wrapped as { status, result }
const unwrap = res => (res && res.result !== undefined && typeof res.result === 'object' ? res.result : res);

let authFileCache = null;

class Authenticator {
    static async connect(force, appInfo){
        const sessionData = session.get();
        if (sessionData && sessionData.tokens && sessionData.tokens.bearer && !force) {
            if ((+new Date) < sessionData.tokens.expires_at) return false;
            log.step('Reauthorizing...');
            const httpRequest = httpRequestClient.httpRequestObject('POST', '/user/reauthorize', {
                refresh_token: sessionData.tokens.refresh_token
            }, null, true);
            const tokens = unwrap(await httpRequestClient.httpClient(httpRequest));
            Object.assign(sessionData, tokens);
            session.store(sessionData);
            return true;
        }

        // non-interactive (CI, scripts): --email, FOCTL_EMAIL/FOCTL_PASSWORD, or an --auth file with the same keys
        // (flags win, then environment variables, then the file); a --password flag still works but lands in shell
        // history and the process list
        if (env.args.password) log.warn('--password is visible in shell history and the process list - prefer FOCTL_PASSWORD, --auth or the prompt');
        const fromFile = Authenticator.authFile();
        const email = env.args.email || process.env.FOCTL_EMAIL || fromFile.FOCTL_EMAIL;
        const password = (env.args.password && String(env.args.password)) || process.env.FOCTL_PASSWORD || fromFile.FOCTL_PASSWORD;
        const questions = [];
        if (!email) {
            questions.push({ message: "Email address", type: "input", name: "email" });
        }
        if (!password) {
            questions.push({ message: "Enter your password", type: "password", name: "password", mask: '*' });
        }
        const answers = questions.length ? await prompt(questions) : {};

        log.step(`Please wait while we log you in....`);
        const httpRequest = httpRequestClient.httpRequestObject('POST', '/user/authorize', {
            email: email || answers.email,
            password: password || answers.password
        }, null, true);
        let result = unwrap(await httpRequestClient.httpClient(httpRequest).catch(err => {
            throw new Error((err && err.message) || 'Authentication failed, please try again later');
        }));

        if (result && (result.status === 'mfa_setup_required' || result.message === 'mfa_setup_required')) {
            throw new Error('This account has to set up two-step sign-in first: sign in on the web, add an authenticator app, then run "foctl login" again');
        }
        if (result && result.status === 'mfa_required') {
            result = await Authenticator.secondFactor(result);
        }
        if (!result || !result.tokens || !result.tokens.bearer) {
            throw new Error('Sign-in did not return a session' + (result && result.message ? `: ${result.message}` : ''));
        }

        session.store(result);
        log.success(`User authorized: ${(result.userInfo && result.userInfo.email) || email || answers.email}`);
        return true;
    }

    // KEY=value lines (FOCTL_EMAIL, FOCTL_PASSWORD, FOCTL_OTP): --auth <file>, else auth.<env>.env or auth.env in the
    // config folder (the repo's .focli until migrated, else ~/.foctl); must be owner-only and, inside a repository, git-ignored
    static authFilePath() {
        const value = env.args.auth || env.args['auth-file'];
        if (value && value !== true) return path.resolve(String(value));
        return [`auth.${env.env}.env`, 'auth.env'].map(name => utils.getConfigPath(name)).find(file => fs.existsSync(file)) || null;
    }

    static authFile() {
        const file = Authenticator.authFilePath();
        if (!file) return {};
        if (authFileCache && authFileCache.file === file) return authFileCache.values;
        if (!fs.existsSync(file)) throw new Error(`Auth file not found: ${file}`);
        utils.assertPrivateFile(file);
        utils.assertNotCommittable(file);
        const values = parseEnvFile(fs.readFileSync(file, 'utf8'));
        const unknown = Object.keys(values).filter(k => !['FOCTL_EMAIL', 'FOCTL_PASSWORD', 'FOCTL_OTP'].includes(k));
        if (unknown.length) log.warn(`Ignoring unknown keys in ${file}: ${unknown.join(', ')}`);
        authFileCache = { file, values };
        return values;
    }

    // 2FA: a trusted-device token first (silently), then an authenticator or recovery code - from --code / FOCTL_OTP,
    // else asked (3 tries); --remember-device stores the device token the server returns
    static async secondFactor(step) {
        const verify = payload => httpRequestClient.httpClient(
            httpRequestClient.httpRequestObject('POST', '/user/authorize/mfa', Object.assign({ challenge_id: step.challenge_id }, payload), null, true)
        ).then(unwrap);

        const deviceToken = session.getDeviceToken();
        if (deviceToken) {
            try {
                const result = await verify({ deviceToken });
                log.info('Two-step sign-in: trusted device');
                return result;
            } catch (e) {
                session.storeDeviceToken(null);
                log.info('This device is no longer trusted - a code is needed');
            }
        }

        const supplied = (env.args.code !== undefined && String(env.args.code)) || process.env.FOCTL_OTP || Authenticator.authFile().FOCTL_OTP;
        const attempts = supplied ? 1 : 3;
        for (let attempt = 1; attempt <= attempts; attempt++) {
            const code = supplied || (await prompt({ type: 'input', name: 'code', message: 'Two-step sign-in: authenticator code (or a recovery code)' })).code;
            try {
                const result = await verify({ code: String(code).replace(/\s+/g, ''), rememberDevice: !!env.args['remember-device'] });
                if (result && result.deviceToken) {
                    session.storeDeviceToken(result.deviceToken);
                    log.info('This device is now trusted for two-step sign-in');
                }
                return result;
            } catch (err) {
                const message = (err && err.message) || 'Invalid code';
                if (attempt === attempts) throw new Error(`Two-step sign-in failed: ${message}`);
                log.warn(`${message} - try again (${attempts - attempt} left)`);
            }
        }
    }

    // an assumed-role token carries its own expiry (ms in expires_at, or seconds in exp); one that is past it, or about to be, is
    // refetched from the session, which connect() has already refreshed through the refresh token
    static isTokenExpired(token, marginMs = 60000){
        const parts = String(token || '').split('.');
        if (parts.length !== 3) return false;
        try {
            const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
            const expiresAt = payload.expires_at ? Number(payload.expires_at) : (payload.exp ? Number(payload.exp) * 1000 : null);
            return !!expiresAt && expiresAt - marginMs <= Date.now();
        } catch (e) {
            return false;
        }
    }

    static assumeRole(appInfo, force){
        return new Promise((resolve, reject) => {
            if (appInfo && appInfo.organisation && appInfo.appName){
                const assumedToken = session.getAssumedRoleToken(appInfo);
                if (assumedToken && !force && !Authenticator.isTokenExpired(assumedToken)) return resolve(assumedToken);

                log.step(`Assuming role for ${appInfo.organisation}:${appInfo.appName}`);
                const httpRequest = httpRequestClient.httpRequestObject('POST', '/oauth/assume/role', appInfo, null, true);
                httpRequestClient.setAuthorization(httpRequest);
                httpRequestClient.httpClient(httpRequest).then(response => {
                    // the server answers { accessToken } (oauth.php); older builds sent { token }
                    const body = (response && response.result) || response || {};
                    const token = body.accessToken || body.token;
                    if (!token) return reject(new Error(`Could not assume a role for ${appInfo.organisation}/${appInfo.appName}: the server returned no token`));
                    session.storeAssumedRoleToken(appInfo, token);
                    resolve(token);
                }, reject);
            } else {
                resolve(null);
            }
        });
    }
}

module.exports = Authenticator;

