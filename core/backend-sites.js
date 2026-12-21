// backend/sites/<site>.json (+ <site>.<target>.json): each site's config.json values, no network
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FOLDER = 'sites';
// set by the platform on every save; every other config.json key is the app's own
const RESERVED_KEYS = ['organisation', 'name', 'key'];
const FILE_NAME = /^([a-z0-9][a-z0-9_-]*)(?:\.([A-Za-z0-9_-]+))?\.json$/;

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const fileOf = (name, target) => `${FOLDER}/${name}${target ? `.${target}` : ''}.json`;

// shared values with a target's over them; object sections merge one level
const merge = (base, over) => {
    const out = Object.assign({}, base);
    Object.entries(over || {}).forEach(([key, value]) => {
        out[key] = isObject(value) && isObject(out[key]) ? Object.assign({}, out[key], value) : value;
    });
    return out;
};

/** { sites: { <name>: { shared, targets: { <target>: {...} } } }, errors } */
const read = dir => {
    const base = path.join(dir, FOLDER);
    const sites = {};
    const errors = [];
    if (!fs.existsSync(base)) return { sites, errors };
    fs.readdirSync(base).filter(file => file.endsWith('.json')).sort().forEach(file => {
        const match = FILE_NAME.exec(file);
        if (!match) return errors.push(`${FOLDER}/${file}: name it <site>.json or <site>.<target>.json`);
        let value;
        try {
            value = JSON.parse(fs.readFileSync(path.join(base, file), 'utf8'));
        } catch (e) {
            return errors.push(`${FOLDER}/${file}: ${e.message}`);
        }
        const site = sites[match[1]] = sites[match[1]] || { shared: null, targets: {} };
        if (match[2]) site.targets[match[2]] = value;
        else site.shared = value;
    });
    return { sites, errors };
};

/** { <site>: config keys } for one target */
const forTarget = (local, target) => Object.fromEntries(Object.entries(local.sites).map(([name, site]) =>
    [name, merge(site.shared || {}, target ? site.targets[target] : null)]));

const isEmpty = value => value === undefined || value === null || value === '';

/** a site's config.json without the platform's keys; empty values left out */
const fromServer = config => {
    const out = {};
    Object.entries(config || {}).filter(([key]) => !RESERVED_KEYS.includes(key)).forEach(([key, value]) => {
        if (isObject(value)) value = Object.fromEntries(Object.entries(value).filter(([, v]) => !isEmpty(v)));
        if (isEmpty(value) || (isObject(value) && !Object.keys(value).length)) return;
        out[key] = value;
    });
    return out;
};

// local ⊆ server: an object only has to match the keys it lists; scalars compare as text
const covers = (server, local) => {
    if (Array.isArray(local)) return Array.isArray(server) && JSON.stringify(local) === JSON.stringify(server);
    if (isObject(local)) return isObject(server) && Object.keys(local).every(k => covers(server[k], local[k]));
    return String(local) === String(server);
};

/** { <site>: [changed keys] } - sites missing on the server are reported as missing */
const diff = (wanted, server) => Object.fromEntries(Object.entries(wanted).map(([name, config]) => [name,
    server[name] === undefined ? null : Object.keys(config).filter(key => !covers(server[name][key], config[key]))]));

const hasChanges = changes => Object.values(changes || {}).some(keys => keys && keys.length);

/** what PUT /sites/update gets: the identity the server needs, changed keys, object sections over the server's */
const payload = (keys, config, serverConfig, identity) => Object.assign({ organisation: identity.organisation, name: identity.appName },
    Object.fromEntries(keys.map(key => [key, isObject(config[key]) ? Object.assign({}, (serverConfig || {})[key] || {}, config[key]) : config[key]])));

/** Local checks: { errors, warnings }. projectSites: the site names fo.project.json lists. */
const check = (dir, projectSites = [], targets = []) => {
    const local = read(dir);
    const errors = local.errors.slice();
    const warnings = [];
    const checkValues = (rel, values) => {
        if (!isObject(values)) return errors.push(`${rel}: must be an object`);
        Object.keys(values).filter(key => RESERVED_KEYS.includes(key))
            .forEach(key => errors.push(`${rel}: ${key} is set by the platform, leave it out`));
        if (values.seo !== undefined) {
            if (!isObject(values.seo)) errors.push(`${rel}: seo must be an object`);
            if (isObject(values.seo) && values.seo.indexable !== undefined && typeof values.seo.indexable !== 'boolean') errors.push(`${rel}: seo.indexable must be true or false`);
        }
    };
    Object.entries(local.sites).forEach(([name, site]) => {
        if (!projectSites.includes(name)) errors.push(`${fileOf(name)}: ${name} is not a site in fo.project.json (sites: ${projectSites.join(', ') || 'none'})`);
        if (site.shared) checkValues(fileOf(name), site.shared);
        Object.entries(site.targets).forEach(([target, values]) => {
            checkValues(fileOf(name, target), values);
            if (targets.length && !targets.includes(target)) warnings.push(`${fileOf(name, target)}: no "${target}" target in fo.project.json`);
        });
    });
    return { errors, warnings };
};

const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};

/** pull: each site's server values; a site with a <site>.json keeps to the keys its files list; keys in <site>.<target>.json stay there */
const write = (dir, server, target) => {
    const local = read(dir);
    Object.entries(server).forEach(([name, config]) => {
        const site = local.sites[name];
        const targetFile = target && site ? site.targets[target] : null;
        if (site && site.shared) {
            const listed = new Set([site.shared || {}].concat(Object.values(site.targets)).flatMap(Object.keys));
            config = Object.fromEntries(Object.entries(config).filter(([key]) => listed.has(key)));
        }
        const shared = {};
        const over = {};
        Object.entries(config).forEach(([key, value]) => {
            const placed = (targetFile || {})[key];
            if (placed === undefined) return void (shared[key] = value);
            if (!isObject(value) || !isObject(placed)) return void (over[key] = value);
            Object.entries(value).forEach(([sub, v]) => {
                if (sub in placed) (over[key] = over[key] || {})[sub] = v;
                else (shared[key] = shared[key] || {})[sub] = v;
            });
        });
        writeJson(path.join(dir, fileOf(name)), shared);
        if (targetFile) writeJson(path.join(dir, fileOf(name, target)), over);
    });
};

const stable = value => Array.isArray(value) ? value.map(stable)
    : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const hash = value => crypto.createHash('sha1').update(JSON.stringify(stable(value))).digest('hex');

/** { <site>: hash of its managed server values } for snapshot.json */
const fingerprint = server => Object.fromEntries(Object.entries(server).map(([name, config]) => [name, hash(config)]));

/** sites with changes whose server values moved since the last pull/push */
const conflicts = (changes, snapshot, server) => Object.entries(changes || {})
    .filter(([name, keys]) => keys && keys.length && snapshot && snapshot[name] && server[name] && snapshot[name] !== hash(server[name]))
    .map(([name]) => `site ${name}`);

const summary = changes => Object.entries(changes || {}).map(([name, keys]) =>
    `Site ${name}: ${keys === null ? 'not on the server - deploy it first (foctl sites deploy)' : keys.length ? keys.join(', ') : 'match'}`);

module.exports = { FOLDER, RESERVED_KEYS, read, forTarget, fromServer, diff, hasChanges, payload, check, write, fingerprint, conflicts, summary, fileOf };
