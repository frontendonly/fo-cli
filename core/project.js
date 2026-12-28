// fo.project.json: which org/app (and staging app) a repo's backend/ belongs to. Committed, so it never holds secrets.
const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = 'fo.project.json';
const SECRET_KEYS = /key|secret|token|password/i;
// sites.<name> in fo.project.json answers the matching "foctl sites deploy" questions
const SITE_KEYS = ['version', 'changeLog', 'dirPath', 'filePath', 'compress', 'cleanWorkSpace', 'useAsRoot'];
const SITE_PATH_KEYS = ['dirPath', 'filePath'];
// apiSpec in fo.project.json answers "foctl api spec" flags: out, client (bundled copy), docs and to
const API_SPEC_KEYS = ['out', 'client', 'docs', 'to'];

// the nearest fo.project.json from dir upwards, or null
const findRoot = (dir = process.cwd()) => {
    let current = path.resolve(dir);
    for (;;) {
        if (fs.existsSync(path.join(current, FILE))) return current;
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
    }
};

const read = (dir = process.cwd()) => {
    const root = findRoot(dir);
    if (!root) return null;
    const config = JSON.parse(fs.readFileSync(path.join(root, FILE), 'utf-8'));
    return Object.assign({ backend: 'backend' }, config, { root });
};

const validate = config => {
    const bad = Object.keys(config || {}).concat(...Object.values((config && config.targets) || {}).map(t => Object.keys(t || {}))).filter(key => SECRET_KEYS.test(key));
    if (bad.length) throw new Error(`${FILE} is committed, so it can't hold ${bad.join(', ')} - use foctl vars or ~/.foctl/.env`);
    if (!config.organisation || !config.app) throw new Error(`${FILE} needs "organisation" and "app"`);
    Object.entries(config.sites || {}).forEach(([name, site]) => {
        const unknown = Object.keys(site || {}).filter(key => !SITE_KEYS.includes(key));
        if (unknown.length) throw new Error(`${FILE}: sites.${name} can't have ${unknown.join(', ')} - use ${SITE_KEYS.join(', ')}`);
    });
    if (config.apiSpec !== undefined) {
        const spec = config.apiSpec;
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error(`${FILE}: apiSpec must be an object`);
        const unknown = Object.keys(spec).filter(key => !API_SPEC_KEYS.includes(key));
        if (unknown.length) throw new Error(`${FILE}: apiSpec can't have ${unknown.join(', ')} - use ${API_SPEC_KEYS.join(', ')}`);
        API_SPEC_KEYS.filter(key => spec[key] !== undefined && typeof spec[key] !== 'string' && !(key === 'client' && spec[key] === true))
            .forEach(key => { throw new Error(`${FILE}: apiSpec.${key} must be a string`); });
    }
    Object.entries(config.targets || {}).forEach(([name, t]) => {
        ['apiHost', 'origin'].filter(key => t && t[key] && !/^https?:\/\/[^\s/]+/.test(t[key]))
            .forEach(key => { throw new Error(`${FILE}: targets.${name}.${key} must be an http(s):// address`); });
        if (t && t.deployment !== undefined && t.deployment !== false && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(String(t.deployment)) && !/^[\w-]+$/.test(String(t.deployment))) {
            throw new Error(`${FILE}: targets.${name}.deployment must be a deployment name (e.g. prod) or a host name (e.g. abc.frontendonly.com)`);
        }
    });
    return config;
};

const write = (dir, config) => {
    const { root, ...rest } = validate(config);
    fs.writeFileSync(path.join(dir, FILE), JSON.stringify(rest, null, 2) + '\n');
};

const DEFAULT_TARGET = 'live';

// a target by name -> { organisation, appName, env, restart }. "targets" in fo.project.json wins; without it, live is the
// project's app and staging its "staging" app, both in the project's env
const target = (config, name = DEFAULT_TARGET) => {
    const configured = (config.targets || {})[name];
    if (configured) {
        return Object.assign({
            organisation: configured.organisation || config.organisation,
            appName: configured.app || config.app,
            env: configured.env || config.env || null,
            restart: configured.restart || null
        }, configured.replicaOf ? { replicaOf: configured.replicaOf } : {}, configured.deployment !== undefined ? { deployment: configured.deployment } : {}, configured.apiHost ? { apiHost: configured.apiHost } : {}, configured.origin ? { origin: configured.origin } : {});
    }
    if (name === 'live') return { organisation: config.organisation, appName: config.app, env: config.env || null, restart: null };
    if (name === 'staging') {
        if (!config.staging) throw new Error(`No staging app in ${FILE} - add "staging": "<app>" (or targets.staging) or run foctl backend staging create`);
        return { organisation: config.organisation, appName: config.staging, env: config.env || null, restart: null };
    }
    throw new Error(`Unknown target "${name}" - ${FILE} has ${Object.keys(config.targets || {}).concat(['live']).filter((v, i, a) => a.indexOf(v) === i).join(', ')}`);
};

// commands whose actions take a target after them: "foctl backend push dev", "foctl deployments ssh live"
const TARGET_COMMANDS = ['backend', 'sites', 'deployments'];
const targetNames = config => [...new Set(Object.keys((config && config.targets) || {}).concat([DEFAULT_TARGET], config && config.staging ? ['staging'] : []))];

// the word after "<command> <action>" when it names one of the project's targets
const positionalTarget = (config, argv = {}) => {
    const words = (argv._ || []).slice(2).map(String);
    if (!config || !TARGET_COMMANDS.includes(words[0]) || words[2] === undefined) return null;
    return targetNames(config).includes(words[2]) ? words[2] : null;
};

// the target this run names: --to/--from, a target word, or local for "backend dev"; null when none is named
const selectedTargetName = (argv = {}, config = null) => argv.to || argv.from || positionalTarget(config, argv)
    || (argv._ && argv._[2] === 'backend' && argv._[3] === 'dev' ? 'local' : null);

// that target, else live (whose env and address a command without one uses); null for an unknown name
const selectedTarget = (config, argv = {}) => {
    if (!config) return null;
    try { return target(config, String(selectedTargetName(argv, config) || DEFAULT_TARGET)); } catch (e) { return null; }
};

// the environment this run talks to: the named target's env, else the project's env (null = the config default)
const selectedEnv = (config, argv = {}) => {
    if (!config) return null;
    const chosen = selectedTarget(config, argv);
    return (chosen && chosen.env) || config.env || null;
};

const backendDir = config => path.join(config.root, config.backend || 'backend');

// org/app for a command run inside a project when none was named: the --to target, else live
const instanceFromProject = (config, argv = {}) => {
    if (!config) return null;
    const chosen = target(config, String(selectedTargetName(argv, config) || DEFAULT_TARGET));
    return { organisation: chosen.organisation, appName: chosen.appName };
};

const siteNames = config => Object.keys((config && config.sites) || {});

// a site's saved deploy answers, paths resolved from the project root
const siteDeployDefaults = (config, name) => {
    const site = ((config && config.sites) || {})[name];
    if (!site) return {};
    const defaults = Object.fromEntries(Object.entries(site)
        .filter(([key, value]) => SITE_KEYS.includes(key) && value !== undefined && value !== null)
        .map(([key, value]) => [key, SITE_PATH_KEYS.includes(key) ? path.resolve(config.root, String(value)) : value]));
    // a site zipped from dirPath needs no saved filePath; the temp zip is removed after the upload
    if (defaults.compress === true && defaults.dirPath && defaults.filePath === undefined)
        defaults.filePath = path.join(os.tmpdir(), `foctl-site-${name}-${process.pid}-${Date.now()}.zip`);
    return defaults;
};

// a deployment name (prod) -> its host, from the app's deployment list; null for one the platform itself serves
const isHostName = value => /\./.test(String(value));
const deploymentHost = (deployments, name) => {
    const match = (deployments || []).find(d => d && d.envName === name);
    if (!match) throw new Error(`No deployment named "${name}" - the app has: ${(deployments || []).map(d => d && d.envName).filter(Boolean).join(', ') || 'none'}`);
    if (match.standalone === false) return null;
    const host = (((match.instance || {}).domains || [])[0] || {}).name;
    if (!host) throw new Error(`Deployment "${name}" has no domain yet`);
    return host;
};

// the app whose key signs an archive: a replica is imported under its source app's key; replicaOf is "app" or "org/app"
const signer = (config, name) => {
    const t = target(config, name);
    const [organisation, appName] = String(t.replicaOf || '').includes('/') ? t.replicaOf.split('/') : [t.organisation, t.replicaOf || t.appName];
    return { organisation, appName };
};

module.exports = { API_SPEC_KEYS, FILE, DEFAULT_TARGET, TARGET_COMMANDS, SITE_KEYS, targetNames, positionalTarget, findRoot, read, write, validate, target, signer, selectedTargetName, selectedTarget, selectedEnv, backendDir, instanceFromProject, siteNames, siteDeployDefaults, isHostName, deploymentHost };
