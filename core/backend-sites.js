// backend/sites/<site>.json (+ <site>.<target>.json): the SEO part of each site's config.json, no network
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FOLDER = 'sites';
// config.json keys backend/ may manage; appName is the site's display name (og:site_name), not the platform app
const CONFIG_KEYS = ['appName', 'icon', 'lang', 'seo'];
const SEO_KEYS = ['title', 'description', 'ogImage', 'canonical', 'indexable', 'twitterCard', 'robotsExtra', 'structuredData'];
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

/** the managed part of a site's config.json; empty values left out */
const fromServer = config => {
    const out = {};
    CONFIG_KEYS.forEach(key => {
        let value = (config || {})[key];
        if (key === 'seo' && isObject(value)) value = Object.fromEntries(SEO_KEYS.filter(k => k in value && value[k] !== '' && value[k] !== null).map(k => [k, value[k]]));
        if (value === undefined || value === null || value === '' || (isObject(value) && !Object.keys(value).length)) return;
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
        Object.keys(values).filter(key => !CONFIG_KEYS.includes(key))
            .forEach(key => errors.push(`${rel}: ${key} is not a site setting backend/ manages (${CONFIG_KEYS.join(', ')})`));
        if (values.seo !== undefined) {
            if (!isObject(values.seo)) errors.push(`${rel}: seo must be an object`);
            else Object.keys(values.seo).filter(key => !SEO_KEYS.includes(key)).forEach(key => errors.push(`${rel}: seo.${key} is not an SEO setting (${SEO_KEYS.join(', ')})`));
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

/** pull: each site's server values; keys (or seo.<key>) already in <site>.<target>.json stay there */
const write = (dir, server, target) => {
    const local = read(dir);
    Object.entries(server).forEach(([name, config]) => {
        const targetFile = target ? (local.sites[name] || { targets: {} }).targets[target] : null;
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

module.exports = { FOLDER, CONFIG_KEYS, SEO_KEYS, read, forTarget, fromServer, diff, hasChanges, payload, check, write, fingerprint, conflicts, summary, fileOf };
