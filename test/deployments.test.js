const test = require('node:test');
const assert = require('node:assert');

// stub the core: the app record comes from /database/fetch, every other call is recorded
let deployments = [];
const calls = [];
const replies = {};
require.cache[require.resolve('../core/http')] = {
    exports: async (method, route, body, appInfo) => {
        calls.push({ method, route, body: (body === undefined || body === null) ? body : JSON.parse(JSON.stringify(body)), host: appInfo && appInfo.env });
        if (route === '/database/fetch') return [{ _id: 'app-1', db_name: 'shop', metadata: { deployments: JSON.parse(JSON.stringify(deployments)) } }];
        const reply = replies[`${method} ${route}`];
        return { status: 'success', result: typeof reply === 'function' ? reply(body, appInfo) : (reply ?? true) };
    }
};
const { args } = require('../core/env');
const Deployments = require('../core/actions/deployments');
const app = { organisation: 'ONE-FE', appName: 'shop' };

const live = (envName, type, extra = {}) => ({ envName, createdDate: 100, instance: { id: 7, type, provider: 'do', region: 'lon1', ipAddress: '1.1.1.1', domains: [{ name: 'abc.frontendonly.com' }], ...extra } });
const pushes = () => calls.filter(c => c.route === '/database/push').map(c => c.body.data.update[0]);
const reset = (list, flags = {}) => {
    deployments = list;
    calls.length = 0;
    Object.keys(replies).forEach(k => delete replies[k]);
    Object.keys(args).filter(k => k !== '_').forEach(k => delete args[k]);
    Object.assign(args, { yes: true }, flags);
};

test('metadata writes go through $exp on the app record, addressed by envName + createdDate', async () => {
    reset([live('prod', 'FULL')], { deployment: 'prod' });
    replies['GET /v2/deployments/do/info'] = { ipAddress: '2.2.2.2', domains: [{ name: 'abc.frontendonly.com' }, { name: 'new.example.com' }] };
    await Deployments.sync(app);
    const [write] = pushes();
    assert.strictEqual(write._ref, 'app-1');
    const [exp] = write._data.$exp;
    assert.strictEqual(exp.op, 'upd');
    assert.strictEqual(exp.repl, true);
    assert.deepStrictEqual(exp.conditions, [{ envName: { value: 'prod', type: 'eq' }, createdDate: 100 }]);
    assert.strictEqual(exp.value.instance.ipAddress, '2.2.2.2');
    const repointed = calls.filter(c => c.route === '/v2/dns/domain/target').map(c => c.body.domain);
    assert.deepStrictEqual(repointed, ['abc.frontendonly.com', 'new.example.com']);
});

test('a live deployment is never redeployed without --replace, and a data store also needs --wipe', async () => {
    reset([live('prod', 'FULL')], { deployment: 'prod' });
    await assert.rejects(Deployments.deploy(app), /--replace/);
    reset([live('cache', 'REDIS')], { deployment: 'cache', replace: true });
    await assert.rejects(Deployments.deploy(app), /--wipe/);
    assert.ok(!calls.some(c => c.method === 'DELETE' || c.route === '/database/push'), 'nothing was removed or written');
});

test('--replace removes the server, then creates it again under the same env name', async () => {
    reset([live('prod', 'FULL')], { deployment: 'prod', replace: true, param: ['JWT_SECRET=x'] });
    replies['POST /v2/deployments/do'] = { instanceId: 9 };
    replies['GET /v2/deployments/do/info'] = { id: 9, ipAddress: '3.3.3.3' };
    await Deployments.deploy(app);
    const del = calls.find(c => c.method === 'DELETE');
    assert.strictEqual(del.body.envName, 'prod');
    assert.strictEqual(del.body.full, false);
    const create = calls.find(c => c.route === '/v2/deployments/do' && c.method === 'POST');
    assert.strictEqual(create.body.envName, 'prod', 'no temporary swap env');
    assert.strictEqual(create.body.config.JWT_SECRET, 'x');
    const last = pushes().pop()._data.$exp[0].value.instance;
    assert.strictEqual(last.id, 9);
    assert.strictEqual(last.ipAddress, '3.3.3.3');
});

test('remove keeps the entry unless --full', async () => {
    reset([live('prod', 'FULL')], { deployment: 'prod' });
    await Deployments.remove(app);
    assert.strictEqual(pushes()[0]._data.$exp[0].op, 'upd');
    assert.strictEqual(pushes()[0]._data.$exp[0].value.instance.id, null);

    reset([live('prod', 'FULL')], { deployment: 'prod', full: true });
    await Deployments.remove(app);
    assert.strictEqual(calls.find(c => c.method === 'DELETE').body.full, true);
    assert.strictEqual(pushes()[0]._data.$exp[0].op, 'del');
});

test('an env with several deployments needs --type', async () => {
    reset([live('prod', 'FULL'), live('prod', 'REDIS', { id: 8 })], { deployment: 'prod' });
    await assert.rejects(Deployments.remove(app), /--type/);
    args.type = 'REDIS';
    await Deployments.remove(app);
    assert.strictEqual(calls.find(c => c.method === 'DELETE').body.instance.id, 8);
});

test('resize only goes bigger and records the new size', async () => {
    reset([live('prod', 'FULL', { slug: 's-1', cpu: 1, memory: 1024, disk: 25 })], { deployment: 'prod', size: 's-1' });
    replies['GET /v2/deployments/do/sizes'] = { basic: [{ slug: 's-1', vcpus: 1, memory: 1024, disk: 25 }, { slug: 's-2', vcpus: 2, memory: 2048, disk: 50 }] };
    await assert.rejects(Deployments.resize(app), /not bigger/);
    args.size = 's-2';
    await Deployments.resize(app);
    const action = calls.find(c => c.route === '/v2/deployments/do/action');
    assert.deepStrictEqual(action.body.payload, { type: 'resize', disk: true, size: 's-2' });
    assert.strictEqual(pushes()[0]._data.$exp[0].value.instance.cpu, 2);
});

test('standby adds a replica entry pointing at the primary', async () => {
    reset([live('db', 'DB', { dataCenter: 'lon1-a' })], { deployment: 'db' });
    await Deployments.standby(app);
    const exp = pushes()[0]._data.$exp[0];
    assert.strictEqual(exp.op, 'ins');
    assert.strictEqual(exp.value.envName, 'db-replica');
    assert.strictEqual(exp.value.instance.type, 'DB_REPLICA');
    assert.strictEqual(exp.value.instance.id, undefined);
    assert.deepStrictEqual(exp.value.config, { replicationAllowedIp: '1.1.1.1' });
});

test('dedupe refuses when a duplicate shares the kept entry\'s createdDate', async () => {
    reset([live('prod', 'FULL'), { envName: 'prod', createdDate: 100, instance: { type: 'FULL' } }]);
    await assert.rejects(Deployments.dedupe(app), /createdDate/);
    reset([live('prod', 'FULL'), { envName: 'prod', createdDate: 50, instance: { type: 'FULL' } }]);
    await Deployments.dedupe(app);
    const exp = pushes()[0]._data.$exp;
    assert.strictEqual(exp.length, 1);
    assert.deepStrictEqual(exp[0].conditions, [{ envName: { value: 'prod', type: 'eq' }, createdDate: 50 }]);
});

test('power only accepts the provider actions', async () => {
    reset([live('prod', 'FULL')]);
    await assert.rejects(Deployments.power(app, 'explode'), /reboot/);
    await Deployments.power(app, 'reboot');
    assert.deepStrictEqual(calls.find(c => c.route === '/v2/deployments/do/action').body.payload, { type: 'reboot' });
});

// application/info as the deployment (asked at its own host) and as the platform answer it
const infoReply = (server) => (body, appInfo) => appInfo && appInfo.env ? server : {
    versions: { core: '5.14.27' },
    build: { version: '5.14.27', commit: 'live-commit', deployedAt: 1700000000 },
    requires: { FULL: { php: '>=8.4', extensions: ['apcu', 'intl'] } }
};
const diffOf = async server => {
    reset([live('prod', 'FULL')], { deployment: 'prod', json: true });
    replies['GET /application/info'] = infoReply(server);
    const out = [];
    const original = console.log;
    console.log = line => out.push(line);
    try { await Deployments.diff(app); } finally { console.log = original; }
    return JSON.parse(out.join('\n'));
};
const runtime = { php: '8.4.3', extensions: ['apcu', 'intl', 'zip'], os: 'Ubuntu 24.04', storageBytes: 2048 };

test('diff asks the deployment at its own host and the platform without one', async () => {
    await diffOf({ deployment: { build: { version: '5.14.27', commit: 'live-commit' }, runtime } });
    const hosts = calls.filter(c => c.route === '/application/info').map(c => c.host || 'platform').sort();
    assert.deepStrictEqual(hosts, ['abc.frontendonly.com', 'platform']);
});

test('diff states: current, behind on another commit, incompatible runtime, legacy server', async () => {
    assert.strictEqual((await diffOf({ deployment: { build: { version: '5.14.27', commit: 'live-commit' }, runtime } })).state, 'current');
    assert.strictEqual((await diffOf({ deployment: { build: { version: '5.14.27', commit: 'older' }, runtime } })).state, 'behind', 'same version, other commit');

    const incompatible = await diffOf({ deployment: { build: { version: '5.0.0', commit: 'older' }, runtime: { php: '8.1.2', extensions: ['intl'] } } });
    assert.strictEqual(incompatible.state, 'incompatible');
    assert.strictEqual(incompatible.unmet.length, 2);

    const legacy = await diffOf({ versions: { core: '4.0.2' }, storageBreakdown: { files: 1024, logs: { totalSize: 512, tables: [] } } });
    assert.strictEqual(legacy.state, 'legacy');
    assert.strictEqual(legacy.server.version, '4.0.2');
    assert.strictEqual(legacy.server.dataBytes, 1536);
    assert.strictEqual(legacy.server.dataScope, 'app files only');
});

test('diff reports the whole storage folder when the server gives it', async () => {
    const result = await diffOf({ deployment: { build: { version: '5.14.27', commit: 'live-commit' }, runtime } });
    assert.strictEqual(result.server.dataBytes, 2048);
    assert.strictEqual(result.server.dataScope, 'storage folder');
});

test('diff --host asks a server the app record does not list', async () => {
    reset([], { host: 'orphan.frontendonly.com', json: true });
    replies['GET /application/info'] = infoReply({ versions: { core: '4.0.2' } });
    const original = console.log;
    const out = [];
    console.log = line => out.push(line);
    try { await Deployments.diff(app); } finally { console.log = original; }
    assert.strictEqual(JSON.parse(out.join('\n')).state, 'legacy');
    assert.ok(calls.some(c => c.route === '/application/info' && c.host === 'orphan.frontendonly.com'));
    assert.ok(!calls.some(c => c.route === '/database/fetch'), 'the record is not needed');
});

test('switchover follows the core\'s steps and records the new server when done', async () => {
    reset([live('prod', 'FULL', { provider: 'aws' })], { deployment: 'prod' });
    const api = require('../core/deployments-api');
    const sleep = api.sleep;
    api.sleep = async () => {};
    const phases = ['installing', 'switching', 'draining', 'done'];
    replies['POST /v2/deployments/aws/switchover/start'] = { phase: 'provisioning', newServer: { id: 9 } };
    replies['POST /v2/deployments/aws/switchover/status'] = () => {
        const phase = phases.shift();
        return phase === 'done' ? { phase, result: { id: 9, ipAddress: '3.3.3.3' } } : { phase, newServer: { id: 9, ipAddress: '3.3.3.3' } };
    };
    try {
        await Deployments.switchover(app);
    } finally {
        api.sleep = sleep;
    }
    const start = calls.find(c => c.route === '/v2/deployments/aws/switchover/start');
    assert.deepStrictEqual([start.body.envName, start.body.id, start.body.canary], ['prod', 7, false]);
    assert.strictEqual(calls.filter(c => c.route === '/v2/deployments/aws/switchover/status').length, 4);
    const [write] = pushes();
    assert.strictEqual(write._data.$exp[0].value.instance.ipAddress, '3.3.3.3');
    assert.strictEqual(write._data.$exp[0].value.instance.id, 9);
});

test('switchover is refused for a data store, a server with its own database, and an unsupported provider', async () => {
    reset([live('cache', 'REDIS')], { deployment: 'cache' });
    await assert.rejects(Deployments.switchover(app), /replaced/);
    reset([live('prod', 'FULL', { addons: ['database'] })], { deployment: 'prod' });
    await assert.rejects(Deployments.switchover(app), /own database/);
    reset([live('prod', 'FULL', { provider: 'linode' })], { deployment: 'prod' });
    await assert.rejects(Deployments.switchover(app), /isn't available on linode/);
    assert.ok(!calls.some(c => /switchover/.test(c.route)), 'nothing was started');
});

test('switchover --no-wait starts and returns; a canary stops at ready', async () => {
    reset([live('prod', 'FULL')], { deployment: 'prod', wait: false });
    replies['POST /v2/deployments/do/switchover/start'] = { phase: 'provisioning' };
    await Deployments.switchover(app);
    assert.strictEqual(calls.filter(c => /switchover\/status/.test(c.route)).length, 0);

    reset([live('prod', 'FULL')], { deployment: 'prod', canary: true });
    const api = require('../core/deployments-api');
    const sleep = api.sleep;
    api.sleep = async () => {};
    replies['POST /v2/deployments/do/switchover/start'] = { phase: 'provisioning' };
    replies['POST /v2/deployments/do/switchover/status'] = { phase: 'ready', newServer: { ipAddress: '4.4.4.4' } };
    try {
        await Deployments.switchover(app);
    } finally {
        api.sleep = sleep;
    }
    assert.strictEqual(calls.find(c => /switchover\/start/.test(c.route)).body.canary, true);
    assert.strictEqual(pushes().length, 0, 'the entry is only written once traffic has moved');
});

test('addon add sends the copy choice and records the add-on; remove hands the database back', async () => {
    reset([live('prod', 'FULL')], { deployment: 'prod', copy: 'data' });
    replies['POST /v2/deployments/do/action'] = body => ({ status: 'done', addons: body.payload.enable ? ['database'] : [], copied: 2 });
    await Deployments.addon(app, 'add');
    const sent = calls.find(c => c.route === '/v2/deployments/do/action').body.payload;
    assert.deepStrictEqual(sent, { type: 'addon', name: 'database', enable: true, databaseCopy: 1 });
    assert.deepStrictEqual(pushes()[0]._data.$exp[0].value.instance.addons, ['database']);

    reset([live('prod', 'FULL', { addons: ['database'] })], { deployment: 'prod' });
    replies['POST /v2/deployments/do/action'] = { status: 'done', addons: [], backup: 'database-addon-prod.json.gz' };
    await Deployments.addon(app, 'remove');
    assert.strictEqual(calls.find(c => c.route === '/v2/deployments/do/action').body.payload.enable, false);
    assert.deepStrictEqual(pushes()[0]._data.$exp[0].value.instance.addons, []);
});

test('addon refuses another type and a wrong copy', async () => {
    reset([live('cache', 'REDIS')], { deployment: 'cache' });
    await assert.rejects(Deployments.addon(app, 'add'), /Only a FULL/);
    reset([live('prod', 'FULL')], { deployment: 'prod', copy: 'everything' });
    await assert.rejects(Deployments.addon(app, 'add'), /--copy/);
    assert.ok(!calls.some(c => c.route === '/v2/deployments/do/action'));
});
