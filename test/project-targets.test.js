const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const project = require('../core/project');

const config = { organisation: 'Acme', app: 'shop', targets: {
    local: { env: 'local', apiHost: 'http://api.local.test' },
    dev: { env: 'prod', deployment: 'default' },
    live: { env: 'prod', deployment: 'prod', apiHost: 'https://api.live.test' }
} };
const argv = (...words) => ({ _: ['node', 'foctl', ...words] });

test('a target word after "<command> <action>" names the target, for backend, sites and deployments only', () => {
    assert.strictEqual(project.positionalTarget(config, argv('backend', 'push', 'dev')), 'dev');
    assert.strictEqual(project.positionalTarget(config, argv('sites', 'deploy', 'live')), 'live');
    assert.strictEqual(project.positionalTarget(config, argv('deployments', 'ssh', 'live')), 'live');
    assert.strictEqual(project.positionalTarget(config, argv('deployments', 'ssh', 'Acme', 'shop')), null, 'an org name is not a target');
    assert.strictEqual(project.positionalTarget(config, argv('backend', 'push', 'qa')), null, 'not a target');
    assert.strictEqual(project.positionalTarget(config, argv('backend', 'dev')), null, '"backend dev" is the action, not a target');
    assert.strictEqual(project.positionalTarget(config, argv('vars', 'set', 'dev')), null, 'other commands keep their words');
    assert.strictEqual(project.positionalTarget(null, argv('backend', 'push', 'dev')), null);
    assert.deepStrictEqual(project.targetNames(config), ['local', 'dev', 'live']);
});

test('without a target the run uses live: its env, address and app', () => {
    assert.strictEqual(project.selectedEnv(config, {}), 'prod');
    assert.strictEqual(project.selectedTarget(config, {}).apiHost, 'https://api.live.test');
    assert.strictEqual(project.selectedTarget(config, argv('backend', 'push', 'dev')).deployment, 'default');
    assert.strictEqual(project.selectedEnv(config, argv('backend', 'dev')), 'local', 'backend dev still defaults to local');
    assert.strictEqual(project.selectedTarget(config, { to: 'qa' }), null, 'an unknown --to is left to the command');
    assert.strictEqual(project.selectedEnv({ organisation: 'Acme', app: 'shop' }, {}), null, 'no targets, no env: the config default');
});

// runs the real CLI in a throwaway project and home, so nothing reaches a server
const run = (projectConfig, ...words) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-home-'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-proj-'));
    fs.writeFileSync(path.join(dir, 'fo.project.json'), JSON.stringify(projectConfig));
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'index.js'), ...words], {
        cwd: dir, env: Object.assign({}, process.env, { HOME: home }), encoding: 'utf8', timeout: 20000, input: ''
    });
    return { code: result.status, out: `${result.stdout}${result.stderr}` };
};
const prodOnly = { organisation: 'Acme', app: 'shop', targets: { dev: { env: 'prod' }, live: { env: 'prod' } } };

test('backend refuses a word that is not a target instead of ignoring it', () => {
    const result = run(prodOnly, 'backend', 'push', 'qa');
    assert.strictEqual(result.code, 1);
    assert.match(result.out, /Unknown target "qa" for backend push - fo\.project\.json has dev, live/);
});

test('a target word and a different --to are refused', () => {
    const result = run(prodOnly, 'backend', 'push', 'dev', '--to', 'live');
    assert.strictEqual(result.code, 1);
    assert.match(result.out, /Two targets given: "dev" and --to live/);
});

test('deployments: a target picks its own app\'s deployment, by name or host', () => {
    const { targetDeployments } = require('../core/deployments-api');
    const prod = { envName: 'prod', instance: { id: 1, domains: [{ name: 'abc.bezynet.com' }] } };
    const staging = { envName: 'staging', instance: { id: 2, domains: [{ name: 'def.bezynet.com' }] } };
    const shop = { organisation: 'Acme', appName: 'shop' };
    const live = project.target(config, 'live');
    assert.deepStrictEqual(targetDeployments([prod, staging], shop, live), [prod]);
    assert.deepStrictEqual(targetDeployments([prod, staging], shop, Object.assign({}, live, { deployment: 'def.bezynet.com' })), [staging]);
    assert.deepStrictEqual(targetDeployments([prod, staging], shop, project.target(config, 'dev')), [], '"default" is not a deployment');
    assert.deepStrictEqual(targetDeployments([prod, staging], { organisation: 'Acme', appName: 'other' }, live), [], 'another app keeps the picker');
    assert.deepStrictEqual(targetDeployments([prod, staging], shop, null), []);
});

test('an action verb is not read as the organisation', () => {
    const { leadsWithInstance } = require('../core/dispatcher');
    const Deployments = require('../core/actions/deployments');
    assert.strictEqual(leadsWithInstance(Deployments, 'domain', ['attach', 'www.example.com']), false);
    assert.strictEqual(leadsWithInstance(Deployments, 'power', ['reboot']), false);
    assert.strictEqual(leadsWithInstance(Deployments, 'domain', ['Acme', 'shop', 'attach', 'www.example.com']), true);
    assert.strictEqual(leadsWithInstance(Deployments, 'ssh', ['Acme', 'shop']), true);
    assert.strictEqual(leadsWithInstance(Deployments, 'domain', []), true);
});

test('"deployments domain live attach" takes org and app from the project', () => {
    const result = run(prodOnly, 'deployments', 'domain', 'live', 'attach');
    assert.match(result.out, /Using Acme\/shop from fo\.project\.json/);
});
