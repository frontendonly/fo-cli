const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-env-'));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-cwd-'));
fs.mkdirSync(path.join(home, '.foctl'));
fs.writeFileSync(path.join(home, '.foctl', '.env'), JSON.stringify({
    default: 'local',
    local: { apiHost: 'http://api.local' },
    prod: { apiHost: 'https://api.prod' }
}));

// a fresh process per case: env and utils resolve once, at load
const resolve = (...flags) => {
    const script = `const e=require(${JSON.stringify(root + '/core/env')});const u=require(${JSON.stringify(root + '/core/utils')});` +
        `console.log(JSON.stringify({env:e.env,host:e.config.apiHost,data:path.basename(u.folders.dataRoot)}))`;
    const out = execFileSync(process.execPath, ['-e', `const path=require('path');${script}`, '--', ...flags], {
        cwd, env: Object.assign({}, process.env, { HOME: home, USERPROFILE: home }), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    });
    return JSON.parse(out.trim().split('\n').pop());
};

test('outside a project the config default is used', () => {
    assert.deepStrictEqual(resolve(), { env: 'local', host: 'http://api.local', data: 'local' });
});

test('--env <name> switches host and data folder outside a project', () => {
    assert.deepStrictEqual(resolve('--env', 'prod'), { env: 'prod', host: 'https://api.prod', data: 'prod' });
    assert.deepStrictEqual(resolve('--env=prod'), { env: 'prod', host: 'https://api.prod', data: 'prod' });
});

test('an unknown name or a file path keeps the default', () => {
    assert.deepStrictEqual(resolve('--env', 'prd'), { env: 'local', host: 'http://api.local', data: 'local' });
    assert.deepStrictEqual(resolve('--env', './deploy.env'), { env: 'local', host: 'http://api.local', data: 'local' });
    assert.deepStrictEqual(resolve('--env.prod.idpIssuer=https://idp'), { env: 'local', host: 'http://api.local', data: 'local' });
});
