const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const calls = [];
const replies = {};
const stub = async (method, route, body) => {
    calls.push({ method, route, body });
    const reply = replies[`${method} ${route}`];
    return { status: 'success', result: typeof reply === 'function' ? reply(body) : (reply ?? {}) };
};
require.cache[require.resolve('../core/idp')] = { exports: { request: stub, login: async () => {}, logout: () => {} } };
let answers = {};
require.cache[require.resolve('../core/prompt')] = { exports: { prompt: async q => ({ [q.name]: answers[q.name] ?? (q.type === 'confirm' ? true : '') }) } };
const { args } = require('../core/env');
const Kbs = require('../core/actions/kbs');

const reset = (flags = {}) => {
    calls.length = 0;
    answers = {};
    Object.keys(replies).forEach(k => delete replies[k]);
    Object.keys(args).filter(k => k !== '_').forEach(k => delete args[k]);
    Object.assign(args, { yes: true, json: true }, flags);
};
const captured = async fn => {
    const log = console.log;
    const out = [];
    console.log = (...a) => out.push(a.join(' '));
    try { await fn(); } finally { console.log = log; }
    return out.join('\n');
};

test('set sends the value base64 encoded and never prints it', async () => {
    reset({ json: false });
    answers.value = 'hunter2-secret';
    replies['PUT /v2/kbs/resources/default/disk/key1'] = { path: 'default/disk/key1', size: 14, pushed: true };
    const out = await captured(() => Kbs.set('default/disk/key1'));
    assert.deepStrictEqual(calls.at(-1).body, { value: Buffer.from('hunter2-secret').toString('base64'), encoding: 'base64' });
    assert.ok(!out.includes('hunter2'), 'value leaked to output');
    assert.match(out, /stored \(14 B\) and pushed/);
});

test('set reads binary values from --file', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kbs-')), 'key.bin');
    fs.writeFileSync(file, Buffer.from([0, 255, 1]));
    reset({ file });
    await captured(() => Kbs.set('default/disk/key1'));
    assert.strictEqual(calls.at(-1).body.value, Buffer.from([0, 255, 1]).toString('base64'));
});

test('bad paths and empty values are refused before a call', async () => {
    reset();
    await assert.rejects(() => Kbs.set('default/disk'), /repository/);
    await assert.rejects(() => Kbs.set('../etc/passwd/x'), /repository/);
    await assert.rejects(() => Kbs.rm('a/b/c/d'), /repository/);
    await assert.rejects(() => Kbs.set('default/disk/key1'), /1 byte/);
    assert.strictEqual(calls.length, 0);
});

test('rm asks first and deletes the path', async () => {
    reset();
    answers.ok = false;
    await captured(() => Kbs.rm('default/disk/key1'));
    assert.strictEqual(calls.length, 0);
    answers.ok = true;
    await captured(() => Kbs.rm('default/disk/key1'));
    assert.deepStrictEqual(calls.at(-1), { method: 'DELETE', route: '/v2/kbs/resources/default/disk/key1', body: undefined });
});

test('policy uploads the rego file for a known kind only', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kbs-')), 'p.rego');
    fs.writeFileSync(file, 'package policy\ndefault allow := false\n');
    reset();
    await assert.rejects(() => Kbs.policy('other', file), /resource\|attestation/);
    await captured(() => Kbs.policy('resource', file));
    assert.deepStrictEqual(calls.at(-1), { method: 'PUT', route: '/v2/kbs/policies/resource', body: { rego: 'package policy\ndefault allow := false\n' } });
});

test('status shows health, policies and a failed sync', async () => {
    reset({ json: false });
    replies['GET /v2/kbs'] = { url: 'https://kbs.example', healthy: false, policies: { resource: { updatedAt: 1 } }, resources: 2, lastSync: { ok: false, at: 1, error: 'The KBS is not reachable' } };
    const out = await captured(() => Kbs.status());
    assert.match(out, /unreachable/);
    assert.match(out, /resource \(/);
    assert.match(out, /Resources: 2/);
    assert.match(out, /not reachable/);
});

test('a sample-attester policy is warned about in status and after upload', async () => {
    reset({ json: false });
    replies['GET /v2/kbs'] = { url: 'https://kbs.example', healthy: true, policies: { resource: { updatedAt: 1, allowsSample: true }, attestation: { updatedAt: 1, allowsSample: false } }, resources: 0, lastSync: null };
    const out = await captured(() => Kbs.status());
    assert.match(out, /resource policy lets in the sample attester/);
    assert.doesNotMatch(out, /attestation policy lets in/);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kbs-')), 'p.rego');
    fs.writeFileSync(file, 'package policy\n');
    answers.ok = true;
    replies['PUT /v2/kbs/policies/resource'] = { policy: 'resource', pushed: true, allowsSample: true };
    assert.match(await captured(() => Kbs.policy('resource', file)), /testing only/);
});

test('status says when no KBS is deployed', async () => {
    reset({ json: false });
    replies['GET /v2/kbs'] = { url: '', healthy: false, policies: {}, resources: 0, lastSync: null };
    const out = await captured(() => Kbs.status());
    assert.match(out, /No KBS is deployed/);
});
