const minimist = require('minimist');
const args = minimist(process.argv);
const { getConfigPath, readFile, writePrivate, ensurePrivate } = require('./utils');
const envPath = '.env';
ensurePrivate(getConfigPath(envPath));
// no ~/.foctl/.env yet: the shipped platform defaults (public app key)
const envVars = readFile(getConfigPath(envPath), true) || require('../templates/default.json');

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
    static setConfig = value => writePrivate(getConfigPath(envPath), JSON.stringify(value, null, 3));
    static getConfig = () => (envVars || {});
}

// fo.project.json's env (the repo's choice) wins over the config's default
let projectEnv = null;
let projectTarget = null;
try {
    const project = require('./project');
    const config = project.read();
    if (config) project.validate(config);
    projectEnv = project.selectedEnv(config, args);
    projectTarget = project.selectedTarget(config, args);
} catch (e) {
    if (/must be an http/.test(e.message)) throw e;
}
// --env <name> wins everywhere when it names a configured environment (buckets also takes --env <file>, config set --env.<key>=<value>)
const flagValue = typeof args.env === 'string' ? args.env : '';
const flagEnv = flagValue && flagValue !== 'default' && envVars && typeof envVars[flagValue] === 'object' ? flagValue : null;
if (flagValue && !flagEnv && /^[\w-]+$/.test(flagValue)) {
    console.error(`⚠ "${flagValue}" isn't a configured environment (${Object.keys(envVars || {}).filter(k => k !== 'default').join(', ') || 'none'}), using the default`);
}
if (envVars) {
    const name = flagEnv || projectEnv || envVars.default || Envs.env;
    if (projectEnv && (projectEnv === 'default' || !envVars[projectEnv] || typeof envVars[projectEnv] !== 'object')) {
        throw new Error(`This project's target uses environment "${projectEnv}", which isn't in ${getConfigPath(envPath)} (env is a foctl environment such as ${Object.keys(envVars).filter(k => k !== 'default').join(', ')}; put a deployment's name in "deployment")`);
    }
    Object.assign(Envs.config, envVars[name] || {});
    Envs.env = name;
}
// a target's own address (fo.project.json) wins over its environment's
if (projectTarget) {
    if (projectTarget.apiHost) Envs.config.apiHost = projectTarget.apiHost.replace(/\/+$/, '');
    if (projectTarget.origin) Envs.config.origin = projectTarget.origin.replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

module.exports = Envs