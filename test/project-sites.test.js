const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const project = require('../core/project');

const tempProject = config => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-sites-'));
    project.write(root, config);
    return { root, config: project.read(root) };
};

test('commands run inside a project use its live app, or the --to target', () => {
    const { config } = tempProject({
        organisation: 'Acme', app: 'shop',
        targets: { local: { env: 'local', apiHost: 'http://api.example.local' }, other: { app: 'shop-two' } }
    });
    assert.deepStrictEqual(project.instanceFromProject(config), { organisation: 'Acme', appName: 'shop' });
    assert.deepStrictEqual(project.instanceFromProject(config, { to: 'local' }), { organisation: 'Acme', appName: 'shop' });
    assert.deepStrictEqual(project.instanceFromProject(config, { to: 'other' }), { organisation: 'Acme', appName: 'shop-two' });
    assert.throws(() => project.instanceFromProject(config, { to: 'nope' }), /Unknown target "nope"/);
    assert.strictEqual(project.instanceFromProject(null), null);
});

test('sites.<name> holds deploy answers, with paths resolved from the project root', () => {
    const { root, config } = tempProject({
        organisation: 'Acme', app: 'shop',
        sites: { shop: { version: '1.2.0', dirPath: 'dist', useAsRoot: true, cleanWorkSpace: false }, admin: { dirPath: 'dist-admin' } }
    });
    assert.deepStrictEqual(project.siteNames(config), ['shop', 'admin']);
    assert.deepStrictEqual(project.siteDeployDefaults(config, 'shop'), {
        version: '1.2.0', dirPath: path.join(root, 'dist'), useAsRoot: true, cleanWorkSpace: false
    });
    assert.deepStrictEqual(project.siteDeployDefaults(config, 'missing'), {});
    assert.deepStrictEqual(project.siteNames(null), []);
});

test('a compressed site without filePath zips to a temp file', () => {
    const { root, config } = tempProject({
        organisation: 'Acme', app: 'shop',
        sites: { admin: { dirPath: 'dist-admin', compress: true }, own: { dirPath: 'dist', compress: true, filePath: 'out.zip' }, plain: { compress: false, dirPath: 'dist' } }
    });
    const admin = project.siteDeployDefaults(config, 'admin');
    assert.strictEqual(path.dirname(admin.filePath), os.tmpdir());
    assert.match(path.basename(admin.filePath), /^foctl-site-admin-\d+-\d+\.zip$/);
    assert.strictEqual(project.siteDeployDefaults(config, 'own').filePath, path.join(root, 'out.zip'));
    assert.strictEqual(project.siteDeployDefaults(config, 'plain').filePath, undefined);
});

test('an unknown key under sites is refused, naming the allowed ones', () => {
    assert.throws(() => tempProject({ organisation: 'Acme', app: 'shop', sites: { shop: { verison: '1.0.0' } } }),
        /sites\.shop can't have verison - use version/);
});
