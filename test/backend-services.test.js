const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const services = require('../core/backend-services');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-services-'));

const rawServer = () => ({
    jobs: { jobs: [
        { name: 'cron.digest', custom: true, period: '0 8 * * *', svc: 'cron/digest', enabled: true, executions: 12, nextRun: 99, filePath: '/x.sh', id: 'j1', status: 'scheduled', description: '' },
        { name: 'db.backup', custom: false, period: '0 0 * * *', svc: '' }
    ] },
    topics: [{ id: 't1', name: 'news', privacy: 1, access: 1, creatorId: 'app:shop', subscribers: ['u2', 'u1'] }],
    kafkaConnectors: [{ id: 'kc_1', org: 'o', app: 'shop', name: 'orders', bootstrapServers: 'b:9092', security: 'sasl_ssl', saslMechanism: 'plain', saslUsername: 'svc', topics: ['orders'] }],
    kafkaSubscriptions: [{ id: 'sub_1', org: 'o', app: 'shop', groupId: 'nocode_sub_1', connectorId: 'kc_1', topic: 'orders', workflowId: 'order-flow', fieldMap: { id: 'order.id' },
        dispatch: { type: 'webhook', url: 'https://x.test/hook', headers: { Authorization: 'Bearer live-token' } } }],
    kafkaConfig: { maxConsumers: 5, maxProducers: 2 },
    email: { enable: true, type: 'smtp', host: 'smtp.live.test', username: 'mailer', hasPassword: true, orgManaged: { managed: false }, secure: 'tls', securePort: 587 },
    emailRouting: { enable: true, type: 'cloudflare', domain: 'shop.test', zoneId: 'z1', credentials: { set: true } }
});

test('server state maps to repo shapes: app jobs only, no runtime state, secrets or header values', () => {
    const server = services.fromServer(rawServer());
    assert.deepStrictEqual(server.jobs, { 'cron.digest': { period: '0 8 * * *', svc: 'cron/digest', enabled: true } });
    assert.deepStrictEqual(server.topics, { news: { acl: 'public', mode: 'read', subscribers: ['u1', 'u2'] } });
    assert.deepStrictEqual(server.kafkaConnectors.orders, { bootstrapServers: 'b:9092', security: 'sasl_ssl', saslMechanism: 'plain', saslUsername: 'svc', topics: ['orders'] });
    assert.deepStrictEqual(server.kafkaSubscriptions['orders/orders'], { workflow: 'order-flow', fieldMap: { id: 'order.id' }, dispatch: { type: 'webhook', url: 'https://x.test/hook', headers: { Authorization: '' } } });
    assert.deepStrictEqual(server.email, { enable: true, type: 'smtp', host: 'smtp.live.test', username: 'mailer', secure: 'tls', securePort: 587 });
    assert.deepStrictEqual(server.emailHas, { password: true });
    assert.deepStrictEqual(server.emailRouting, { enable: true, type: 'cloudflare', domain: 'shop.test', zoneId: 'z1' });
});

test('write puts per-target values in <file>.<target>.json and read + forTarget gives them back', () => {
    const dir = tmp();
    const server = services.fromServer(rawServer());
    services.write(dir, server, 'live');
    fs.mkdirSync(path.join(dir, 'api'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'api/routes.json'), JSON.stringify({ 'cron/digest': { controller: 'digest' } }));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'events/topics.json'))), { news: { acl: 'public', mode: 'read' } });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'events/topics.live.json'))), { news: { subscribers: ['u1', 'u2'] } });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'kafka/connectors.live.json'))), { orders: { bootstrapServers: 'b:9092', saslUsername: 'svc' } });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'email/routing.live.json'))), { domain: 'shop.test', zoneId: 'z1' });

    const local = services.read(dir);
    const live = services.forTarget(local, 'live');
    assert.deepStrictEqual(live.topics, server.topics);
    assert.deepStrictEqual(live.kafkaConnectors, server.kafkaConnectors);
    assert.strictEqual(services.forTarget(local, 'staging').email.host, undefined, 'another target gets only the shared values');
    assert.deepStrictEqual(services.check(dir).errors, []);
    const changes = services.diff(live, server);
    assert.strictEqual(services.hasChanges(changes, { prune: true }), false, 'a fresh pull matches the server');
});

test('diff: added, changed and server-only per item; header values never count, header names do', () => {
    const server = services.fromServer(rawServer());
    const wanted = {
        jobs: { 'cron.digest': { period: '*/5 * * * *', svc: 'cron/digest' }, 'cron.cleanup': { period: '0 1 * * *', svc: 'cron/cleanup' } },
        topics: { news: { acl: 'public', mode: 'read', subscribers: ['u1', 'u3'] } },
        kafkaSubscriptions: { 'orders/orders': { workflow: 'order-flow', fieldMap: { id: 'order.id' }, dispatch: { type: 'webhook', url: 'https://x.test/hook', headers: { Authorization: '' } } } },
        email: { enable: true, type: 'smtp', host: 'smtp.live.test' }
    };
    let changes = services.diff(wanted, server);
    assert.deepStrictEqual(changes.jobs, { added: ['cron.cleanup'], changed: ['cron.digest'], serverOnly: [] });
    assert.deepStrictEqual(changes.topics.changed, ['news'], 'a declared member missing on the server is a change');
    assert.deepStrictEqual(changes.kafkaSubscriptions.changed, []);
    assert.strictEqual(changes.email.changed, false, 'local lists a subset of what the server holds');

    wanted.kafkaSubscriptions['orders/orders'].dispatch.headers = { 'X-Key': '' };
    changes = services.diff(wanted, server);
    assert.deepStrictEqual(changes.kafkaSubscriptions.changed, ['orders/orders']);
    assert.deepStrictEqual(services.diff({ jobs: {} }, {}).jobs, { unavailable: true });
});

test('check refuses secrets, topic data and non-cron jobs, and unknown connectors', () => {
    const dir = tmp();
    const write = (rel, value) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), JSON.stringify(value)); };
    write('scheduler/jobs.json', { 'bad name': { period: '* *', svc: 'digest' } });
    write('events/topics.json', { news: { acl: 'open', mode: 'read', data: { title: 'x' } } });
    write('kafka/connectors.json', { orders: { security: 'sasl_ssl', saslPassword: 'oops' } });
    write('kafka/subscriptions.json', { 'payments/paid': { dispatch: { headers: { Authorization: 'Bearer x' } } } });
    write('email/config.live.json', { password: 'oops' });
    const { errors } = services.check(dir);
    const has = text => assert.ok(errors.some(e => e.includes(text)), `expected an error with "${text}" in:\n${errors.join('\n')}`);
    has('a job name may only use');
    has('five cron fields');
    has('svc must be a route starting with "cron"');
    has('acl must be public or private');
    has('data is sent as an event');
    has('saslPassword is a secret');
    has('KAFKA_SUB_PAYMENTS_PAID_HEADER_AUTHORIZATION');
    has('uses connector payments');
    has('email/config.live.json: password is a secret');
});

test('plan: jobs, topics, connectors, subscriptions, limits, email - in that order, secrets from the secrets file only', () => {
    const server = Object.assign(services.fromServer(rawServer()), { emailHas: {} });
    const wanted = {
        jobs: { 'cron.digest': { period: '0 8 * * *', svc: 'cron/digest-v2' }, 'cron.cleanup': { period: '0 1 * * *', svc: 'cron/cleanup', maxTimeout: 60, enabled: false } },
        topics: { alerts: { acl: 'private', mode: 'read', subscribers: ['u9'] } },
        kafkaConnectors: { orders: { bootstrapServers: 'b2:9092', security: 'sasl_ssl' }, audit: { bootstrapServers: 'a:9092', security: 'sasl_plaintext' } },
        kafkaSubscriptions: { 'orders/orders': { workflow: 'order-flow-2', dispatch: { type: 'webhook', url: 'https://x.test/hook', headers: { Authorization: '' } } }, 'audit/events': { workflow: 'audit' } },
        kafkaConfig: { maxConsumers: 9 },
        email: { enable: true, type: 'smtp', host: 'smtp.staging.test' }
    };
    const changes = services.diff(wanted, server);
    const ids = { connectors: { orders: 'kc_1' }, subscriptions: { 'orders/orders': 'sub_1' } };

    const short = services.plan(wanted, server, changes, { ids, secrets: {} });
    assert.deepStrictEqual(short.missing.sort(), ['EMAIL_PASSWORD', 'KAFKA_AUDIT_SASLPASSWORD', 'KAFKA_SUB_ORDERS_ORDERS_HEADER_AUTHORIZATION']);

    const secrets = { KAFKA_AUDIT_SASLPASSWORD: 'pw', KAFKA_SUB_ORDERS_ORDERS_HEADER_AUTHORIZATION: 'Bearer staging', EMAIL_PASSWORD: 'mail-pw' };
    const { requests, missing } = services.plan(wanted, server, changes, { ids, secrets, prune: true });
    assert.deepStrictEqual(missing, []);
    assert.deepStrictEqual(requests.map(r => `${r.method} ${r.path}`), [
        'PUT /v2/schedulers', 'PUT /v2/schedulers/settings', 'PUT /v2/schedulers/enabled',
        'DELETE /v2/schedulers', 'PUT /v2/schedulers',
        'PUT /v2/events/declared-topics', 'DELETE /v2/events/declared-topics',
        'POST /v2/kafka/connectors', 'POST /v2/kafka/connectors',
        'DELETE /v2/kafka/subscriptions/sub_1', 'POST /v2/kafka/subscriptions', 'POST /v2/kafka/subscriptions',
        'PUT /v2/kafka/config', 'PUT /v2/email/config'
    ]);
    const body = label => requests.find(r => r.label === label).body;
    assert.deepStrictEqual(body('job cron.digest (re-created for its new svc)'), { name: 'cron.digest', custom: true });
    assert.strictEqual(body('Kafka connector orders').id, 'kc_1');
    assert.strictEqual('saslPassword' in body('Kafka connector orders'), false, 'an omitted secret keeps the stored one');
    assert.strictEqual(body('Kafka connector audit').saslPassword, 'pw');
    const sub = requests.find(r => r.label === 'Kafka subscription orders/orders' && r.method === 'POST');
    assert.strictEqual(sub.needsConnector, 'orders');
    assert.deepStrictEqual(sub.body, { topic: 'orders', workflowId: 'order-flow-2', dispatch: { type: 'webhook', url: 'https://x.test/hook', headers: { Authorization: 'Bearer staging' } } });
    assert.deepStrictEqual(body('topic alerts'), { name: 'alerts', acl: 'private', mode: 'read', subscribers: ['u9'] });
    assert.strictEqual(body('email provider').password, 'mail-pw');

    const kept = services.plan(wanted, Object.assign({}, server, { emailHas: { password: true } }), changes, { ids, secrets: {} });
    assert.ok(!kept.missing.includes('EMAIL_PASSWORD'), 'a password the server already holds is kept, not required');
});

test('sendPlan fills a new connector\'s id into its subscriptions', async () => {
    const calls = [];
    const httpPath = require.resolve('../core/http');
    require.cache[httpPath] = { id: httpPath, filename: httpPath, loaded: true, exports: async (method, url, body) => {
        calls.push([method, url, body]);
        return method === 'POST' && url === '/v2/kafka/connectors' ? { result: { id: 'kc_new' } } : { result: {} };
    } };
    delete require.cache[require.resolve('../core/backend-services-api')];
    const api = require('../core/backend-services-api');
    await api.sendPlan({}, [
        { method: 'POST', path: '/v2/kafka/connectors', body: { name: 'audit' }, label: 'a' },
        { method: 'POST', path: '/v2/kafka/subscriptions', body: { topic: 'events' }, needsConnector: 'audit', label: 'b' }
    ], { connectors: {} });
    assert.deepStrictEqual(calls[1], ['POST', '/v2/kafka/subscriptions', { topic: 'events', connectorId: 'kc_new' }]);
    delete require.cache[httpPath];
});

test('push is held back for items the server changed since the last pull', () => {
    const before = services.fromServer(rawServer());
    const snapshot = services.fingerprint(before);
    const now = JSON.parse(JSON.stringify(before));
    now.jobs['cron.digest'].period = '0 9 * * *';
    const changes = services.diff({ jobs: { 'cron.digest': { period: '0 7 * * *', svc: 'cron/digest' } } }, now);
    assert.deepStrictEqual(services.conflicts(changes, snapshot, now), ['scheduler/jobs cron.digest']);
    assert.deepStrictEqual(services.conflicts(changes, snapshot, before), []);
});

test('a job needs its cron route in api/routes.json', () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'scheduler'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'api'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scheduler/jobs.json'), JSON.stringify({ digest: { period: '0 8 * * *', svc: 'cron/digest' }, picks: { period: '0 * * * *', svc: 'cron/picks/daily' } }));
    fs.writeFileSync(path.join(dir, 'api/routes.json'), JSON.stringify({ 'cron/picks/daily': { controller: 'picks' } }));
    const { errors } = services.check(dir);
    assert.deepStrictEqual(errors, ['scheduler/jobs.json: digest calls cron/digest, which isn\'t in api/routes.json - add it as "cron/digest": { controller, ... }']);
    assert.deepStrictEqual(services.missingJobRoutes({ picks: { svc: 'cron/picks/daily' } }, ['cron/picks/daily']), []);
});
