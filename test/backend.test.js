const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const project = require('../core/project');
const backend = require('../core/backend');
const boilerplate = require('../core/boilerplate');
const { plan: migratePlan } = require('../core/actions/migrate');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-backend-'));
const hasPhp = (() => { try { execFileSync('php', ['-v'], { stdio: 'ignore' }); return true; } catch (e) { return false; } })();
const put = (dir, rel, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content));
};
const table = columns => ({ columns: [Object.fromEntries(columns.map(c => [c, { type: 'VARCHAR' }]))] });

test('fo.project.json is found from a sub folder, refuses secrets, and names live/staging', () => {
    const root = tmp();
    project.write(root, { organisation: 'Acme', app: 'shop', staging: 'shop-staging' });
    fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
    const config = project.read(path.join(root, 'src', 'deep'));
    assert.strictEqual(config.root, root);
    assert.strictEqual(config.backend, 'backend');
    assert.deepStrictEqual(project.target(config, 'staging'), { organisation: 'Acme', appName: 'shop-staging', env: null, restart: null });
    assert.deepStrictEqual(project.target(config), { organisation: 'Acme', appName: 'shop', env: null, restart: null });
    assert.throws(() => project.write(root, { organisation: 'Acme', app: 'shop', apiKey: 'x' }), /can't hold apiKey/);
    assert.throws(() => project.target({ organisation: 'Acme', app: 'shop' }, 'staging'), /No staging app/);
});

test('pull writes tables without server bookkeeping, queries and hooks; read gets them back', () => {
    const dir = tmp();
    backend.write(dir, {
        tables: { notes: Object.assign(table(['uid']), { _hash: 'h', lastModified: 1, _records: 4, DB_NAME: 'shop', data: [] }) },
        queries: { myNotes: { tableName: 'notes' } },
        hooks: { notes: '<?php class Acme_shop_notes {}' }
    });
    const local = backend.read(dir);
    assert.deepStrictEqual(local.tables.notes, table(['uid']));
    assert.deepStrictEqual(local.queries.myNotes, { tableName: 'notes' });
    assert.ok(local.hooks.notes.includes('Acme_shop_notes'));
    assert.deepStrictEqual(local.errors, []);
    assert.throws(() => backend.write(dir, { queries: { '../evil': {} } }), /unsafe name/);
});

test('diff lists pending migrations, leftover table changes, and new/changed/server-only queries and hooks', () => {
    const local = {
        tables: { notes: table(['uid', 'title']) },
        migrations: { '1.0.0': [], '1.0.1': [], '1.0.2': [] },
        queries: { a: { tableName: 'notes' }, b: { tableName: 'notes', limit: 5 } },
        hooks: { notes: 'new code', app: 'same  \n' }
    };
    const server = {
        tables: { notes: table(['uid']) },
        versions: { current: '1.0.1' },
        queries: { b: { tableName: 'notes' }, c: { tableName: 'notes' } },
        hooks: { notes: 'old code', app: 'same' }
    };
    const changes = backend.diff(local, server);
    assert.deepStrictEqual(changes.pending, ['1.0.2']);
    assert.deepStrictEqual(changes.tables.steps.map(s => s.type), ['alter']);
    assert.deepStrictEqual(changes.queries, { added: ['a'], changed: ['b'], serverOnly: ['c'] });
    assert.deepStrictEqual(changes.hooks, { added: [], changed: ['notes'] }, 'trailing whitespace is not a change');
});

test('push is held back when the server changed something since the last pull that it would overwrite', () => {
    const pulled = { queries: { b: { v: 1 } }, hooks: { notes: 'one' } };
    const snapshot = backend.fingerprint(pulled);
    const changes = { queries: { changed: ['b'] }, hooks: { changed: ['notes'] } };
    assert.deepStrictEqual(backend.conflicts(changes, snapshot, pulled), []);
    assert.deepStrictEqual(backend.conflicts(changes, snapshot, { queries: { b: { v: 2 } }, hooks: { notes: 'two' } }), ['query b', 'hook notes']);
    assert.deepStrictEqual(backend.conflicts(changes, null, {}), [], 'never pulled: nothing to compare');
});

test('check finds bad tables, migrations, queries and hooks without a server', () => {
    const dir = tmp();
    put(dir, 'database/tables/notes.json', table(['uid', 'title', 'body']));
    put(dir, 'database/tables/bad.json', { columns: [{ x: {} }], TBL_NAME: 'other' });
    put(dir, 'database/migrations/1.0.1.json', [
        { type: 'create', config: { schema: Object.assign(table(['uid']), { TBL_NAME: 'notes' }) } },
        { type: 'explode' },
        { type: 'alter', config: {} }
    ]);
    put(dir, 'database/migrations/v2.json', []);
    put(dir, 'database/queries/loopA.json', { extends: 'loopB' });
    put(dir, 'database/queries/loopB.json', { extends: 'loopA' });
    put(dir, 'database/queries/orphan.json', { tableName: 'nowhere' });
    put(dir, 'database/hooks/notes.hook.php', '<?php class Wrong_name {}');
    put(dir, 'database/hooks/ghost.hook.php', '<?php class Acme_shop_ghost {}');
    const { errors, warnings } = backend.check(dir, { organisation: 'Acme', app: 'shop' }, { php: false });
    const has = (list, pattern) => assert.ok(list.some(line => pattern.test(line)), `expected ${pattern} in\n${list.join('\n')}`);
    has(errors, /bad\.json: column x has no type/);
    has(errors, /TBL_NAME is "other"/);
    has(errors, /v2\.json: name it/);
    has(errors, /step 2: type must be one of/);
    has(errors, /step 3: alter needs/);
    has(errors, /extends loop/);
    has(errors, /notes\.hook\.php: the class must be named Acme_shop_notes/);
    assert.ok(!warnings.some(w => /lists columns without/.test(w)), 'a partial column list in a create is fine: the engine keeps the others');
    has(warnings, /table nowhere isn't in database\/tables/);
    has(errors, /ghost\.hook\.php: no table ghost/);
});

test('check validates migration data steps', () => {
    const dir = tmp();
    put(dir, 'database/tables/notes.json', table(['uid', 'title']));
    put(dir, 'database/migrations/1.0.1.json', [
        { type: 'truncate', config: { name: 'notes' } },
        { type: 'insert', config: { name: 'notes', records: [{ uid: 'a' }] } },
        { type: 'upsert', config: { name: 'notes', records: [{ _id: 'x', uid: 'b' }] } },
        { type: 'insert', config: { name: 'copy', create: true, select: { from: 'notes', fields: 'uid' } } },
        { type: 'update', config: { name: 'notes', where: [{ uid: 'a' }], set: { title: 't' } } },
        { type: 'delete', config: { name: 'notes', where: [{ uid: 'b' }], hardDelete: true } },
        { type: 'undelete', config: { name: 'notes', where: [{ uid: 'b' }] } }
    ]);
    put(dir, 'database/migrations/1.0.2.json', [
        { type: 'insert', config: { name: 'notes', records: [] } },
        { type: 'insert', config: { name: 'notes', select: { fields: 'uid' } } },
        { type: 'update', config: { name: 'notes', where: [{ uid: 'a' }] } },
        { type: 'delete', config: { name: 'notes', where: [] } },
        { type: 'upsert', config: { records: [{ uid: 'a' }] } },
        { type: 'undelete', config: { name: 'notes' } }
    ]);
    const { errors } = backend.check(dir, { organisation: 'Acme', app: 'shop' }, { php: false });
    assert.ok(!errors.some(line => /1\.0\.1/.test(line)), errors.join('\n'));
    const has = pattern => assert.ok(errors.some(line => pattern.test(line)), `expected ${pattern} in\n${errors.join('\n')}`);
    has(/1\.0\.2\.json step 1: insert needs config\.records/);
    has(/1\.0\.2\.json step 2: insert needs config\.records .* or config\.select with from/);
    has(/1\.0\.2\.json step 3: update needs config\.set/);
    has(/1\.0\.2\.json step 4: delete needs a non-empty config\.where \(use truncate/);
    has(/1\.0\.2\.json step 5: upsert needs config\.name/);
    has(/1\.0\.2\.json step 6: undelete needs a non-empty config\.where/);
});

test('check validates a table maxRecords', () => {
    const dir = tmp();
    put(dir, 'database/tables/feed.json', { ...table(['uid']), maxRecords: 100 });
    put(dir, 'database/tables/bad.json', { ...table(['uid']), maxRecords: 0 });
    const { errors } = backend.check(dir, { organisation: 'Acme', app: 'shop' }, { php: false });
    assert.ok(!errors.some(line => /feed\.json/.test(line)), errors.join('\n'));
    assert.ok(errors.some(line => /bad\.json: "maxRecords" must be a positive whole number/.test(line)), errors.join('\n'));
});

test('check accepts the platform\'s own forms: free-form tables, realtime queries, computed roles, its users table, columns added later', () => {
    const dir = tmp();
    put(dir, 'database/tables/uploads.json', { columns: [] });
    put(dir, 'database/tables/notes.json', table(['uid', 'title']));
    put(dir, 'database/migrations/1.0.0.json', [{ type: 'create', config: { schema: Object.assign(table(['uid']), { TBL_NAME: 'notes' }) } }]);
    put(dir, 'database/migrations/1.0.1.json', [{ type: 'alter', config: { name: 'notes', columns: [{ type: 'column', name: 'title', definition: { type: 'VARCHAR' } }] } }]);
    put(dir, 'database/queries/realtime.json', { isMultiple: true, tables: { notes: { where: [] } } });
    put(dir, 'database/queries/.userRead.json', { tableName: '__app__/users', allowedRoles: '@context.allowedRoles' });
    const { errors, warnings } = backend.check(dir, {}, { php: false });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(warnings, []);
});

test('hook class names follow the platform: odd characters become _, and a staging copy reads back as live', () => {
    assert.strictEqual(backend.classPrefix('Acme', 'shop-staging'), 'Acme_shop_staging_');
    assert.strictEqual(backend.classPrefix('9lives', 'app'), '_9lives_app_');
    const staged = '<?php class Acme_shop_staging_notes extends X { function f() { return new Acme_shop_staging_helper(); } }';
    assert.strictEqual(backend.renameHookClass(staged, 'Acme', 'shop-staging', 'shop'), '<?php class Acme_shop_notes extends X { function f() { return new Acme_shop_helper(); } }');
    assert.strictEqual(backend.renameHookClass(staged, 'Acme', 'shop', 'shop'), staged);
});

test('the import archive carries hooks, controllers and templates at their platform paths, plus the migrations asked for', () => {
    const dir = tmp();
    put(dir, 'database/hooks/notes.hook.php', 'x');
    put(dir, 'database/hooks/.gitkeep', '');
    put(dir, 'api/controllers/api.php', 'y');
    put(dir, 'database/migrations/1.0.0.json', []);
    put(dir, 'database/migrations/1.0.1.json', []);
    const files = backend.archiveFiles(dir, ['1.0.1']);
    assert.deepStrictEqual(Object.keys(files).sort(), ['functions/controller/api.php', 'functions/hooks/notes.hook.php', 'schema/1.0.1.json']);
    const dirs = backend.archiveDirectories(files);
    const order = dirs.map(d => d.path);
    assert.ok(order.indexOf('functions/hooks') < order.indexOf('functions'), 'deepest folders first');
    assert.ok(dirs.filter(d => d.isFile).length === 3);
});

test('foctl new writes a project that passes its own check, and never overwrites', () => {
    const dir = tmp();
    const written = boilerplate.create(dir, { organisation: 'Acme', app: 'shop-app', staging: 'shop-app-staging' });
    assert.deepStrictEqual(written.sort(), ['backend/README.md', 'backend/api/controllers/.gitkeep', 'backend/api/routes.json', 'backend/database/hooks/notes.hook.php',
        'backend/database/migrations/1.0.0.json', 'backend/database/queries/myNotes.json', 'backend/database/ref.json', 'backend/database/tables/notes.json',
        'backend/templates/.gitkeep', 'backend/workflows/.gitkeep', 'fo.project.json'].sort());
    const config = project.read(dir);
    assert.strictEqual(config.staging, 'shop-app-staging');
    const result = backend.check(project.backendDir(config), { organisation: 'Acme', app: 'shop-app' }, { php: hasPhp });
    assert.deepStrictEqual(result.errors, []);
    assert.ok(backend.read(project.backendDir(config)).queries.myNotes.where[0].uid === '%__authUser.userId%', 'scoped to the signed-in member');
    fs.writeFileSync(path.join(dir, 'backend/database/tables/notes.json'), '{"mine":true}');
    assert.deepStrictEqual(boilerplate.create(dir, { organisation: 'Acme', app: 'shop-app' }), []);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'backend/database/tables/notes.json'), 'utf-8'), '{"mine":true}');

    const empty = tmp();
    assert.ok(boilerplate.create(empty, { organisation: 'Acme', app: 'blank', empty: true }).includes('backend/database/hooks/.gitkeep'));
    assert.deepStrictEqual(backend.check(path.join(empty, 'backend'), {}, { php: false }).errors, []);
});

test('migrate keeps ~/.foctl settings, files data under the environment, and parks credentials apart', () => {
    const legacy = tmp();
    const home = tmp();
    put(legacy, '.env', { default: 'local', local: { apiHost: 'http://api.local' }, prod: { apiHost: 'https://legacy' } });
    put(legacy, '.session', {});
    put(legacy, 'fo.json', {});
    put(legacy, 'deploy.env', 'S3_BUCKET_KEY=x');
    put(legacy, 'auth.env', 'FOCTL_EMAIL=x');
    put(legacy, 'Acme/shop/vars.env', 'A=1');
    put(home, '.env', { default: 'prod', prod: { apiHost: 'https://api.example.com' } });
    const p = migratePlan(legacy, home, 'shop-web');
    assert.strictEqual(p.envName, 'local');
    assert.strictEqual(p.mergedEnv.default, 'prod', "the home default wins");
    assert.strictEqual(p.mergedEnv.prod.apiHost, 'https://api.example.com');
    assert.strictEqual(p.mergedEnv.local.apiHost, 'http://api.local');
    assert.deepStrictEqual(p.conflicts, ['prod']);
    const to = Object.fromEntries(p.moves.map(m => [path.basename(m.from), path.relative(home, m.to)]));
    assert.deepStrictEqual(to, { 'auth.env': 'auth.env', 'deploy.env': path.join('secrets', 'shop-web', 'deploy.env'), 'fo.json': path.join('local', 'fo.json'), Acme: path.join('local', 'Acme') });
    assert.deepStrictEqual(p.dropped, ['.session']);
});

test('routes: the API shape round-trips to the stored form and compares equal; diff and check cover them', () => {
    const stored = { controller: 'Contact_us', PROTECTED_API_LEVEL: 0, AUTH_TYPE: 0, NO_CTRL: false, operationId: 'post',
        description: 'contact form', payload: { email: { type: 'string', required: true } }, PROTECTED_API_ROLES: null, strictValidation: true };
    const api = backend.routeToApi('post/contact-us', stored);
    assert.strictEqual(api.METHOD, 'post');
    assert.strictEqual(api.URL, '/contact-us');
    assert.strictEqual(api.CTRL_NAME, 'Contact_us');
    assert.strictEqual(api.PROTECTED_API, false);
    assert.ok(!('controller' in api) && !('PROTECTED_API_LEVEL' in api));
    const [key, back] = backend.routeFromApi(Object.assign({}, api, { PROTECTED_API_ROLES: [], workflow: null, internal: false, requiredScopes: [] }));
    assert.strictEqual(key, 'post/contact-us');
    assert.deepStrictEqual(backend.normalizeRoute(key, back), backend.normalizeRoute('post/contact-us', stored), 'defaults the platform adds are not a change');
    assert.deepStrictEqual(backend.routeToApi('cron/notifications/deliver', { controller: 'NotificationDelivery' }).URL, '/notifications/deliver');

    const changes = backend.diff({ tables: {}, migrations: {}, queries: {}, hooks: {}, routes: {
        'post/contact-us': stored, 'get/new/route': { controller: 'New' }, 'cron/picks/daily': Object.assign({}, stored, { AUTH_TYPE: 2 }) } },
    { tables: {}, queries: {}, hooks: {}, versions: {}, routes: { 'post/contact-us': back, 'cron/picks/daily': stored, 'get/old': { controller: 'Old' } } });
    assert.deepStrictEqual(changes.routes, { added: ['get/new/route'], changed: ['cron/picks/daily'], serverOnly: ['get/old'] });

    const dir = tmp();
    put(dir, 'api/controllers/Contact_us.php', '<?php');
    put(dir, 'api/routes.json', { 'post/contact-us': stored, 'get/missing': { controller: 'Nope' }, 'BAD KEY': {}, 'get/admin': { controller: 'Contact_us', PROTECTED_API_LEVEL: 2 } });
    const { errors, warnings } = backend.check(dir, {}, { php: false });
    assert.ok(errors.some(e => /"BAD KEY" must be <method>\/<path>/.test(e)));
    assert.ok(warnings.some(w => /get\/missing uses controller Nope/.test(w)));
    assert.ok(warnings.some(w => /get\/admin protection level 2 becomes 3/.test(w)));
});

test('targets: each carries its env and app; staging falls back to the old key; --to/--from and dev pick the env', () => {
    const config = { organisation: 'Acme', app: 'shop', env: 'prod', staging: 'shop-old',
        targets: { local: { env: 'local', restart: 'pm2 restart api' }, staging: { env: 'prod', app: 'shop-staging' } } };
    assert.deepStrictEqual(project.target(config, 'local'), { organisation: 'Acme', appName: 'shop', env: 'local', restart: 'pm2 restart api' });
    assert.strictEqual(project.target(config, 'staging').appName, 'shop-staging', 'targets win over the old staging key');
    assert.strictEqual(project.target({ organisation: 'Acme', app: 'shop', staging: 'shop-old' }, 'staging').appName, 'shop-old');
    assert.throws(() => project.target(config, 'qa'), /Unknown target "qa"/);
    assert.strictEqual(project.selectedEnv(config, { to: 'local' }), 'local');
    assert.strictEqual(project.selectedEnv(config, { from: 'staging' }), 'prod');
    assert.strictEqual(project.selectedEnv(config, { _: ['node', 'foctl', 'backend', 'dev'] }), 'local', 'dev defaults to local');
    assert.strictEqual(project.selectedEnv(config, {}), 'prod');
    assert.strictEqual(project.selectedEnv(config, { _: ['node', 'foctl', 'backend', 'push', 'local'] }), 'local', 'a target word picks the env');
    assert.strictEqual(project.selectedEnv(null, { to: 'local' }), null);
    assert.throws(() => project.write(tmp(), { organisation: 'Acme', app: 'shop', targets: { local: { token: 'x' } } }), /can't hold token/);
});

test('dev mode pushes only what was saved: files by folder, queries, routes, new migrations; temp files are ignored', () => {
    const dir = tmp();
    put(dir, 'database/hooks/notes.hook.php', 'x');
    put(dir, 'templates/email/a.html', 'x');
    put(dir, 'database/migrations/1.0.3.json', []);
    const plan = backend.devPlan(['database/hooks/notes.hook.php', 'database/hooks/.notes.hook.php.swp', 'database/hooks/gone.hook.php', 'database/queries/a.json',
        'api/routes.json', 'database/migrations/1.0.3.json', 'database/tables/x.json', 'templates/email/a.html', 'templates/email/a.html', 'README.md'], dir);
    assert.deepStrictEqual(plan, { files: ['database/hooks/notes.hook.php', 'templates/email/a.html'], queries: true, routes: true,
        migrations: ['1.0.3'], tables: true, hooks: ['notes'], settings: false });
    assert.deepStrictEqual(Object.keys(backend.archiveSubset(dir, plan.files)), ['functions/hooks/notes.hook.php', 'templates/email/a.html']);
    if (hasPhp) {
        put(dir, 'database/hooks/bad.hook.php', '<?php class {');
        assert.ok(backend.lintPhp(path.join(dir, 'database/hooks/bad.hook.php')));
        assert.strictEqual(backend.lintPhp(path.join(dir, 'database/hooks/notes.hook.php')), null);
    }
});

test('a target can carry its own API address: it overrides the environment\'s, and must be http(s)', () => {
    const home = tmp();
    const dir = tmp();
    fs.mkdirSync(path.join(home, '.foctl'), { recursive: true });
    fs.writeFileSync(path.join(home, '.foctl', '.env'), JSON.stringify({ default: 'prod', prod: { apiHost: 'https://api.example.com', origin: 'example.com' }, local: { apiHost: 'http://env-local' } }));
    project.write(dir, { organisation: 'Acme', app: 'shop', targets: { local: { env: 'local', apiHost: 'http://api.shop.local/', origin: 'http://shop.local' }, live: { env: 'prod' } } });
    const configFor = argv => JSON.parse(execFileSync(process.execPath, ['-e', `const e=require(${JSON.stringify(path.join(__dirname, '../core/env'))});console.log(JSON.stringify({env:e.env,apiHost:e.config.apiHost,origin:e.config.origin}))`, 'x', ...argv],
        { cwd: dir, env: Object.assign({}, process.env, { HOME: home }) }).toString());
    assert.deepStrictEqual(configFor(['--to', 'local']), { env: 'local', apiHost: 'http://api.shop.local', origin: 'shop.local' });
    assert.deepStrictEqual(configFor(['--to', 'live']), { env: 'prod', apiHost: 'https://api.example.com', origin: 'example.com' });
    assert.strictEqual(project.target(project.read(dir), 'local').apiHost, 'http://api.shop.local/');
    assert.throws(() => project.write(dir, { organisation: 'Acme', app: 'shop', targets: { local: { apiHost: 'api.shop.local' } } }), /targets\.local\.apiHost must be an http/);
});

test('sign-in credentials are found without --auth: auth.<env>.env, then auth.env, in the config folder', () => {
    const dir = tmp();
    const home = tmp();
    fs.mkdirSync(path.join(dir, '.focli'));
    fs.writeFileSync(path.join(dir, '.focli', '.env'), JSON.stringify({ default: 'local', local: { apiHost: 'http://x' } }));
    const probe = (files, argv = []) => {
        files.forEach(([name, mode]) => { fs.writeFileSync(path.join(dir, '.focli', name), 'FOCTL_EMAIL=a@b.c'); fs.chmodSync(path.join(dir, '.focli', name), mode); });
        return execFileSync(process.execPath, ['-e', `const A=require(${JSON.stringify(path.join(__dirname, '../core/apis/authenticator'))});try{const f=A.authFilePath();A.authFile();console.log(f?require('path').basename(f):'none')}catch(e){console.log('ERR '+e.message)}`, 'x', ...argv],
            { cwd: dir, env: Object.assign({}, process.env, { HOME: home }) }).toString().trim();
    };
    assert.strictEqual(probe([]), 'none');
    assert.strictEqual(probe([['auth.env', 0o600]]), 'auth.env');
    assert.strictEqual(probe([['auth.local.env', 0o600]]), 'auth.local.env', 'the environment\'s own file wins');
    assert.match(probe([['auth.local.env', 0o644]]), /readable by other users/);
});

test('API calls for a target never carry its env name (http.request would read it as a deployment host)', () => {
    const source = fs.readFileSync(path.join(__dirname, '../core/actions/backend.js'), 'utf-8');
    const direct = source.split('\n').filter(line => /project\.target\(/.test(line) && !/const t = project\.target|const keyAppName|const live = project\.target/.test(line));
    assert.deepStrictEqual(direct, [], 'targets reach API calls through appFor()');
    const httpRequest = require('../core/http.request');
    const req = httpRequest.httpRequestObject('GET', '/database/schema', null, { organisation: 'Acme', appName: 'shop', restart: 'x' }, true);
    assert.ok(!/^https:\/\/local\//.test(req.url));
});

test('database/ref.json: the registered tables, checked against tables/ and compared with the server\'s registry', () => {
    assert.deepStrictEqual(backend.refOf({ users: { _hash: 'h', lastModified: 1 }, circles: {}, '.collections/.default': {} }), { tables: ['circles', 'users'] });
    const dir = tmp();
    put(dir, 'database/ref.json', { tables: ['notes', 'ghost'] });
    put(dir, 'database/tables/notes.json', table(['uid']));
    put(dir, 'database/tables/extra.json', table(['x']));
    const { warnings } = backend.check(dir, {}, { php: false });
    assert.ok(warnings.some(w => /ghost is registered but has no database\/tables\/ghost\.json/.test(w)));
    assert.ok(warnings.some(w => /extra\.json: not in database\/ref\.json/.test(w)));
    put(dir, 'database/ref.json', { tables: 'notes' });
    assert.ok(backend.check(dir, {}, { php: false }).errors.some(e => /"tables" must be a list/.test(e)));

    const local = { ref: { tables: ['notes', 'planned'] }, tables: {}, migrations: {}, queries: {}, hooks: {}, routes: {} };
    const changes = backend.diff(local, { tables: {}, queries: {}, hooks: {}, versions: {}, registered: { notes: {}, legacy: {} } });
    assert.deepStrictEqual(changes.ref, { notListed: ['legacy'], notRegistered: ['planned'] });
    assert.deepStrictEqual(backend.diff(Object.assign({}, local, { ref: null }), { registered: { a: {} } }).ref, { notListed: [], notRegistered: [] });
});

test('pack: one import archive - every migration as schema/<v>.json, files at platform paths, queries/routes beside meta', () => {
    const dir = tmp();
    put(dir, 'database/hooks/notes.hook.php', '<?php');
    put(dir, 'api/controllers/Contact_us.php', '<?php');
    put(dir, 'templates/email/a.html', 'x');
    put(dir, 'database/migrations/1.0.0.json', []);
    put(dir, 'database/migrations/1.0.1.json', []);
    const local = backend.read(dir);
    const built = backend.pack(dir, local, { queries: { q: { tableName: 'notes' } }, routes: { 'post/x': { controller: 'X' } }, schemaRequired: '1.0.1', pruneRoutes: true });
    assert.deepStrictEqual(Object.keys(built.files).sort(), ['functions/controller/Contact_us.php', 'functions/hooks/notes.hook.php', 'schema/1.0.0.json', 'schema/1.0.1.json', 'templates/email/a.html']);
    assert.deepStrictEqual(JSON.parse(built.rootFiles['storedQuery.json']), { queries: { q: { tableName: 'notes' } } });
    assert.deepStrictEqual(JSON.parse(built.rootFiles['routes.json']), { 'post/x': { controller: 'X' } });
    assert.deepStrictEqual(built.meta, { schemaRequired: '1.0.1', pruneRoutes: true });
    assert.deepStrictEqual(backend.pack(dir, local, {}).rootFiles, {}, 'queries and routes only when asked');
    assert.deepStrictEqual(backend.pack(dir, local, {}).meta, {});

    const before = backend.fileFingerprint(dir);
    put(dir, 'api/controllers/Contact_us.php', '<?php // changed');
    assert.deepStrictEqual(backend.changedFiles(backend.fileFingerprint(dir), before), ['api/controllers/Contact_us.php']);
    assert.strictEqual(backend.changedFiles(before, null).length, 5, 'never pushed: every file counts');
    const withMigrations = backend.fileFingerprint(dir);
    put(dir, 'database/migrations/1.0.1.json', [{ type: 'truncate', config: { name: 'notes' } }]);
    assert.deepStrictEqual(backend.changedFiles(backend.fileFingerprint(dir), withMigrations), ['database/migrations/1.0.1.json'], 'an edited migration is uploaded again');
});

test('a replica target is imported under its source app\'s key', () => {
    const config = { organisation: 'Acme', app: 'shop', targets: { staging: { env: 'prod', app: 'shop-staging', replicaOf: 'shop' } } };
    assert.strictEqual(project.target(config, 'staging').replicaOf, 'shop');
    assert.strictEqual(project.target(config, 'staging').appName, 'shop-staging');
    assert.deepStrictEqual(project.signer(config, 'staging'), { organisation: 'Acme', appName: 'shop' });
    assert.deepStrictEqual(project.signer(config, 'live'), { organisation: 'Acme', appName: 'shop' });
});

test('a replica of another org\'s app is signed with that org and app', () => {
    const config = { organisation: 'Acme', app: 'shop', targets: { live: { env: 'prod', replicaOf: 'Base/template' } } };
    assert.deepStrictEqual(project.signer(config, 'live'), { organisation: 'Base', appName: 'template' });
});

test('app settings: shared file with per-target overrides, allowlisted, compared as the server fills them, pushed as whole sections', () => {
    const dir = tmp();
    put(dir, 'app/settings.json', { access_token_time: 3600, authentication: { otp: { enabled: true } }, database: { storedQueriesOnly: true } });
    put(dir, 'app/settings.live.json', { whitelistedDomains: 'metingle.com', database: { connectionPool: { poolSize: 20 } } });
    const local = backend.read(dir);
    const live = backend.settingsFor(local, 'live');
    assert.deepStrictEqual(live, { access_token_time: 3600, authentication: { otp: { enabled: true } }, whitelistedDomains: 'metingle.com',
        database: { storedQueriesOnly: true, connectionPool: { poolSize: 20 } } });
    assert.strictEqual(backend.settingsFor(local, 'local').whitelistedDomains, undefined);

    const server = { access_token_time: '3600', authentication: { flow: 'single', otp: { enabled: true, channels: [] } }, whitelistedDomains: 'old.com',
        database: { schemaVersion: { current: '1.2.4' }, nodes: [{ host: 'a' }], storedQueriesOnly: false, connectionPool: { poolSize: 20 } }, api_key: 'k' };
    const keys = backend.diffSettings(live, server);
    assert.deepStrictEqual(keys.slice().sort(), ['database', 'whitelistedDomains'], 'numbers as text and server-filled defaults are not changes');
    assert.deepStrictEqual(backend.settingsPayload(keys, live, server), { whitelistedDomains: 'metingle.com',
        database: { schemaVersion: { current: '1.2.4' }, nodes: [{ host: 'a' }], storedQueriesOnly: true, connectionPool: { poolSize: 20 } } });
    assert.deepStrictEqual(Object.keys(backend.pickSettings(server)).sort(), ['access_token_time', 'authentication', 'database', 'whitelistedDomains']);
    assert.deepStrictEqual(backend.pickSettings(server).database, { storedQueriesOnly: false, connectionPool: { poolSize: 20 } });

    put(dir, 'app/settings.local.json', { api_secret: 'x', colour: 'red', database: { tokens: {} } });
    const { errors } = backend.check(dir, {}, { php: false });
    assert.ok(errors.some(e => /api_secret is the app's own/.test(e)));
    assert.ok(errors.some(e => /colour is not a pushable setting/.test(e)));
    assert.ok(errors.some(e => /database\.tokens belongs to the engine/.test(e)));

    const pulled = tmp();
    backend.write(pulled, { settings: backend.pickSettings(server), settingsTarget: 'live' });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(pulled, 'app/settings.live.json'), 'utf-8')), { whitelistedDomains: 'old.com' });
    assert.ok(!('whitelistedDomains' in JSON.parse(fs.readFileSync(path.join(pulled, 'app/settings.json'), 'utf-8'))));
    assert.ok(backend.devPlan(['app/settings.live.json'], null).settings);
});

test('a standalone deployment target sends app requests to its own host; the name must be a host', () => {
    const config = { organisation: 'Acme', app: 'shop', targets: { live: { env: 'prod', deployment: 'abc123.frontendonly.com' } } };
    assert.strictEqual(project.target(config, 'live').deployment, 'abc123.frontendonly.com');
    const req = require('../core/http.request').httpRequestObject('GET', '/database/queries', null, { organisation: 'Acme', appName: 'shop', env: 'abc123.frontendonly.com' }, true);
    assert.ok(req.url.startsWith('https://abc123.frontendonly.com/api/'), req.url);
    assert.throws(() => project.write(tmp(), { organisation: 'Acme', app: 'shop', targets: { live: { deployment: 'https://abc.com/api' } } }), /deployment name \(e.g. prod\) or a host name/);
});

test('a target\'s deployment can be a name, resolved to its host from the app\'s deployment list', () => {
    const deployments = [{ envName: 'default', instance: { domains: [] } }, { envName: 'prod', instance: { id: 'i1', domains: [{ name: 'abc123.frontendonly.com' }, { name: 'www.example.com' }] } }];
    assert.strictEqual(project.deploymentHost(deployments, 'prod'), 'abc123.frontendonly.com', 'the first domain');
    assert.throws(() => project.deploymentHost(deployments, 'staging'), /No deployment named "staging" - the app has: default, prod/);
    assert.throws(() => project.deploymentHost(deployments, 'default'), /has no domain yet/);
    assert.ok(project.isHostName('abc123.frontendonly.com') && !project.isHostName('prod'));
    assert.doesNotThrow(() => project.write(tmp(), { organisation: 'Acme', app: 'shop', targets: { live: { deployment: 'prod' } } }));
    assert.throws(() => project.write(tmp(), { organisation: 'Acme', app: 'shop', targets: { live: { deployment: 'prod env' } } }), /deployment name/);
});

test('pull saves the controllers routes.json names, skipping NO_CTRL and workflow routes', async () => {
    const routes = {
        'get/editor/images': { controller: 'EditorImages', NO_CTRL: false },
        'post/database/query': { controller: 'DatabaseQuery', NO_CTRL: true },
        'post/flow': { workflow: { id: 'x' }, controller: 'Flow' },
        'get/admin/users': { controller: 'admin/Users' },
        'get/images/again': { controller: 'EditorImages' }
    };
    assert.deepStrictEqual(backend.routeControllers(routes), ['EditorImages', 'admin/Users']);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-ctrl-'));
    backend.write(dir, { controllers: { EditorImages: '<?php // images', 'admin/Users': '<?php // users' } });
    assert.strictEqual(fs.readFileSync(path.join(dir, 'api/controllers/EditorImages.php'), 'utf8'), '<?php // images');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'api/controllers/admin/Users.php'), 'utf8'), '<?php // users');
    assert.throws(() => backend.write(dir, { controllers: { '../escape': 'x' } }), /unsafe name/);

    const httpPath = require.resolve('../core/http');
    require.cache[httpPath] = { id: httpPath, filename: httpPath, loaded: true, exports: async (method, url, body) => {
        if (body.CTRL_NAME === 'Gone') return { result: {} };
        if (body.CTRL_NAME === 'Broken') throw { message: 'not found' };
        return { result: { content: `<?php // ${body.CTRL_NAME}` } };
    } };
    delete require.cache[require.resolve('../core/backend-api')];
    const missing = [];
    const code = await require('../core/backend-api').fetchControllers({}, ['A', 'Gone', 'Broken'], (name, why) => missing.push(why ? `${name}: ${why}` : name));
    assert.deepStrictEqual(code, { A: '<?php // A' });
    assert.deepStrictEqual(missing, ['Gone', 'Broken: not found']);
    delete require.cache[httpPath];
    delete require.cache[require.resolve('../core/backend-api')];
});

test('an export archive is read and only controllers, workflows and templates map into backend/', async () => {
    const { ZipArchive } = require('archiver');
    const zipPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-unzip-')), 'export.zip');
    await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(zipPath);
        const archive = new ZipArchive();
        out.on('close', resolve);
        archive.on('error', reject);
        archive.pipe(out);
        archive.append('<?php // message', { name: 'directories//functions/controller/Message.php' });
        archive.append('{"jobs":[]}', { name: 'directories/functions/workflows/definitions/order.json', store: true });
        archive.append('<h1>hi</h1>', { name: 'directories/templates/emails/welcome.html' });
        archive.append('<?php // hook', { name: 'directories/functions/hooks/users.hook.php' });
        archive.append('{}', { name: 'meta.json' });
        archive.finalize();
    });
    const entries = require('../core/unzip').readZip(fs.readFileSync(zipPath));
    assert.strictEqual(entries.find(e => e.name.endsWith('Message.php')).data.toString(), '<?php // message');
    const mapped = Object.fromEntries(entries.map(e => [backend.exportEntryToBackend(e.name), e.data.toString()]).filter(([rel]) => rel));
    assert.deepStrictEqual(mapped, {
        'api/controllers/Message.php': '<?php // message',
        'workflows/definitions/order.json': '{"jobs":[]}',
        'templates/emails/welcome.html': '<h1>hi</h1>'
    });
    assert.throws(() => require('../core/unzip').readZip(Buffer.from('not a zip')), /Not a zip/);
});
