// backend/ parts the import archive doesn't carry: scheduler jobs, declared event topics, Kafka and email.
// Each lives in <file>.json with per-target values in <file>.<target>.json; secrets come from ~/.foctl/secrets, never the repo.
const fs = require('fs');
const path = require('path');
const utils = require('./utils');
const { parseEnvFile } = require('./envfile');
const { covers, same, writeJson, LAYOUT } = require('./backend');

const KAFKA_SECRETS = ['sslCaContent', 'sslCertContent', 'sslKeyContent', 'saslPassword'];
// EmailConfigService::PROVIDER_SECRET_FIELDS
const EMAIL_SECRETS = { smtp: ['password'], sendgrid: ['apiKey'], mailgun: ['apiKey'], postmark: ['serverToken'], ses: ['secret'], azure: ['clientSecret'] };
const ALL_EMAIL_SECRETS = [...new Set(Object.values(EMAIL_SECRETS).flat())];
const ROUTING_KEYS = ['type', 'enable', 'domain', 'zoneId', 'mx', 'txt'];
const JOB_KEYS = ['period', 'svc', 'maxTimeout', 'description', 'enabled'];
const ACLS = ['public', 'private'];
const MODES = { 1: 'read', 2: 'write', 3: 'read-write' };

// kind: map = { <name>: {...} }, single = one object. targetKeys go to <file>.<target>.json on pull.
const PARTS = [
    { key: 'jobs', file: 'scheduler/jobs', kind: 'map', targetKeys: [] },
    { key: 'topics', file: 'events/topics', kind: 'map', targetKeys: ['subscribers'] },
    { key: 'kafkaConnectors', file: 'kafka/connectors', kind: 'map', targetKeys: ['bootstrapServers', 'saslUsername'] },
    { key: 'kafkaSubscriptions', file: 'kafka/subscriptions', kind: 'map', targetKeys: [] },
    { key: 'kafkaConfig', file: 'kafka/config', kind: 'single', targetKeys: [] },
    { key: 'email', file: 'email/config', kind: 'single', targetKeys: ['host', 'username', 'fromEmail', 'region', 'domain'] },
    { key: 'emailRouting', file: 'email/routing', kind: 'single', targetKeys: ['domain', 'zoneId'] }
];
const FOLDERS = [...new Set(PARTS.map(part => part.file.split('/')[0]))];
const partOf = key => PARTS.find(part => part.key === key);

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const fileOf = (part, target) => `${part.file}${target ? `.${target}` : ''}.json`;

// { <part key>: { base, targets: { <target>: {...} } } }; a part with no file at all is not managed (absent)
const read = dir => {
    const errors = [];
    const parts = {};
    PARTS.forEach(part => {
        const folder = path.join(dir, path.dirname(part.file));
        const stem = path.basename(part.file);
        if (!fs.existsSync(folder)) return;
        const load = rel => {
            try { return JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf-8')); } catch (e) { errors.push(`${rel}: not valid JSON (${e.message})`); return null; }
        };
        const base = fs.existsSync(path.join(dir, fileOf(part))) ? load(fileOf(part)) : null;
        const targets = {};
        fs.readdirSync(folder).forEach(name => {
            const match = new RegExp(`^${stem}\\.([\\w-]+)\\.json$`).exec(name);
            if (match) targets[match[1]] = load(fileOf(part, match[1]));
        });
        if (base !== null || Object.keys(targets).length) parts[part.key] = { base, targets };
    });
    return { parts, errors };
};

// the values one target gets: the shared file with <file>.<target>.json over it (per item for maps)
const forTarget = (local, target) => {
    const out = {};
    PARTS.forEach(part => {
        const entry = local.parts[part.key];
        if (!entry) return;
        const base = entry.base || {};
        const over = entry.targets[target] || {};
        out[part.key] = part.kind === 'single'
            ? Object.assign({}, base, over)
            : Object.fromEntries([...new Set(Object.keys(base).concat(Object.keys(over)))]
                .map(name => [name, Object.assign({}, base[name] || {}, over[name] || {})]));
    });
    return out;
};

const pick = (value, keys) => Object.fromEntries(keys.filter(key => value[key] !== undefined && value[key] !== null).map(key => [key, value[key]]));
const omit = (value, keys) => Object.fromEntries(Object.entries(value || {}).filter(([key]) => !keys.includes(key)));
const blankHeaders = dispatch => (isObject(dispatch) && isObject(dispatch.headers)
    ? Object.assign({}, dispatch, { headers: Object.fromEntries(Object.keys(dispatch.headers).map(name => [name, ''])) })
    : dispatch);

// app-registered (svc) jobs only: the platform's built-in jobs belong to the platform
const jobsFromApi = response => Object.fromEntries(((response || {}).jobs || []).filter(job => job.custom === true).map(job => {
    const out = pick(job, JOB_KEYS);
    if (!out.description) delete out.description;
    out.enabled = job.enabled !== false;
    return [job.name, out];
}));

const modeName = value => MODES[value] || (Object.values(MODES).includes(value) ? value : 'read-write');
const topicsFromApi = list => Object.fromEntries((Array.isArray(list) ? list : []).map(topic => {
    const out = { acl: Number(topic.privacy) === 0 ? 'private' : 'public', mode: modeName(topic.access) };
    if (Array.isArray(topic.subscribers) && topic.subscribers.length) out.subscribers = topic.subscribers.slice().sort();
    return [topic.name, out];
}));

const connectorsFromApi = list => Object.fromEntries((Array.isArray(list) ? list : []).map(c => [c.name, omit(c, ['id', 'org', 'app', 'name', 'createdAt', 'updatedAt'].concat(KAFKA_SECRETS))]));

const subscriptionKey = (connector, topic) => `${connector}/${topic}`;
const subscriptionsFromApi = (list, connectors) => {
    const nameOf = Object.fromEntries((Array.isArray(connectors) ? connectors : []).map(c => [c.id, c.name]));
    return Object.fromEntries((Array.isArray(list) ? list : []).filter(sub => nameOf[sub.connectorId]).map(sub => {
        const out = omit(sub, ['id', 'org', 'app', 'groupId', 'connectorId', 'topic', 'workflowId', 'createdAt']);
        if (sub.workflowId) out.workflow = sub.workflowId;
        if (out.dispatch) out.dispatch = blankHeaders(out.dispatch);
        return [subscriptionKey(nameOf[sub.connectorId], sub.topic), out];
    }));
};

const kafkaConfigFromApi = config => pick(config || {}, ['maxConsumers', 'maxProducers']);
const emailFromApi = config => Object.fromEntries(Object.entries(config || {})
    .filter(([key]) => !['orgManaged', 'warnings'].includes(key) && !/^has[A-Z]/.test(key) && !ALL_EMAIL_SECRETS.includes(key))
    .filter(([, value]) => value !== null));
const emailRoutingFromApi = config => pick(config || {}, ROUTING_KEYS);

// server responses -> the same shapes backend/ holds; a part the server couldn't give is left out
const fromServer = raw => {
    const out = {};
    if (raw.jobs !== undefined) out.jobs = jobsFromApi(raw.jobs);
    if (raw.topics !== undefined) out.topics = topicsFromApi(raw.topics);
    if (raw.kafkaConnectors !== undefined) out.kafkaConnectors = connectorsFromApi(raw.kafkaConnectors);
    if (raw.kafkaSubscriptions !== undefined && raw.kafkaConnectors !== undefined) out.kafkaSubscriptions = subscriptionsFromApi(raw.kafkaSubscriptions, raw.kafkaConnectors);
    if (raw.kafkaConfig !== undefined) out.kafkaConfig = kafkaConfigFromApi(raw.kafkaConfig);
    if (raw.email !== undefined) {
        out.email = emailFromApi(raw.email);
        // which secrets the server holds (GET masks them as has<Field>)
        out.emailHas = Object.fromEntries(Object.keys(raw.email || {}).filter(key => /^has[A-Z]/.test(key) && raw.email[key])
            .map(key => [key.charAt(3).toLowerCase() + key.slice(4), true]));
    }
    if (raw.emailRouting !== undefined) out.emailRouting = emailRoutingFromApi(raw.emailRouting);
    return out;
};

// server state -> backend/ files, target-only values in <file>.<target>.json
const write = (dir, server, target) => {
    PARTS.forEach(part => {
        const value = server[part.key];
        if (value === undefined) return;
        if (part.kind === 'single') {
            writeJson(path.join(dir, fileOf(part)), omit(value, part.targetKeys));
            const over = pick(value, part.targetKeys);
            if (target && Object.keys(over).length) writeJson(path.join(dir, fileOf(part, target)), over);
            return;
        }
        const names = Object.keys(value).sort();
        writeJson(path.join(dir, fileOf(part)), Object.fromEntries(names.map(name => [name, omit(value[name], part.targetKeys)])));
        const over = Object.fromEntries(names.map(name => [name, pick(value[name], part.targetKeys)]).filter(([, v]) => Object.keys(v).length));
        if (target && Object.keys(over).length) writeJson(path.join(dir, fileOf(part, target)), over);
    });
};

const headerNames = dispatch => (isObject(dispatch) && isObject(dispatch.headers) ? Object.keys(dispatch.headers).sort() : []);
const withoutHeaderValues = value => Object.assign({}, value, value.dispatch ? { dispatch: blankHeaders(value.dispatch) } : {});
const missingMembers = (local, server) => (local.subscribers || []).filter(id => !(server.subscribers || []).includes(id));

// does the server already hold what backend/ says? (local ⊆ server, like settings)
const MATCHES = {
    jobs: (local, server) => covers(server, Object.assign({ enabled: true }, local)),
    topics: (local, server) => local.acl === server.acl && local.mode === server.mode && !missingMembers(local, server).length,
    kafkaConnectors: (local, server) => covers(server, omit(local, KAFKA_SECRETS)),
    kafkaSubscriptions: (local, server) => covers(withoutHeaderValues(server), withoutHeaderValues(local)) && same(headerNames(local.dispatch), headerNames(server.dispatch))
};

/** What differs per managed part: maps { added, changed, serverOnly }, singles { changed }; unavailable = the server didn't answer. */
const diff = (wanted, server) => {
    const out = {};
    PARTS.forEach(part => {
        const local = wanted[part.key];
        if (local === undefined) return;
        if (server[part.key] === undefined) return (out[part.key] = { unavailable: true });
        const remote = server[part.key];
        if (part.kind === 'single') return (out[part.key] = { changed: Object.keys(local).length > 0 && !covers(remote, local) });
        const matches = MATCHES[part.key];
        out[part.key] = {
            added: Object.keys(local).filter(name => !(name in remote)),
            changed: Object.keys(local).filter(name => name in remote && !matches(local[name], remote[name])),
            serverOnly: Object.keys(remote).filter(name => !(name in local))
        };
    });
    return out;
};

const hasChanges = (changes, { prune = false } = {}) => Object.values(changes).some(c => !c.unavailable
    && (c.changed === true || (c.added || []).length || (Array.isArray(c.changed) && c.changed.length) || (prune && (c.serverOnly || []).length)));

const summary = changes => PARTS.filter(part => changes[part.key]).map(part => {
    const c = changes[part.key];
    const name = part.file;
    if (c.unavailable) return `${name}: not available on this app (skipped)`;
    if (part.kind === 'single') return `${name}: ${c.changed ? 'changed' : 'match'}`;
    return `${name}: ${c.added.length} new, ${c.changed.length} changed${c.serverOnly.length ? `, ${c.serverOnly.length} only on the server (kept; --prune removes them)` : ''}`;
});

// ~/.foctl/secrets/<repo>/backend.<target>.env
const secretsFile = (root, target) => utils.getConfigPath('secrets', path.basename(path.resolve(root)), `backend.${utils.safeSegment(String(target))}.env`);
const readSecrets = file => (fs.existsSync(file) ? parseEnvFile(fs.readFileSync(file, 'utf8')) : {});
const secretKey = (...parts) => parts.join('_').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
const connectorSecretKey = (connector, field) => secretKey('KAFKA', connector, field);
const headerSecretKey = (subscription, header) => secretKey('KAFKA_SUB', subscription, 'HEADER', header);
const emailSecretKey = field => secretKey('EMAIL', field);

/** Local only: { errors, warnings } for the managed parts - shape, references and secrets that must not be in the repo. */
const check = (dir, local = read(dir)) => {
    const errors = local.errors.slice();
    const warnings = [];
    PARTS.forEach(part => {
        const entry = local.parts[part.key];
        if (!entry) return;
        [[fileOf(part), entry.base]].concat(Object.entries(entry.targets).map(([t, v]) => [fileOf(part, t), v])).forEach(([rel, value]) => {
            if (value === null) return;
            if (!isObject(value)) return errors.push(`${rel}: must be an object`);
            const items = part.kind === 'map' ? Object.entries(value) : [[null, value]];
            items.forEach(([name, item]) => {
                const where = name ? `${rel}: ${name}` : rel;
                if (!isObject(item)) return errors.push(`${where} must be an object`);
                CHECKS[part.key](item, where, errors, warnings, name, rel === fileOf(part));
            });
        });
    });
    const merged = forTarget(local, null);
    if (merged.jobs) {
        let routes = {};
        try { routes = JSON.parse(fs.readFileSync(path.join(dir, LAYOUT.routes), 'utf-8')); } catch (e) {}
        missingJobRoutes(merged.jobs, Object.keys(routes))
            .forEach(([name, svc]) => errors.push(`${fileOf(partOf('jobs'))}: ${name} calls ${svc}, which isn't in ${LAYOUT.routes} - add it as "${svc}": { controller, ... }`));
    }
    if (merged.kafkaSubscriptions && merged.kafkaConnectors) {
        Object.keys(merged.kafkaSubscriptions).forEach(key => {
            const connector = key.split('/')[0];
            if (!(connector in merged.kafkaConnectors)) errors.push(`${fileOf(partOf('kafkaSubscriptions'))}: ${key} uses connector ${connector}, which isn't in ${fileOf(partOf('kafkaConnectors'))}`);
        });
    }
    return { errors, warnings };
};

const CHECKS = {
    jobs: (job, where, errors, warnings, name, isBase) => {
        if (!/^[\w.-]+$/.test(name)) errors.push(`${where}: a job name may only use letters, digits, ".", "_" and "-"`);
        if (isBase && !job.period) errors.push(`${where}: needs a cron period, e.g. "*/5 * * * *"`);
        if (job.period && String(job.period).trim().split(/\s+/).length !== 5) errors.push(`${where}: period must have five cron fields`);
        if (isBase && !job.svc) errors.push(`${where}: needs svc, the cron route it calls`);
        if (job.svc && !/^cron/.test(String(job.svc))) errors.push(`${where}: svc must be a route starting with "cron" (the scheduler only calls those)`);
        Object.keys(job).filter(key => !JOB_KEYS.includes(key)).forEach(key => warnings.push(`${where}: ${key} is not pushed (${JOB_KEYS.join(', ')})`));
    },
    topics: (topic, where, errors, warnings, name, isBase) => {
        if (isBase && !ACLS.includes(topic.acl)) errors.push(`${where}: acl must be ${ACLS.join(' or ')}`);
        if (isBase && !Object.values(MODES).includes(topic.mode)) errors.push(`${where}: mode must be ${Object.values(MODES).join(', ')}`);
        if (topic.subscribers !== undefined && !Array.isArray(topic.subscribers)) errors.push(`${where}: subscribers must be a list of user ids`);
        if (isBase && topic.subscribers) warnings.push(`${where}: subscribers are user ids of one environment - put them in events/topics.<target>.json`);
        if (topic.data !== undefined) errors.push(`${where}: data is sent as an event on every push - publish from a hook instead`);
    },
    kafkaConnectors: (connector, where, errors) => {
        KAFKA_SECRETS.filter(key => connector[key]).forEach(key => errors.push(`${where}: ${key} is a secret - put it in the secrets file as ${connectorSecretKey('<connector>', key)}`));
    },
    kafkaSubscriptions: (sub, where, errors, warnings, name) => {
        if (!/^[^/]+\/[^/]+$/.test(name)) errors.push(`${where}: name it "<connector>/<topic>"`);
        Object.entries((isObject(sub.dispatch) && sub.dispatch.headers) || {}).filter(([, value]) => value)
            .forEach(([header]) => errors.push(`${where}: header ${header}'s value is a secret - leave it "" and set ${headerSecretKey(name, header)} in the secrets file`));
    },
    kafkaConfig: (config, where, errors) => {
        Object.keys(config).filter(key => !['maxConsumers', 'maxProducers'].includes(key)).forEach(key => errors.push(`${where}: ${key} is not a Kafka limit (maxConsumers, maxProducers)`));
    },
    email: (config, where, errors) => {
        ALL_EMAIL_SECRETS.filter(key => config[key]).forEach(key => errors.push(`${where}: ${key} is a secret - put it in the secrets file as ${emailSecretKey(key)}`));
    },
    emailRouting: (config, where, errors) => {
        Object.keys(config).filter(key => !ROUTING_KEYS.includes(key)).forEach(key => errors.push(`${where}: ${key} is not a routing setting (${ROUTING_KEYS.join(', ')}); its API key is the EMAIL_ROUTING_API_KEY variable`));
    }
};

// [job, svc] for jobs whose cron route (a routes.json key, e.g. "cron/picks/daily") isn't among routeKeys
const missingJobRoutes = (jobs, routeKeys) => Object.entries(jobs || {})
    .filter(([, job]) => job.svc && !routeKeys.includes(job.svc)).map(([name, job]) => [name, job.svc]);

const jobRequests = (wanted, server, changes, prune) => {
    const out = [];
    const create = (name, job) => {
        out.push({ method: 'PUT', path: '/v2/schedulers', body: { name, custom: true, period: job.period, svc: job.svc }, label: `job ${name}` });
        const settings = pick(job, ['maxTimeout', 'description']);
        if (Object.keys(settings).length) out.push({ method: 'PUT', path: '/v2/schedulers/settings', body: Object.assign({ name }, settings), label: `job ${name} settings` });
        if (job.enabled === false) out.push({ method: 'PUT', path: '/v2/schedulers/enabled', body: { name, enabled: false }, label: `job ${name} paused` });
    };
    changes.added.forEach(name => create(name, wanted[name]));
    changes.changed.forEach(name => {
        const job = wanted[name];
        const now = server[name];
        // svc can't be changed in place
        if (job.svc && job.svc !== now.svc) {
            out.push({ method: 'DELETE', path: '/v2/schedulers', body: { name, custom: true }, label: `job ${name} (re-created for its new svc)` });
            return create(name, Object.assign({}, now, job));
        }
        const settings = Object.fromEntries(['period', 'maxTimeout', 'description'].filter(key => job[key] !== undefined && String(job[key]) !== String(now[key])).map(key => [key, job[key]]));
        if (Object.keys(settings).length) out.push({ method: 'PUT', path: '/v2/schedulers/settings', body: Object.assign({ name }, settings), label: `job ${name}` });
        const enabled = job.enabled !== false;
        if (enabled !== (now.enabled !== false)) out.push({ method: 'PUT', path: '/v2/schedulers/enabled', body: { name, enabled }, label: `job ${name} ${enabled ? 'resumed' : 'paused'}` });
    });
    if (prune) changes.serverOnly.forEach(name => out.push({ method: 'DELETE', path: '/v2/schedulers', body: { name, custom: true }, label: `job ${name} removed` }));
    return out;
};

const topicRequests = (wanted, server, changes, prune) => {
    const out = changes.added.concat(changes.changed).map(name => {
        const topic = wanted[name];
        const body = { name, acl: topic.acl, mode: topic.mode };
        const members = missingMembers(topic, server[name] || {});
        if (members.length) body.subscribers = members;
        return { method: 'PUT', path: '/v2/events/declared-topics', body, label: `topic ${name}` };
    });
    if (prune && changes.serverOnly.length) out.push({ method: 'DELETE', path: '/v2/events/declared-topics', body: { topics: changes.serverOnly }, label: `topics removed: ${changes.serverOnly.join(', ')}` });
    return out;
};

/**
 * The requests a push sends, in order: jobs (their svc route must already be published), topics, Kafka connectors,
 * subscriptions (need the connector), limits, email. ids: { connectors: {name: id}, subscriptions: {key: id} } on the target.
 * Secrets come from `secrets`; a value that has to be sent and isn't there is listed in `missing` and nothing is sent.
 */
const plan = (wanted, server, changes, { prune = false, secrets = {}, ids = { connectors: {}, subscriptions: {} } } = {}) => {
    const requests = [];
    const missing = [];
    const secret = (key, required) => {
        if (secrets[key]) return secrets[key];
        if (required) missing.push(key);
        return undefined;
    };
    const c = name => changes[name] && !changes[name].unavailable ? changes[name] : null;

    if (c('jobs')) requests.push(...jobRequests(wanted.jobs, server.jobs, c('jobs'), prune));
    if (c('topics')) requests.push(...topicRequests(wanted.topics, server.topics, c('topics'), prune));

    if (c('kafkaConnectors')) {
        const changed = c('kafkaConnectors');
        changed.added.concat(changed.changed).forEach(name => {
            const connector = wanted.kafkaConnectors[name];
            const isNew = changed.added.includes(name);
            const body = Object.assign({ name }, omit(connector, KAFKA_SECRETS));
            if (!isNew) body.id = ids.connectors[name];
            // omitted keys keep the stored value (Connectors.save merges); an empty one would erase it
            KAFKA_SECRETS.forEach(field => {
                const required = isNew && field === 'saslPassword' && /^sasl/.test(String(connector.security || ''));
                const value = secret(connectorSecretKey(name, field), required);
                if (value) body[field] = value;
            });
            requests.push({ method: 'POST', path: '/v2/kafka/connectors', body, label: `Kafka connector ${name}` });
        });
        if (prune) changed.serverOnly.forEach(name => requests.push({ method: 'DELETE', path: `/v2/kafka/connectors/${encodeURIComponent(ids.connectors[name])}`, label: `Kafka connector ${name} removed (and its subscriptions)` }));
    }

    if (c('kafkaSubscriptions')) {
        const changed = c('kafkaSubscriptions');
        changed.changed.concat(prune ? changed.serverOnly : []).forEach(key => {
            if (ids.subscriptions[key]) requests.push({ method: 'DELETE', path: `/v2/kafka/subscriptions/${encodeURIComponent(ids.subscriptions[key])}`, label: `Kafka subscription ${key} ${changed.changed.includes(key) ? '(re-created)' : 'removed'}` });
        });
        changed.added.concat(changed.changed).forEach(key => {
            const sub = Object.assign({}, wanted.kafkaSubscriptions[key]);
            const [connector, ...topic] = key.split('/');
            const body = Object.assign(omit(sub, ['workflow']), { topic: topic.join('/') });
            if (sub.workflow) body.workflowId = sub.workflow;
            if (isObject(sub.dispatch) && isObject(sub.dispatch.headers)) {
                body.dispatch = Object.assign({}, sub.dispatch, {
                    headers: Object.fromEntries(Object.keys(sub.dispatch.headers).map(header => [header, secret(headerSecretKey(key, header), true)]))
                });
            }
            // connectorId is filled in when sent: a connector created by this push has no id yet
            requests.push({ method: 'POST', path: '/v2/kafka/subscriptions', body, label: `Kafka subscription ${key}`, needsConnector: connector });
        });
    }

    if (c('kafkaConfig') && c('kafkaConfig').changed) requests.push({ method: 'PUT', path: '/v2/kafka/config', body: wanted.kafkaConfig, label: 'Kafka limits' });

    if (c('email') && c('email').changed) {
        const email = Object.assign({}, wanted.email);
        const type = String(email.type || 'smtp').toLowerCase();
        const stored = server.emailHas || {};
        (EMAIL_SECRETS[type] || []).forEach(field => {
            const value = secret(emailSecretKey(field), !stored[field]);
            if (value) email[field] = value;
        });
        requests.push({ method: 'PUT', path: '/v2/email/config', body: email, label: 'email provider' });
    }
    if (c('emailRouting') && c('emailRouting').changed) requests.push({ method: 'PUT', path: '/v2/email-routing/config', body: wanted.emailRouting, label: 'email routing' });

    return { requests, missing: [...new Set(missing)] };
};

const crypto = require('crypto');
const canonical = value => Array.isArray(value) ? value.map(canonical)
    : (isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value);
const hashOf = value => crypto.createHash('sha1').update(JSON.stringify(canonical(value === undefined ? null : value))).digest('hex');

// per item for maps, whole for singles - kept after a pull or push to spot server-side changes since
const fingerprint = server => Object.fromEntries(PARTS.filter(part => server[part.key] !== undefined).map(part => [part.key,
    part.kind === 'single' ? hashOf(server[part.key]) : Object.fromEntries(Object.entries(server[part.key]).map(([name, v]) => [name, hashOf(v)]))]));

// items this push would change that the server changed since the snapshot
const conflicts = (changes, snapshot, server) => {
    if (!snapshot) return [];
    const now = fingerprint(server);
    const out = [];
    PARTS.forEach(part => {
        const c = changes[part.key];
        if (!c || c.unavailable || snapshot[part.key] === undefined) return;
        if (part.kind === 'single') {
            if (c.changed && snapshot[part.key] !== now[part.key]) out.push(part.file);
            return;
        }
        c.changed.forEach(name => { if ((snapshot[part.key] || {})[name] !== (now[part.key] || {})[name]) out.push(`${part.file} ${name}`); });
    });
    return out;
};

// worth writing on a first pull: a single part with nothing configured stays out of backend/
const hasContent = (key, value) => {
    if (value === undefined) return false;
    if (key === 'email' || key === 'emailRouting') return value.enable === true || !!value.domain || !!value.host;
    if (key === 'kafkaConfig') return false;
    return Object.keys(value).length > 0;
};

module.exports = {
    fingerprint, conflicts, hasContent, missingJobRoutes,
    PARTS, FOLDERS, KAFKA_SECRETS, EMAIL_SECRETS, read, forTarget, fromServer, write, diff, hasChanges, summary, check, plan,
    secretsFile, readSecrets, connectorSecretKey, headerSecretKey, emailSecretKey, subscriptionKey, jobsFromApi, topicsFromApi, subscriptionsFromApi, emailFromApi
};
