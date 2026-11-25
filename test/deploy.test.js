const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { args } = require('../core/env');
const { internals } = require('../core/actions/buckets');
const { globToRegex, cacheControlFor, projectTarget, parseCacheFlags, listOf, uploadOptions, loadDeployConfig } = internals;

test('exclude patterns follow gitignore rules', () => {
    const paths = ['main.js.map', 'assets/app.js.map', 'assets/videos/a.mp4', 'x/assets/videos/b.mp4', 'assets/img/raw-1.png', 'assets/img/logo.png', 'docs/README.md', 'README.md', 'omise/v1.2/lib.js'];
    const match = pattern => paths.filter(p => globToRegex(pattern).test(p));
    assert.deepStrictEqual(match('*.map'), ['main.js.map', 'assets/app.js.map']);
    assert.deepStrictEqual(match('assets/videos/'), ['assets/videos/a.mp4']);
    assert.deepStrictEqual(match('videos/'), ['assets/videos/a.mp4', 'x/assets/videos/b.mp4']);
    assert.deepStrictEqual(match('assets/img/raw-*.png'), ['assets/img/raw-1.png']);
    assert.deepStrictEqual(match('/README.md'), ['README.md']);
    assert.deepStrictEqual(match('**/README.md'), ['docs/README.md', 'README.md']);
    assert.deepStrictEqual(match('omise/v1.2/'), ['omise/v1.2/lib.js']);
});

test('cache rules: first matching rule, then no-cache for HTML, then the asset default', () => {
    const opts = { assetCache: 'public, max-age=3600', cacheRules: { 'assets/**': 'immutable', '*.html': 'max-age=60' } };
    assert.strictEqual(cacheControlFor('assets/img/a.png', opts), 'immutable');
    assert.strictEqual(cacheControlFor('index.html', opts), 'max-age=60');
    assert.strictEqual(cacheControlFor('main.js', opts), 'public, max-age=3600');
    assert.strictEqual(cacheControlFor('index.html', { assetCache: 'x' }), 'no-cache');
    assert.deepStrictEqual(parseCacheFlags(['assets/**=public, max-age=31536000, immutable', 'nonsense']), { 'assets/**': 'public, max-age=31536000, immutable' });
    assert.deepStrictEqual(listOf(['a,b', ' c ', undefined]), ['a', 'b', 'c', 'undefined']);
});

test('the bucket path comes from the production assetURL or baseHref', () => {
    const jeli = { projects: {
        a: { output: { folder: 'dist/' }, configurations: { production: { buildOptions: { assetURL: 'https://cdn.example.com/app/v2/dist/' } } } },
        b: { output: { folder: 'dist/' }, configurations: { production: { buildOptions: { baseHref: 'https://cdn.x.com/one-fe/b/', output: { folder: 'dist/b/' } } } } },
        c: { output: { folder: 'dist/' }, configurations: { production: { buildOptions: {} } } }
    } };
    assert.deepStrictEqual(projectTarget(jeli, 'a', 'production'), { url: 'https://cdn.example.com/app/v2/dist/', host: 'cdn.example.com', prefix: 'app/v2/dist', folder: 'dist/' });
    assert.strictEqual(projectTarget(jeli, 'b', 'production').folder, 'dist/b/');
    assert.strictEqual(projectTarget(jeli, 'c', 'production').prefix, null);
    assert.throws(() => projectTarget(jeli, 'nope', 'production'), /Unknown project/);
});

test('fo.deploy.json merges defaults with the project; flags win; credentials are refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-'));
    fs.writeFileSync(path.join(dir, 'fo.deploy.json'), JSON.stringify({ defaults: { gzip: true, exclude: ['*.map'] }, projects: { web: { bucket: 'b1', cache: { 'assets/**': 'immutable' } } } }));
    const config = loadDeployConfig(dir, 'web');
    assert.deepStrictEqual(config, { gzip: true, exclude: ['*.map'], bucket: 'b1', cache: { 'assets/**': 'immutable' } });

    args.exclude = 'videos/';
    args.gzip = false;
    const opts = uploadOptions(config);
    assert.strictEqual(opts.gzip, false);
    assert.deepStrictEqual(opts.exclude, ['*.map', 'videos/']);
    assert.deepStrictEqual(opts.cacheRules, { 'assets/**': 'immutable' });
    assert.strictEqual(opts.changedOnly, true);
    delete args.exclude; delete args.gzip;

    fs.writeFileSync(path.join(dir, 'fo.deploy.json'), JSON.stringify({ defaults: { S3_BUCKET_SECRET: 'x' } }));
    assert.throws(() => loadDeployConfig(dir, 'web'), /must not contain credentials/);
});

test('a direct deploy without --env finds ~/.foctl/secrets/<repo>/deploy[.<project>].env', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { execFileSync } = require('child_process');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-home-'));
    const repo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-repo-')), 'site-web');
    fs.mkdirSync(repo);
    const secrets = path.join(home, '.foctl', 'secrets', 'site-web');
    fs.mkdirSync(secrets, { recursive: true });
    const find = project => execFileSync(process.execPath, ['-e',
        `const b=require(${JSON.stringify(path.join(__dirname, '../core/actions/buckets'))}).internals;const f=b.defaultDeployEnvFile(process.cwd(), ${JSON.stringify(project)});console.log(f?require('path').basename(f):'none')`],
        { cwd: repo, env: Object.assign({}, process.env, { HOME: home }) }).toString().trim();
    assert.strictEqual(find('frontend-only'), 'none');
    fs.writeFileSync(path.join(secrets, 'deploy.env'), 'S3_BUCKET_KEY=k');
    assert.strictEqual(find('frontend-only'), 'deploy.env');
    fs.writeFileSync(path.join(secrets, 'deploy.frontend-only.env'), 'S3_BUCKET_KEY=k');
    assert.strictEqual(find('frontend-only'), 'deploy.frontend-only.env', 'a project\'s own file wins');
    assert.strictEqual(find('fo-site-builder'), 'deploy.env');
});

test('fo.deploy.json: --save records only the flags given; settings merge per project; credentials are refused', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { deploySettingsFromFlags, saveDeployConfig } = require('../core/actions/buckets').internals;
    assert.deepStrictEqual(deploySettingsFromFlags({ gzip: true, purge: false, exclude: '*.map,raw/', cache: 'assets/**=public, max-age=60', concurrency: '8', yes: true }),
        { exclude: ['*.map', 'raw/'], cache: { 'assets/**': 'public, max-age=60' }, gzip: true, purge: false, concurrency: 8 });
    assert.deepStrictEqual(deploySettingsFromFlags({ 'dry-run': true }), {});

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-deploycfg-'));
    fs.writeFileSync(path.join(root, 'fo.deploy.json'), JSON.stringify({ defaults: { gzip: true }, projects: { other: { prune: true }, site: { cache: { 'a/**': 'x' }, bucket: 'b1' } } }));
    saveDeployConfig(root, 'site', { direct: true, cache: { 'assets/**': 'y' } });
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'fo.deploy.json'), 'utf8'));
    assert.deepStrictEqual(saved.defaults, { gzip: true });
    assert.deepStrictEqual(saved.projects.other, { prune: true });
    assert.deepStrictEqual(saved.projects.site, { cache: { 'a/**': 'x', 'assets/**': 'y' }, bucket: 'b1', direct: true });
    assert.throws(() => saveDeployConfig(root, 'site', { S3_BUCKET_KEY: 'k' }), /does not take S3_BUCKET_KEY/);
    assert.throws(() => saveDeployConfig(root, 'site', { colour: 'red' }), /does not take colour/);
});

test('foctl buckets init writes a project\'s settings without a deploy, answering from flags', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { execFileSync } = require('child_process');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-init-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'foctl-home-'));
    fs.writeFileSync(path.join(repo, 'jeli.json'), JSON.stringify({ default: 'web', projects: { web: {}, admin: {} } }));
    const run = argv => execFileSync(process.execPath, [path.join(__dirname, '../index.js'), 'buckets', 'init', ...argv], { cwd: repo, env: Object.assign({}, process.env, { HOME: home }) }).toString();
    run(['web', '--direct', '--gzip', '--bucket', 'my-cdn', '--yes']);
    const config = JSON.parse(fs.readFileSync(path.join(repo, 'fo.deploy.json'), 'utf8'));
    assert.deepStrictEqual(config.projects.web, { direct: true, gzip: true, prune: false, exclude: ['*.map'], bucket: 'my-cdn',
        cache: { 'assets/**': 'public, max-age=31536000, immutable' } });
    run(['admin', '--yes']);
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(repo, 'fo.deploy.json'), 'utf8')).projects), ['web', 'admin']);
});
