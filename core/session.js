const fs = require('fs');
const utils = require('./utils');
const env = require('./env');
const { log } = require('./ui');
// Session lives in the user's home directory (not the project) so a single
// login is reused across every fo-cli project on this machine.
const sessionDir = utils.getHomePath();
const sessionFile = utils.getHomePath('session');
let cacheData = null;
const getTokenKey = appInfo => `${appInfo.organisation}:${appInfo.appName}`;

// tokens: owner-only (0600 file, 0700 folder)
const persist = () => {
    utils.writePrivate(sessionFile, JSON.stringify(cacheData, null, 3));
    try { fs.chmodSync(sessionDir, 0o700); } catch (e) {}
};

class Sessions {
    static store(data){
        cacheData = cacheData || {};
        // a trusted-device token (2FA "remember this device") outlives individual logins
        const deviceToken = cacheData[env.env]?.deviceToken;
        cacheData[env.env] = deviceToken && data && !data.deviceToken ? { ...data, deviceToken } : data;
        persist();
    }

    static getDeviceToken(){
        Sessions.get();
        return cacheData?.[env.env]?.deviceToken || null;
    }

    static storeDeviceToken(token){
        Sessions.get();
        cacheData = cacheData || {};
        cacheData[env.env] = Object.assign({}, cacheData[env.env], { deviceToken: token || undefined });
        if (!token) delete cacheData[env.env].deviceToken;
        persist();
    }

    static storeAssumedRoleToken(appInfo, token){
        cacheData = cacheData || {};
        cacheData[env.env] = cacheData[env.env] || {};
        if (!cacheData[env.env].assumedRoles) {
            cacheData[env.env].assumedRoles = {};
        }
        // store the assumedToken
        cacheData[env.env].assumedRoles[getTokenKey(appInfo)] = token;
        persist();
    };

    static getAssumedRoleToken(appInfo){
        const assumedRoles = cacheData[env.env]?.assumedRoles;
        return assumedRoles ? assumedRoles[getTokenKey(appInfo)] : null;
    }

    static get(destroyProcess){
        if (!cacheData) {
            try {
                utils.ensurePrivate(sessionFile);
                cacheData = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
            } catch (e) {
                if (destroyProcess) {
                    log.error(`No active session, please login and try again`);
                    process.exit(1);
                }
                cacheData = {};
            }
        }

        return cacheData[env.env];
    }

    static getKey(key){
        return cacheData?.[env.env]?.[key];
    }
}

module.exports = Sessions;
