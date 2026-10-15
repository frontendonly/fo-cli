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
