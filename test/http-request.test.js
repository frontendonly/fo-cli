const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-home-'));
const env = require('../core/env');
env.config.organisation = 'CORE';
env.config.appName = 'coreApp';
const session = require('../core/session');
const { httpRequestObject } = require('../core/http.request');

const auth = () => httpRequestObject('POST', '/user/authorize', {}, null, true).headers.Authorization;

test('the app key is read from appId, apiKey or appKey', () => {
    for (const name of ['appId', 'apiKey', 'appKey']) {
        const saved = { ...env.config };
        delete env.config.appId; delete env.config.apiKey; delete env.config.appKey;
        env.config[name] = `key-${name}`;
        assert.strictEqual(auth(), `Basic key-${name}`);
        Object.keys(env.config).forEach(k => delete env.config[k]);
        Object.assign(env.config, saved);
    }
});

test('a session without a bearer falls back to the app key instead of "Bearer undefined"', () => {
    env.config.appId = 'k1';
    session.store({ tokens: {}, userInfo: {} });
    assert.strictEqual(httpRequestObject('GET', '/x', {}, null, false).headers.Authorization, 'Basic k1');
    session.store({ tokens: { bearer: 'b1' } });
    assert.strictEqual(httpRequestObject('GET', '/x', {}, null, false).headers.Authorization, 'Bearer b1');
});

test('no app key at all fails before anything is sent', () => {
    delete env.config.appId; delete env.config.apiKey; delete env.config.appKey;
    assert.throws(() => auth(), /No app key configured for environment/);
});

test('X-REQ-OPTS always names an org and app; without one, nothing is sent', () => {
    env.config.appId = 'k1';
    const decode = req => Buffer.from(req.headers['X-REQ-OPTS'], 'base64').toString().split(':');
    assert.deepStrictEqual(decode(httpRequestObject('GET', '/x', {}, null, true)).slice(0, 2), ['CORE', 'coreApp']);
    assert.deepStrictEqual(decode(httpRequestObject('GET', '/x', {}, { organisation: 'ONE-FE', appName: 'shop', tableName: 't' }, true)).slice(0, 3), ['ONE-FE', 'shop', 't']);
    const saved = env.config.organisation;
    env.config.organisation = '';
    assert.throws(() => httpRequestObject('GET', '/x', {}, null, true), /No platform organisation\/app configured/);
    env.config.organisation = saved;
});
