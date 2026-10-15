const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// stub the API: GET returns the stored list (secrets blanked, like the real forView), PUT records what was sent
const stored = [
    { key: 'API_URL', type: 0, value: 'https://a' },
    { key: 'STRIPE_SECRET', type: 1, value: 'sk_live_real' },
    { key: 'OLD', type: 0, value: 'x' }
];
const sent = [];
require.cache[require.resolve('../core/http')] = {
    exports: async (method, route, body) => {
        if (method === 'GET' && route === '/application/variables') {
            return { status: 'success', result: { userDefined: stored.map(v => ({ ...v, value: v.type === 1 ? '' : v.value })) } };
        }
        if (method === 'PUT' && route === '/application/variables/add') { sent.push(body.userDefined); return { status: 'success', result: { setup: true } }; }
        throw new Error(`unexpected ${method} ${route}`);
    }
};
const { args } = require('../core/env');
const Vars = require('../core/actions/vars');
const app = { organisation: 'ONE-FE', appName: 'shop' };
const byKey = list => Object.fromEntries(list.map(v => [v.key, v]));

test('set keeps every other variable, and a secret stays a secret with its stored value', async () => {
    sent.length = 0;
    await Vars.set(app, 'API_URL=https://b', 'NEW=1');
    const out = byKey(sent[0]);
    assert.deepStrictEqual(out.API_URL, { key: 'API_URL', type: 0, value: 'https://b' });
    assert.deepStrictEqual(out.NEW, { key: 'NEW', type: 0, value: '1' });
    assert.deepStrictEqual(out.STRIPE_SECRET, { key: 'STRIPE_SECRET', type: 1, value: '' }, 'blank + type 1 keeps the stored secret');
    assert.ok(out.OLD);
});

test('--secret marks a variable as secret', async () => {
    sent.length = 0;
    args.secret = 'TOKEN';
    try { await Vars.set(app, 'TOKEN=abc'); } finally { delete args.secret; }
    assert.strictEqual(byKey(sent[0]).TOKEN.type, 1);
});

test('pull never writes secret values; push round-trips them unchanged and only prunes when asked', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-vars-')), 'vars.env');
    args.file = file;
    try {
        await Vars.pull(app);
        const text = fs.readFileSync(file, 'utf8');
        assert.ok(!text.includes('sk_live_real'));
        assert.match(text, /^STRIPE_SECRET=\s+# secret$/m);
        if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);

        fs.writeFileSync(file, text.replace(/^OLD=.*\n/m, '').replace('API_URL=https://a', 'API_URL=https://c'));
        sent.length = 0;
        await Vars.push(app);
        let out = byKey(sent[0]);
        assert.deepStrictEqual(out.STRIPE_SECRET, { key: 'STRIPE_SECRET', type: 1, value: '' });
        assert.strictEqual(out.API_URL.value, 'https://c');
        assert.ok(out.OLD, 'missing from the file but kept without --prune');

        args.prune = true;
        args.yes = true;
        sent.length = 0;
        await Vars.push(app);
        out = byKey(sent[0]);
        assert.strictEqual(out.OLD, undefined, '--prune removes it');
        assert.strictEqual(out.STRIPE_SECRET.type, 1);
    } finally {
        for (const k of ['file', 'prune', 'yes']) delete args[k];
    }
});

test('invalid input is refused before anything is saved', async () => {
    sent.length = 0;
    await assert.rejects(Vars.set(app, 'no-equals'), /KEY=value/);
    await assert.rejects(Vars.set(app, '1BAD=x'), /Invalid variable name/);
    await assert.rejects(Vars.rm(app, 'MISSING'), /Not set: MISSING/);
    assert.strictEqual(sent.length, 0);
});
