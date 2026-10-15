const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const promote = require('../core/promote');
const { missingApis, writeArchive } = require('../core/transfer');

test('export options mirror the console Export page', () => {
    assert.deepStrictEqual(promote.exportOptions({}), {
        database: { format: 'json', type: -1 },
        includes: { dir: true, var: true, config: true, sites: true },
        ignore: ['schema', 'sessions', 'www']
    });
    const custom = promote.exportOptions({ database: 'data', include: 'dir', skip: 'files,templates' });
    assert.strictEqual(custom.database.type, 1);
    assert.deepStrictEqual(custom.includes, { dir: true, var: false, config: false, sites: false });
    assert.deepStrictEqual(custom.ignore, ['files', 'templates']);
    assert.throws(() => promote.exportOptions({ include: 'whiteList' }), /Unknown --include/);
    assert.throws(() => promote.exportOptions({ database: 'all' }), /Unknown --database/);
});

test('promote leaves local variables and configuration out by default', () => {
    const options = promote.exportOptions({}, promote.PROMOTE_DEFAULTS);
    assert.strictEqual(options.database.type, 0);
    assert.deepStrictEqual(options.includes, { dir: true, var: false, config: false, sites: true });
});

test('the archive identity matches the server (sha1 of "J" + org*app)', () => {
    assert.strictEqual(promote.selfKey('acme', 'shop'), require('crypto').createHash('sha1').update('Jacme*shop').digest('hex'));
});

const users = (columns, extra = {}) => Object.assign({ TBL_NAME: 'users', columns: [columns] }, extra);

test('schema diff: new tables are created, new and changed columns become alter steps', () => {
    const { steps, destructive } = promote.schemaSteps({
        users: users({ name: { type: 'string' }, email: { type: 'string', required: true } }),
        orders: { columns: [{ total: { type: 'number' } }] }
    }, {
        users: users({ name: { type: 'string' }, email: { type: 'string' } })
    });
    assert.deepStrictEqual(steps[0], { type: 'alter', config: { name: 'users', columns: [{ type: 'column', name: 'email', definition: { type: 'string', required: true } }] } });
    assert.strictEqual(steps[1].type, 'create');
    assert.strictEqual(steps[1].config.schema.TBL_NAME, 'orders');
    assert.deepStrictEqual(destructive, []);
});

test('schema diff: removed columns are kept unless --allow-drop, and --rename turns a drop+add into a rename', () => {
    const local = { users: users({ name: { type: 'string' }, contactEmail: { type: 'string' } }) };
    const server = { users: users({ name: { type: 'string' }, email: { type: 'string' }, legacy: { type: 'string' } }) };

    const kept = promote.schemaSteps(local, server);
    assert.deepStrictEqual(kept.destructive, ['users.email', 'users.legacy']);
    assert.ok(!kept.steps[0].config.columns.some(c => c.type === 'drop'));

    const renamed = promote.schemaSteps(local, server, { renames: promote.parseRenames('users.email=contactEmail'), allowDrop: true });
    assert.deepStrictEqual(renamed.steps[0].config.columns, [
        { type: 'rename', name: 'email', definition: 'contactEmail' },
        { type: 'drop', name: 'legacy' }
    ]);
    assert.deepStrictEqual(renamed.destructive, ['users.legacy']);
    assert.throws(() => promote.schemaSteps(local, server, { renames: promote.parseRenames('users.ghost=contactEmail') }), /Cannot rename/);
    assert.throws(() => promote.parseRenames('users.email'), /Invalid --rename/);
});

test('schema diff: indexes, keys, modes, and events/policies', () => {
    const { steps } = promote.schemaSteps({
        users: users({ name: {}, team: {} }, { index: { name: { unique: true } }, primaryKey: 'name', foreignKey: { team: 'teams' }, allowedMode: { readonly: 1 }, events: { onInsert: [] } })
    }, {
        users: users({ name: {}, team: {} }, { index: { team: {} } })
    });
    assert.deepStrictEqual(steps[0].config.columns, [
        { type: 'index', name: 'name', definition: { unique: true } },
        { type: 'index', name: 'team', definition: false },
        { type: 'primary', name: 'name' },
        { type: 'foreign', name: 'team', definition: 'teams' },
        { type: 'mode', name: 'readonly' }
    ]);
    assert.deepStrictEqual(steps[1], { type: 'create', config: { forceCreate: true, schema: { TBL_NAME: 'users', events: { onInsert: [] } } } });
});

test('schema diff: identical tables need no steps, server-only tables are only reported', () => {
    const same = { users: users({ name: { type: 'string' } }) };
    const result = promote.schemaSteps(same, Object.assign({ audit: users({}) }, same));
    assert.deepStrictEqual(result.steps, []);
    assert.strictEqual(result.warnings.length, 1);
});

test('the next migration version is the patch after the newest known one', () => {
    assert.strictEqual(promote.nextVersion({ current: '1.0.2', availableVersions: ['0.0.0', '1.0.0', '1.0.4', '1.0.10'] }), '1.0.11');
    assert.strictEqual(promote.nextVersion({}), '1.0.0');
});

test('archive entries list every folder after its files, deepest folder first', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-'));
    fs.mkdirSync(path.join(dir, 'functions/hooks'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'templates/emails'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'functions/hooks/users.hook.php'), '<?php');
    fs.writeFileSync(path.join(dir, 'templates/emails/welcome.html'), '<p>hi</p>');
    const { files, directories } = promote.archiveEntries(dir, { 'schema/1.0.1.json': '[]' });
    assert.deepStrictEqual(Object.keys(files).sort(), ['functions/hooks/users.hook.php', 'schema/1.0.1.json', 'templates/emails/welcome.html']);
    const folders = directories.filter(d => !d.isFile).map(d => d.path);
    // the importer walks the list in reverse, so parents must come after their children here
    assert.ok(folders.indexOf('functions/hooks') < folders.indexOf('functions'));
    assert.ok(folders.indexOf('templates/emails') < folders.indexOf('templates'));
    assert.ok(directories.findIndex(d => !d.isFile) > directories.map(d => d.isFile).lastIndexOf(true));
});

test('only API routes missing on the server are added', () => {
    const local = [{ METHOD: 'get', URL: '/a' }, { METHOD: 'POST', URL: '/b' }];
    assert.deepStrictEqual(missingApis(local, [{ METHOD: 'GET', URL: '/a' }]), [{ METHOD: 'POST', URL: '/b' }]);
});

test('the workspace archive is a zip with meta.json and directories/ entries', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-'));
    const zipPath = path.join(dir, 'w.zip');
    await writeArchive(zipPath, { self: 'x', directories: [{ path: 'a.txt', isFile: true }] }, { 'a.txt': { content: 'hello' } });
    const names = execFileSync('unzip', ['-Z1', zipPath]).toString().trim().split('\n').sort();
    assert.deepStrictEqual(names, ['directories/a.txt', 'meta.json']);
});
