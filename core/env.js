const minimist = require('minimist');
const args = minimist(process.argv);
const { getPath, getFile, writePrivate, ensurePrivate } = require('./utils');
const envPath = '.env';
ensurePrivate(getPath(envPath));
const envVars = getFile(envPath, true);

class Envs {
    static args = args;
    static env = 'prod';
    static config = {
        apiHost: "https://api.frontendonly.com",
        appId: "",
        origin: "frontendonly.com",
        appName: "",
        organisation: ""
    };
    // holds the app key: owner-only
    static setConfig = value => writePrivate(getPath(envPath), JSON.stringify(value, null, 3));
    static getConfig = () => (envVars || {});
}

if (envVars) {
    Object.assign(Envs.config, envVars[envVars.default] || {});
    Envs.env = envVars.default || Envs.env;
}

module.exports = Envs