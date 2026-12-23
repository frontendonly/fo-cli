const test = require('node:test');
const assert = require('node:assert');

const calls = [];
let appRecords = [];
const replies = {};
const stub = async (method, route, body) => {
        calls.push({ method, route, body });
        if (route === '/database/fetch') return appRecords;
        if (route === '/database/push') return { status: 'success', result: true };
        const reply = replies[`${method} ${route}`];
        return { status: 'success', result: typeof reply === 'function' ? reply(body) : (reply ?? {}) };
};
// app-scoped calls (move/drain go through the app's switch-over) and IdP-signed node calls share one recorder
require.cache[require.resolve('../core/http')] = { exports: stub };
require.cache[require.resolve('../core/idp')] = { exports: { request: stub, login: async () => {}, logout: () => {} } };
const { args } = require('../core/env');
const Node = require('../core/actions/node');

const ID = 'n0123456789ab';
const reset = (flags = {}) => {
    calls.length = 0;
    Object.keys(replies).forEach(k => delete replies[k]);
    Object.keys(args).filter(k => k !== '_').forEach(k => delete args[k]);
    Object.assign(args, { yes: true, json: true }, flags);
};
const quiet = async fn => {
    const log = console.log;
    console.log = () => {};
    try { return await fn(); } finally { console.log = log; }
};

test('a node name resolves to its id', async () => {
    reset();
    replies['GET /v2/nodes'] = { nodes: [{ id: ID, name: 'laptop' }, { id: 'n111111111111', name: 'other' }] };
    await quiet(() => Node.cordon('laptop'));
    assert.deepStrictEqual(calls.at(-1), { method: 'PATCH', route: `/v2/nodes/${ID}`, body: { cordoned: true } });
});

test('an unknown or ambiguous name is refused', async () => {
    reset();
    replies['GET /v2/nodes'] = { nodes: [{ id: ID, name: 'twin' }, { id: 'n111111111111', name: 'twin' }] };
    await assert.rejects(() => Node.cordon('twin'), /Several nodes/);
    await assert.rejects(() => Node.cordon('missing'), /No node missing/);
});

test('rm only forces when asked', async () => {
    reset();
    await quiet(() => Node.rm(ID));
    assert.strictEqual(calls.at(-1).route, `/v2/nodes/${ID}`);
    reset({ force: true });
    await quiet(() => Node.rm(ID));
    assert.strictEqual(calls.at(-1).route, `/v2/nodes/${ID}?force=1`);
});

test('container actions map to the core\'s names; anything else is refused before a call', async () => {
    reset();
    await quiet(() => Node.container(ID, 'fo-shop-1', 'restart'));
    assert.deepStrictEqual(calls.at(-1).body, { do: 'reboot', wait: undefined });
    await quiet(() => Node.container(ID, 'fo-shop-1', 'start'));
    assert.strictEqual(calls.at(-1).body.do, 'power_on');
    const before = calls.length;
    await assert.rejects(() => Node.container(ID, 'fo-shop-1', 'exec'), /Action must be/);
    await assert.rejects(() => Node.logs(ID, 'fo-shop-1', '/etc/shadow'), /Log must be/);
    assert.strictEqual(calls.length, before);
});

test('logs waits for the job', async () => {
    reset();
    replies[`POST /v2/nodes/${ID}/containers/fo-shop-1`] = { job: { status: 'done', result: { stdout: 'ok' } }, online: true };
    await quiet(() => Node.logs(ID, 'fo-shop-1', 'nginx'));
    assert.deepStrictEqual(calls.at(-1).body, { do: 'logs', log: 'nginx', wait: 45 });
});

test('agent releases are signed locally with the node release key and only the signature is sent', async () => {
    const crypto = require('crypto');
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-node-'));
    try {
        reset({ key: path.join(dir, 'release.key'), pub: path.join(dir, 'release.pub') });
        await quiet(() => Node.agent.keygen());
        assert.strictEqual(fs.statSync(args.key).mode & 0o777, 0o600);
        await assert.rejects(() => Node.agent.keygen(), /already exists/);

        const file = path.join(dir, 'agent.py');
        fs.writeFileSync(file, "#!/usr/bin/env python3\nVERSION = '10'\n");
        replies['POST /v2/nodes/agent/releases'] = body => ({ version: 10, sha256: 'x', body });
        await quiet(() => Node.agent.release(file));
        const sent = calls.at(-1).body;
        assert.deepStrictEqual(Object.keys(sent).sort(), ['signature', 'source']);
        assert.ok(crypto.verify(null, Buffer.from(sent.source), fs.readFileSync(args.pub, 'utf8'), Buffer.from(sent.signature, 'base64')));

        fs.writeFileSync(file, 'print("no version")\n');
        await assert.rejects(() => Node.agent.release(file), /no VERSION/);

        // newest published is 10: an unchanged file is not released again, a changed one is bumped to 11 and written back
        fs.writeFileSync(file, "VERSION = '10'\nprint('a')\n");
        const published = crypto.createHash('sha256').update(fs.readFileSync(file, 'utf8')).digest('hex');
        replies['GET /v2/nodes/agent/releases'] = { releases: [{ version: 10, sha256: published }] };
        const before = calls.length;
        await quiet(() => Node.agent.release(file));
        assert.strictEqual(calls.slice(before).filter(c => c.method === 'POST').length, 0, 'already released');

        fs.writeFileSync(file, "VERSION = '10'\nprint('b')\n");
        await quiet(() => Node.agent.release(file));
        assert.match(fs.readFileSync(file, 'utf8'), /^VERSION = '11'$/m, 'bumped in the file');
        const bumped = calls.at(-1).body;
        assert.match(bumped.source, /^VERSION = '11'$/m, 'the bumped file is what gets signed');
        assert.ok(crypto.verify(null, Buffer.from(bumped.source), fs.readFileSync(args.pub, 'utf8'), Buffer.from(bumped.signature, 'base64')));

        fs.writeFileSync(file, "VERSION = '15'\nprint('c')\n");
        await quiet(() => Node.agent.release(file));
        assert.match(calls.at(-1).body.source, /^VERSION = '15'$/m, 'a file already ahead keeps its version');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('agent policy accepts auto, hold or a pinned version only', async () => {
    reset();
    await quiet(() => Node.agent.policy(ID, 'pinned:11'));
    assert.deepStrictEqual(calls.at(-1), { method: 'PATCH', route: `/v2/nodes/${ID}`, body: { agentPolicy: 'pinned:11' } });
    await assert.rejects(() => Node.agent.policy(ID, 'latest'), /auto\|hold/);
});

const nodeWith = (containers, extra = {}) => ({ node: { id: ID, name: 'laptop', containers, ...extra } });
const shopRecord = () => [{ _id: 'app-1', db_name: 'shop', metadata: { deployments: [
    { envName: 'prod', createdDate: 1, instance: { id: 'fo-old', type: 'FULL', provider: 'selfhosted', ipAddress: '10.0.0.5' } },
    { envName: 'db', createdDate: 2, instance: { id: 'fo-db', type: 'DB', provider: 'selfhosted', ipAddress: '10.0.0.6' } }
] } }];

test('move switches the deployment over through its app and records the new server', async () => {
    reset({ json: false });
    appRecords = shopRecord();
    replies[`GET /v2/nodes/${ID}`] = nodeWith({ 'fo-old': { organisation: 'acme', application: 'shop', cname: 'shop_FULL-prod' } }, { cordoned: true });
    replies['POST /v2/deployments/selfhosted/switchover/start'] = { phase: 'done', result: { id: 'fo-new', ipAddress: '10.0.0.9' } };
    await quiet(() => Node.move(ID, 'fo-old'));
    const start = calls.find(c => c.route === '/v2/deployments/selfhosted/switchover/start');
    assert.ok(start, 'the app\'s own switch-over route is used');
    const write = calls.filter(c => c.route === '/database/push').at(-1);
    assert.ok(JSON.stringify(write.body).includes('fo-new'), 'the new server is written to the app record');
    assert.strictEqual(args.deployment, undefined, 'the move leaves no flags behind');
});

test('an orphan is not moved', async () => {
    reset();
    replies[`GET /v2/nodes/${ID}`] = nodeWith({});
    await assert.rejects(() => quiet(() => Node.move(ID, 'fo-orphan')), /orphan/);
});

test('drain cordons, moves what it can and reports what is left', async () => {
    reset({ json: false });
    appRecords = shopRecord();
    const containers = {
        'fo-old': { organisation: 'acme', application: 'shop', cname: 'shop_FULL-prod' },
        'fo-db': { organisation: 'acme', application: 'shop', cname: 'shop_DB-db' }
    };
    let drained = false;
    replies[`GET /v2/nodes/${ID}`] = () => nodeWith(drained ? { 'fo-db': containers['fo-db'] } : containers);
    replies['POST /v2/deployments/selfhosted/switchover/start'] = () => { drained = true; return { phase: 'done', result: { id: 'fo-new' } }; };
    const errors = console.error;
    console.error = () => {};
    try {
        await quiet(() => Node.drain(ID));
    } finally {
        console.error = errors;
    }
    assert.deepStrictEqual(calls.find(c => c.method === 'PATCH'), { method: 'PATCH', route: `/v2/nodes/${ID}`, body: { cordoned: true } });
    assert.strictEqual(calls.filter(c => c.route === '/v2/deployments/selfhosted/switchover/start').length, 1, 'the DB deployment is refused before any call');
    assert.strictEqual(process.exitCode, 1, 'a node left with deployments fails the command');
    process.exitCode = undefined;
});

test('recover refuses an online node and polls until every rebuild is finished', async () => {
    reset({ json: false });
    replies[`GET /v2/nodes/${ID}`] = { node: { id: ID, online: true } };
    await assert.rejects(() => Node.recover(ID), /online/);

    reset({ json: false });
    replies[`GET /v2/nodes/${ID}`] = { node: { id: ID, online: false } };
    const item = phase => ({ container: 'fo-shop-1', organisation: 'acme', application: 'shop', envName: 'prod', mode: 'switchover', phase });
    const manual = { container: 'fo-db-1', organisation: 'acme', application: 'shop', envName: 'db', mode: 'manual', phase: 'manual', error: 'keeps its data on its server' };
    replies[`POST /v2/nodes/${ID}/recover`] = { recovery: { items: [item('provisioning'), manual] } };
    replies[`GET /v2/nodes/${ID}/recovery`] = { recovery: { items: [item('done'), manual] } };
    const { setTimeout: realTimeout } = global;
    global.setTimeout = (fn) => realTimeout(fn, 0);
    try {
        await quiet(() => Node.recover(ID));
    } finally {
        global.setTimeout = realTimeout;
    }
    assert.strictEqual(calls.filter(c => c.route === `/v2/nodes/${ID}/recovery`).length, 1);
    assert.strictEqual(process.exitCode, undefined, 'a stateful deployment to restore by hand is not a failure');
});

test('platform calls (no app) use the platform sign-in instead of assuming an app role', async () => {
    const Authenticator = require('../core/apis/authenticator');
    assert.strictEqual(await Authenticator.assumeRole(undefined, false), null);
    assert.strictEqual(await Authenticator.assumeRole({}, false), null);
});

test('status shows a failed install, an automatic cordon and the trust report', async () => {
    reset({ json: false });
    replies[`GET /v2/nodes/${ID}`] = { node: {
        id: ID, name: 'laptop', online: true, cordoned: true, seenAt: 1,
        autoCordon: { reason: '3 unasked container stops in 7 days', at: 1 },
        install: { state: 'failed', step: 'lxd init', message: 'storage pool exists', at: 2 },
        trust: { level: 'verified' }, machine: { agent: '19', integrity: { secureBoot: true, tpm: false, apparmor: true, lockdown: 'integrity' } }
    }, orphans: [], jobs: [] };
    const log = console.log;
    const out = [];
    console.log = (...a) => out.push(a.join(' '));
    try { await Node.status(ID); } finally { console.log = log; }
    const text = out.join('\n');
    assert.match(text, /cordoned \(auto\)/);
    assert.match(text, /3 unasked container stops/);
    assert.match(text, /Install failed at lxd init/);
    assert.match(text, /Trust: verified/);
    assert.match(text, /no TPM/);
});

test('rm points at the uninstall command', async () => {
    reset({ json: false });
    const log = console.log;
    const out = [];
    console.log = (...a) => out.push(a.join(' '));
    try { await Node.rm(ID); } finally { console.log = log; }
    assert.match(out.join('\n'), /sudo fo-node uninstall/);
});

test('login checks the token against core-logs and reports a refusal as an admin-access problem', async () => {
    reset({ json: false });
    const err = console.error;
    const errors = [];
    console.error = (...a) => errors.push(a.join(' '));
    try {
        await quiet(() => Node.login());
        assert.deepStrictEqual(calls.map(c => c.route), ['/v2/core-logs']);
        assert.strictEqual(process.exitCode, undefined);
        replies['GET /v2/core-logs'] = () => { throw { message: 'Sign in through the IdP as a console admin (manage:core)' }; };
        await quiet(() => Node.login());
        assert.strictEqual(process.exitCode, 1);
        assert.match(errors.join('\n'), /refused this IdP token for admin commands: Sign in through the IdP/);
        assert.doesNotMatch(errors.join('\n'), /node access/);
    } finally {
        console.error = err;
        process.exitCode = undefined;
    }
});
