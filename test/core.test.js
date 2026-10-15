const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const utils = require('../core/utils');
const { parseEnvFile, parseVarsFile } = require('../core/envfile');
const { resolveHandler, listActions } = require('../core/dispatcher');
const { prompt } = require('../core/prompt');
const { args } = require('../core/env');

test('names from server data can never leave their folder', () => {
    assert.strictEqual(utils.appFilePath({ organisation: 'ONE-FE', appName: 'shop' }, 'functions/hooks', 'users', '.hook.php'), 'ONE-FE/shop/functions/hooks/users.hook.php');
    for (const bad of ['../x', 'a/b', 'a\\b', '..', '.', '', 'a\0b']) {
        assert.throws(() => utils.appFilePath({ organisation: 'o', appName: 'a' }, 'f', bad, '.php'), /unsafe/);
        assert.throws(() => utils.appFilePath({ organisation: bad, appName: 'a' }, 'f', 'x'), /unsafe/);
    }
});

test('private files are owner-only, and loose ones are tightened', { skip: process.platform === 'win32' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-'));
    const file = path.join(dir, 'nested', 'session');
    utils.writePrivate(file, 'x');
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    fs.chmodSync(file, 0o644);
    utils.ensurePrivate(file);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
});

test('env files: quotes, inline comments, export, secret markers', () => {
    assert.deepStrictEqual(parseEnvFile('export A=1\nB="x # y"\nC=z # comment\n# D=1\n'), { A: '1', B: 'x # y', C: 'z' });
    assert.deepStrictEqual(parseVarsFile('A=1\nS=  # secret\nQ="has # hash"\n'), [
        { key: 'A', value: '1', secret: false }, { key: 'S', value: '', secret: true }, { key: 'Q', value: 'has # hash', secret: false }
    ]);
});

test('the dispatcher only resolves a class\'s own methods, nested namespaces included', () => {
    class Inner { static run() {} }
    class Cmd { static list() {} static ns = Inner; }
    assert.strictEqual(resolveHandler(Cmd, ['list', 'x']).fn, Cmd.list);
    assert.deepStrictEqual(resolveHandler(Cmd, ['list', 'x']).otherArgs, ['x']);
    assert.strictEqual(resolveHandler(Cmd, ['ns', 'run']).fn, Inner.run);
    for (const name of ['constructor', '__proto__', 'toString', 'nope']) {
        const r = resolveHandler(Cmd, [name]);
        assert.strictEqual(r.fn, null, name);
        assert.strictEqual(r.invalid, true, name);
    }
    assert.deepStrictEqual(listActions(Cmd).sort(), ['list', 'ns ...']);
});

test('prompts can be answered by flags or --yes, and fail fast without a terminal', async () => {
    const isTTY = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try {
        args.version = '1.2.0';
        args.target = 'b';
        assert.deepStrictEqual(await prompt([
            { type: 'input', name: 'version', message: 'Version' },
            { type: 'list', name: 'target', choices: ['a', 'b'], message: 'Target' }
        ]), { version: '1.2.0', target: 'b' });
        args.target = 'z';
        await assert.rejects(prompt({ type: 'list', name: 'target', choices: ['a', 'b'] }), /must be one of: a, b/);

        args.yes = true;
        assert.deepStrictEqual(await prompt([{ type: 'confirm', name: 'ok', default: false }, { type: 'input', name: 'dir', default: 'dist' }]), { ok: true, dir: 'dist' });
        await assert.rejects(prompt({ type: 'input', name: 'name', message: 'Name' }), err => err.code === 'ERR_FOCTL_INPUT' && /--name/.test(err.message));
        args.password = 'leaked';
        await assert.rejects(prompt({ type: 'password', name: 'password', message: 'Password' }), /Password \(password\)/);
    } finally {
        process.stdin.isTTY = isTTY;
        for (const k of ['version', 'target', 'yes', 'password']) delete args[k];
    }
});
