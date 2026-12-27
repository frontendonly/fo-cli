const test = require('node:test');
const assert = require('node:assert');

// stub the API: records each call and answers like the core's notifications routes
const calls = [];
let answers = {};
require.cache[require.resolve('../core/http')] = {
    exports: async (method, route, body, appInfo) => {
        calls.push({ method, route, body, appInfo });
        const answer = answers[`${method} ${route}`];
        if (answer instanceof Error) throw { message: answer.message };
        return { status: 'success', result: answer };
    }
};
const env = require('../core/env');
const Store = require('../core/actions/store');
const app = { organisation: 'ONE-FE', appName: 'shop', env: 'shop.example.com' };
const reset = () => { calls.length = 0; answers = {}; for (const k of ['store', 'channel', 'json', 'yes']) delete env.args[k]; };

test('status asks both stores with this target\'s public URL, and one store\'s failure does not stop the other', async () => {
    reset();
    env.args.json = true;
    answers['GET /v2/payment/googleplay/notifications'] = new Error('Google Play billing is not configured for this app.');
    answers['GET /v2/payment/appstore/notifications'] = { webhook: 'w', channels: { live: { url: null }, test: { url: null } } };
    const out = [];
    const original = console.log;
    console.log = line => out.push(line);
    try { await Store.status(app); } finally { console.log = original; }
    assert.deepStrictEqual(calls.map(c => [c.method, c.route, c.body.baseUrl]), [
        ['GET', '/v2/payment/googleplay/notifications', 'https://shop.example.com/api'],
        ['GET', '/v2/payment/appstore/notifications', 'https://shop.example.com/api']
    ]);
    const json = JSON.parse(out.join('\n'));
    assert.strictEqual(json.googleplay.error, 'Google Play billing is not configured for this app.');
    assert.strictEqual(json.appstore.webhook, 'w');
});

test('setup needs a channel and sends it for the chosen store', async () => {
    reset();
    await assert.rejects(() => Store.setup(app), /--channel live\|test/);
    env.args.channel = 'test';
    env.args.store = 'googleplay';
    env.args.json = true;
    answers['PUT /v2/payment/googleplay/notifications'] = { channel: 'test', enabled: true, current: true };
    const original = console.log;
    console.log = () => {};
    try { await Store.setup(app); } finally { console.log = original; }
    assert.deepStrictEqual(calls.map(c => [c.method, c.route, c.body]), [
        ['PUT', '/v2/payment/googleplay/notifications', { channel: 'test', enabled: true, baseUrl: 'https://shop.example.com/api' }]
    ]);
    env.args.store = 'stripe';
    await assert.rejects(() => Store.setup(app), /--store must be/);
});

test('off confirms first and sends enabled: false', async () => {
    reset();
    env.args.channel = 'live';
    env.args.store = 'appstore';
    env.args.yes = true;
    answers['PUT /v2/payment/appstore/notifications'] = { channel: 'live', enabled: false, url: null };
    await Store.off(app);
    assert.strictEqual(calls[0].body.enabled, false);
    reset();
});

test('without an https host no baseUrl is sent, so the server uses its own', async () => {
    reset();
    env.args.json = true;
    env.args.store = 'appstore';
    const original = console.log;
    console.log = () => {};
    const apiHost = env.config.apiHost;
    env.config.apiHost = 'http://localhost:8080';
    try { await Store.status({ organisation: 'ONE-FE', appName: 'shop' }); } finally { console.log = original; env.config.apiHost = apiHost; }
    assert.strictEqual(calls[0].body.baseUrl, undefined);
    reset();
});
