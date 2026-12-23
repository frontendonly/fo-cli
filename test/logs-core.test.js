const test = require('node:test');
const assert = require('node:assert');

const calls = [];
let pages = [];
const stub = async (method, route, body) => {
    calls.push({ method, route, body });
    if (route === '/v2/core-logs') return { status: 'success', result: { logs: [{ name: 'core', size: 2048, modified: 1798018620 }, { name: 'api/server', size: 3145728, modified: 1798018620 }] } };
    return { status: 'success', result: pages.shift() || { contents: [], more: false, lastIndex: 0 } };
};
require.cache[require.resolve('../core/idp')] = { exports: { request: stub, login: async () => {}, logout: () => {} } };
const { args } = require('../core/env');
const Logs = require('../core/actions/logs');

const reset = (flags = {}) => {
    calls.length = 0;
    pages = [];
    Object.keys(args).filter(k => k !== '_').forEach(k => delete args[k]);
    Object.assign(args, flags);
};
const captured = async fn => {
    const log = console.log;
    const out = [];
    console.log = (...a) => out.push(a.join(' '));
    try { await fn(); } finally { console.log = log; }
    return out.join('\n');
};
const entry = (time, message, level = 'INFO') => ({ time, level, message, correlationId: 'c1', context: [] });

test('--list prints the log files with sizes', async () => {
    reset({ list: true });
    const out = await captured(() => Logs.core());
    assert.deepStrictEqual(calls.map(c => c.route), ['/v2/core-logs']);
    assert.match(out, /api\/server\s+3\.0 MB/);
    assert.match(out, /core\s+2 KB/);
});

test('defaults to the core log and prints oldest first', async () => {
    reset();
    pages = [{ contents: [entry('2026-12-23 09:37:02', 'second'), entry('2026-12-23 09:37:01', 'first')], more: true, lastIndex: 9 }];
    const out = await captured(() => Logs.core());
    assert.deepStrictEqual(calls[0].body, { log: 'core', from: undefined, content: undefined, level: undefined, itemsPerPage: 100, lastIndex: -1 });
    assert.ok(out.indexOf('first') < out.indexOf('second'));
});

test('filters map onto the query', async () => {
    reset({ errors: true, search: 'Tenant', limit: 900, since: '1h' });
    const before = Date.now();
    await captured(() => Logs.core('api/server'));
    const q = calls[0].body;
    assert.strictEqual(q.log, 'api/server');
    assert.strictEqual(q.level, 'ERROR,CRITICAL');
    assert.strictEqual(q.content, 'Tenant');
    assert.strictEqual(q.itemsPerPage, 500);
    assert.ok(Math.abs(q.from - (before - 3600000)) < 5000);
    reset({ level: 'WARN', log: 'idp/audit' });
    await captured(() => Logs.core());
    assert.strictEqual(calls[0].body.level, 'WARN');
    assert.strictEqual(calls[0].body.log, 'idp/audit');
});

test('--all follows lastIndex until no more pages', async () => {
    reset({ all: true, json: true });
    pages = [
        { contents: [entry('2026-12-23 09:37:03', 'c')], more: true, lastIndex: 7 },
        { contents: [entry('2026-12-23 09:37:02', 'b')], more: true, lastIndex: 3 },
        { contents: [entry('2026-12-23 09:37:01', 'a')], more: false, lastIndex: 0 }
    ];
    const out = await captured(() => Logs.core());
    assert.deepStrictEqual(calls.map(c => c.body.lastIndex), [-1, 7, 3]);
    assert.deepStrictEqual(JSON.parse(out).map(e => e.message), ['c', 'b', 'a']);
});
