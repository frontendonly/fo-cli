const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');

test('the package ships the CLI, its modules and the platform defaults, and nothing local', () => {
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-pack-'));
    const out = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--cache', cache], { cwd: root, encoding: 'utf-8' }));
    // npm 11 prints [pack], npm 12 { [name]: pack }
    const pack = Array.isArray(out) ? out[0] : Object.values(out)[0];
    const files = pack.files.map(f => f.path);
    for (const file of ['index.js', 'core/env.js', 'core/actions/backend.js', 'core/apis/authenticator.js', 'templates/default.json', 'LICENSE', 'README.md']) {
        assert.ok(files.includes(file), `${file} is missing from the package`);
    }
    assert.deepStrictEqual(files.filter(f => /^(test|docs|node_modules)\/|(^|\/)(\.env|fo\.json|\.focli[^/]*)$/.test(f)), []);
});

test('a fresh install (no ~/.foctl/.env) uses the shipped platform defaults', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-fresh-'));
    const out = execFileSync(process.execPath, ['-e', 'const e=require("./core/env");console.log(JSON.stringify({env:e.env,config:e.config}))'],
        { cwd: root, env: { ...process.env, HOME: home }, encoding: 'utf-8' });
    const defaults = require('../templates/default.json');
    assert.deepStrictEqual(JSON.parse(out), { env: defaults.default, config: defaults[defaults.default] });
    assert.ok(!fs.existsSync(path.join(home, '.foctl', '.env')), 'the defaults are not written until "foctl config set"');
});

test('config init writes the platform defaults once and leaves an existing .env alone', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-init-'));
    const run = () => execFileSync(process.execPath, ['index.js', 'config', 'init'], { cwd: root, env: { ...process.env, HOME: home }, encoding: 'utf-8' });
    const file = path.join(home, '.foctl', '.env');
    run();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf-8')), require('../templates/default.json'));
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    fs.writeFileSync(file, '{"default":"local"}');
    assert.match(run(), /already exists/);
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), '{"default":"local"}');
});
