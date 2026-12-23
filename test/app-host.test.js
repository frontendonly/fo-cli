const test = require('node:test');
const assert = require('node:assert');

let coreDeployments = null;
require.cache[require.resolve('../core/http')] = {
    exports: async (method, route) => {
        if (route !== '/database/fetch') throw new Error(`unexpected ${method} ${route}`);
        if (!coreDeployments) throw new Error('offline');
        return [{ _id: 'app-1', db_name: 'shop', organisation: 'ONE-FE', metadata: { deployments: JSON.parse(JSON.stringify(coreDeployments)) } }];
    }
};
const utils = require('../core/utils');
const { args } = require('../core/env');
const { orgAndAppQuest } = require('../core/prompt');

const live = (envName, host) => ({ envName, standalone: true, instance: { id: 7, domains: [{ name: host }] } });
let saved = null;
let written = null;
utils.foJson = { get: () => JSON.parse(JSON.stringify(saved)), set: value => { written = value; } };
const reset = (savedDeployments, core) => {
    saved = { 'ONE-FE': { apps: { shop: { metadata: { deployments: savedDeployments } } } } };
    written = null;
    coreDeployments = core;
    Object.keys(args).filter(k => k !== '_').forEach(k => delete args[k]);
    args.appEnv = 'prod';
};

test('the deployment host comes from the core, not the stale saved list', async () => {
    reset([live('prod', 'old.example.com')], [live('prod', 'new.example.com')]);
    const app = await orgAndAppQuest(false, { organisation: 'ONE-FE', appName: 'shop' });
    assert.strictEqual(app.env, 'new.example.com');
    assert.strictEqual(written['ONE-FE'].apps.shop.metadata.deployments[0].instance.domains[0].name, 'new.example.com');
});

test('the saved list is used when the core cannot be reached', async () => {
    reset([live('prod', 'old.example.com')], null);
    const app = await orgAndAppQuest(false, { organisation: 'ONE-FE', appName: 'shop' });
    assert.strictEqual(app.env, 'old.example.com');
    assert.strictEqual(written, null);
});

test('a deployment without a domain yet is not offered', async () => {
    reset([], [{ envName: 'prod', standalone: true, instance: { id: 7 } }]);
    await assert.rejects(orgAndAppQuest(false, { organisation: 'ONE-FE', appName: 'shop' }), /--appEnv must be one of: default$/);
});
