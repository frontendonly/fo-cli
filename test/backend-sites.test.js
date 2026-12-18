const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sites = require('../core/backend-sites');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-sites-'));
const put = (dir, file, value) => {
    fs.mkdirSync(path.join(dir, 'sites'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sites', file), typeof value === 'string' ? value : JSON.stringify(value));
};
const rawConfig = () => ({ name: 'mitto', organisation: 'Bezynet', appName: 'Metingle', icon: 'assets/icon.png', routes: [{ path: '/' }],
    seo: { title: 'Meet', description: '', indexable: true, junk: 1 } });

test('read + forTarget merge the target file over the shared one', () => {
    const dir = tmp();
    put(dir, 'metingle.json', { appName: 'Metingle', seo: { title: 'Meet', indexable: true } });
    put(dir, 'metingle.dev.json', { seo: { indexable: false } });
    const local = sites.read(dir);
    assert.deepStrictEqual(local.errors, []);
    assert.deepStrictEqual(sites.forTarget(local, 'dev').metingle, { appName: 'Metingle', seo: { title: 'Meet', indexable: false } });
    assert.deepStrictEqual(sites.forTarget(local, 'live').metingle.seo.indexable, true);
});

test('read reports bad names and bad JSON', () => {
    const dir = tmp();
    put(dir, 'Bad Name.json', {});
    put(dir, 'x.json', '{nope');
    assert.strictEqual(sites.read(dir).errors.length, 2);
});

test('fromServer keeps managed keys and known SEO keys, drops empties', () => {
    assert.deepStrictEqual(sites.fromServer(rawConfig()), { appName: 'Metingle', icon: 'assets/icon.png', seo: { title: 'Meet', indexable: true } });
});

test('diff lists changed keys, null for a site the server lacks', () => {
    const server = { metingle: sites.fromServer(rawConfig()) };
    const wanted = { metingle: { appName: 'Metingle', seo: { indexable: 'true' === 'x', title: 'Meet' } }, other: { icon: 'a' } };
    const changes = sites.diff(wanted, server);
    assert.deepStrictEqual(changes, { metingle: ['seo'], other: null });
    assert.strictEqual(sites.hasChanges(changes), true);
    assert.strictEqual(sites.hasChanges(sites.diff({ metingle: { seo: { title: 'Meet' } } }, server)), false);
    assert.match(sites.summary(changes).join('\n'), /not on the server/);
});

test('payload sends identity plus changed keys, sections laid over the server', () => {
    const out = sites.payload(['seo'], { seo: { indexable: false } }, rawConfig(), { organisation: 'Bezynet', appName: 'mitto' });
    assert.deepStrictEqual(out, { organisation: 'Bezynet', name: 'mitto', seo: { title: 'Meet', description: '', indexable: false, junk: 1 } });
});

test('check flags unknown keys, unknown sites and non-boolean indexable', () => {
    const dir = tmp();
    put(dir, 'metingle.json', { appName: 'M', routes: [], seo: { title: 'x', keywords: 'a', indexable: 'yes' } });
    put(dir, 'ghost.json', {});
    put(dir, 'metingle.qa.json', {});
    const result = sites.check(dir, ['metingle'], ['dev', 'live']);
    assert.strictEqual(result.errors.length, 4);
    assert.deepStrictEqual(result.warnings, ['sites/metingle.qa.json: no "qa" target in fo.project.json']);
});

test('write keeps target-placed keys in the target file', () => {
    const dir = tmp();
    put(dir, 'metingle.dev.json', { seo: { indexable: true } });
    sites.write(dir, { metingle: { appName: 'Metingle', seo: { title: 'Meet', indexable: false } } }, 'dev');
    const read = file => JSON.parse(fs.readFileSync(path.join(dir, 'sites', file), 'utf8'));
    assert.deepStrictEqual(read('metingle.json'), { appName: 'Metingle', seo: { title: 'Meet' } });
    assert.deepStrictEqual(read('metingle.dev.json'), { seo: { indexable: false } });
});

test('conflicts only when the server moved since the snapshot', () => {
    const server = { metingle: { seo: { title: 'Meet' } } };
    const snapshot = sites.fingerprint(server);
    assert.deepStrictEqual(sites.conflicts({ metingle: ['seo'] }, snapshot, server), []);
    assert.deepStrictEqual(sites.conflicts({ metingle: ['seo'] }, snapshot, { metingle: { seo: { title: 'Other' } } }), ['site metingle']);
});
