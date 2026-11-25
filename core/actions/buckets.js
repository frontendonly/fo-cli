const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const axios = require('axios');
const FormData = require('form-data');
const httpClient = require('../http');
const utils = require('../utils');
const { prompt, orgAndAppQuest } = require('../prompt');
const { args } = require('../env');
const { log, color } = require('../ui');
const crypto = require('crypto');
const zlib = require('zlib');
const { S3Direct, purgeDoCdn } = require('../s3-direct');
const { parseEnvFile } = require('../envfile');

// Provider-neutral storage (/v2/storage/*): the connection lives in the app's variables (Manager -> Buckets ->
// Connection), so nothing here asks for a region or endpoint.
const BATCH = 50;

const MIME = {
    html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json',
    map: 'application/json', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8',
    xml: 'application/xml', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
    woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
    wasm: 'application/wasm', pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg',
    wav: 'audio/wav', zip: 'application/zip', webmanifest: 'application/manifest+json'
};
const contentType = file => MIME[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream';

const storage = (orgAndApp, route, data, method = 'POST') =>
    httpClient(method, `/v2/storage${route}`, data || {}, orgAndApp).then(res => (res && res.result !== undefined) ? res.result : res);

const saveBucketData = (orgAndApp, changes) => {
    const foJson = utils.foJson.get();
    const app = foJson[orgAndApp.organisation];
    app.bucketData = Object.assign(app.bucketData || {}, changes);
    utils.foJson.set(foJson);
    return app.bucketData;
};
const getBucketData = orgAndApp => (utils.foJson.get()[orgAndApp.organisation] || {}).bucketData || {};

const pickBucket = async (orgAndApp, preferred) => {
    if (preferred) return preferred;
    let names = Object.keys(getBucketData(orgAndApp).buckets || {});
    if (!names.length) names = (await Buckets.load(orgAndApp.organisation, orgAndApp.appName, true)) || [];
    if (!names.length) throw new Error('No buckets found for this app - create one in Manager -> Buckets');
    const { bucket } = await prompt({ type: 'list', name: 'bucket', choices: names, message: 'Select bucket' });
    return bucket;
};

// every file under dir (dotfiles skipped), keyed relative to it with forward slashes
const walk = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.')) return [];
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return walk(dir, relPath);
    return entry.isFile() ? [relPath] : [];
});

// --exclude patterns (repeatable or comma-separated), gitignore-style: no slash = that name in any folder,
// trailing slash = a whole folder, otherwise anchored to the top of the uploaded folder; * ? and ** wildcards
function globToRegex(pattern) {
    let p = pattern.trim().replace(/^\.\//, '');
    const anyFolder = !p.replace(/\/$/, '').includes('/');
    if (p.endsWith('/')) p += '**';
    p = p.replace(/^\//, '');
    let re = '';
    for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '*' && p[i + 1] === '*') {
            const slash = p[i + 2] === '/';
            re += slash ? '(?:.*/)?' : '.*';
            i += slash ? 2 : 1;
        } else if (c === '*') re += '[^/]*';
        else if (c === '?') re += '[^/]';
        else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^${anyFolder ? '(?:.*/)?' : ''}${re}$`);
}

const listOf = value => [].concat(value === undefined || value === null ? [] : value).flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean);

let excludeMatchers = [];
const setExcludes = patterns => { excludeMatchers = patterns.map(globToRegex); };
const isExcluded = rel => excludeMatchers.some(re => re.test(rel));

// "--cache 'assets/**=public, max-age=31536000, immutable'" (repeatable) -> { pattern: value }
const parseCacheFlags = value => Object.fromEntries([].concat(value || []).map(String).filter(v => v.includes('=')).map(v => {
    const at = v.indexOf('=');
    return [v.slice(0, at).trim(), v.slice(at + 1).trim()];
}));

const SECRET_KEYS = /^(S3_BUCKET_(KEY|SECRET)|DIGITAL_OCEAN_TOKEN|AZURE_STORAGE_KEY|GCS_SERVICE_ACCOUNT)$/;

// fo.deploy.json beside jeli.json (committable, no secrets): { "defaults": {...}, "projects": { "<name>": {...} } }
function loadDeployConfig(root, project) {
    const file = path.join(root, 'fo.deploy.json');
    if (!fs.existsSync(file)) return {};
    let config;
    try {
        config = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        throw new Error(`fo.deploy.json: ${e.message}`);
    }
    const keysOf = value => (value && typeof value === 'object') ? Object.entries(value).flatMap(([k, v]) => [k, ...keysOf(v)]) : [];
    if (keysOf(config).some(k => SECRET_KEYS.test(k))) {
        throw new Error('fo.deploy.json must not contain credentials - keep them in the --env file');
    }
    return Object.assign({}, config.defaults || {}, (config.projects || {})[project] || {});
}

const DEPLOY_KEYS = ['bucket', 'exclude', 'cache', 'cacheControl', 'gzip', 'prune', 'purge', 'private', 'force', 'concurrency', 'direct'];

// the deploy flags actually passed, as fo.deploy.json keys (what --save records)
function deploySettingsFromFlags(flags = args) {
    const out = {};
    const bool = value => !['false', '0', 'no', false, 0].includes(typeof value === 'string' ? value.toLowerCase() : value);
    if (flags.bucket !== undefined) out.bucket = String(flags.bucket);
    if (flags.exclude !== undefined) out.exclude = listOf(flags.exclude);
    if (flags.cache !== undefined) out.cache = parseCacheFlags(flags.cache);
    if (flags['cache-control'] !== undefined) out.cacheControl = String(flags['cache-control']);
    ['gzip', 'prune', 'private', 'force', 'direct', 'purge'].forEach(key => { if (flags[key] !== undefined) out[key] = bool(flags[key]); });
    if (flags.concurrency !== undefined) out.concurrency = parseInt(flags.concurrency, 10) || 6;
    return out;
}

// merges settings into fo.deploy.json's projects.<project> (other projects and keys are kept); refuses credentials
function saveDeployConfig(root, project, settings) {
    const file = path.join(root, 'fo.deploy.json');
    const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8') || '{}') : {};
    const unknown = Object.keys(settings).filter(key => !DEPLOY_KEYS.includes(key));
    if (unknown.length) throw new Error(`fo.deploy.json does not take ${unknown.join(', ')} - keys: ${DEPLOY_KEYS.join(', ')}`);
    config.projects = config.projects || {};
    const current = config.projects[project] || {};
    const merged = Object.assign({}, current, settings);
    if (settings.cache) merged.cache = Object.assign({}, current.cache || {}, settings.cache);
    config.projects[project] = merged;
    const keysOf = value => (value && typeof value === 'object') ? Object.entries(value).flatMap(([k, v]) => [k, ...keysOf(v)]) : [];
    if (keysOf(config).some(k => SECRET_KEYS.test(k) || /secret|password|token|apikey/i.test(k))) {
        throw new Error('fo.deploy.json must not contain credentials - keep them in ~/.foctl/secrets/<repo>/deploy.env or an --env file');
    }
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
    return { file, settings: merged };
}

// flags win over fo.deploy.json, which wins over the defaults
function uploadOptions(config = {}) {
    const pick = (flagName, key, fallback) => args[flagName] !== undefined ? args[flagName] : (config[key] !== undefined ? config[key] : fallback);
    const opts = {
        concurrency: parseInt(pick('concurrency', 'concurrency', 6)) || 6,
        assetCache: pick('cache-control', 'cacheControl', 'public, max-age=3600'),
        cacheRules: Object.assign({}, config.cache || {}, parseCacheFlags(args.cache)),
        gzip: !!pick('gzip', 'gzip', false),
        changedOnly: !pick('force', 'force', false),
        dryRun: !!args['dry-run'],
        prune: !!pick('prune', 'prune', false),
        private: !!pick('private', 'private', false),
        purge: pick('purge', 'purge', true) !== false,
        exclude: listOf(config.exclude).concat(listOf(args.exclude))
    };
    setExcludes(opts.exclude);
    return opts;
}

const filesToUpload = dir => {
    const all = walk(dir);
    const files = all.filter(rel => !isExcluded(rel));
    if (files.length !== all.length) log.info(`Skipping ${all.length - files.length} excluded file(s)`);
    return files;
};

const joinKey = (prefix, rel) => (prefix ? `${prefix.replace(/\/+$/, '')}/` : '') + rel;
const normalisePrefix = prefix => String(prefix || '').replace(/^\/+|\/+$/g, '');

const runLimited = async (items, limit, worker) => {
    const queue = items.slice();
    const runners = Array.from({ length: Math.min(limit, queue.length) }, async () => {
        while (queue.length) await worker(queue.shift());
    });
    await Promise.all(runners);
};

// Cache-Control: the first matching rule (glob -> value, from --cache or fo.deploy.json) wins, then HTML is
// no-cache, then everything else gets the asset default
const cacheControlFor = (rel, opts) => {
    for (const [pattern, value] of Object.entries(opts.cacheRules || {})) {
        if (globToRegex(pattern).test(rel)) return value;
    }
    return /\.html?$/i.test(rel) ? 'no-cache' : opts.assetCache;
};

const COMPRESSIBLE = /\.(html?|css|m?js|json|map|svg|xml|txt|md|webmanifest)$/i;
const md5 = buf => crypto.createHash('md5').update(buf).digest('hex');
const md5File = filePath => new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    fs.createReadStream(filePath).on('data', d => hash.update(d)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
});

// what one file uploads as: the bytes (streamed, or a gzip Buffer), their size and MD5, and the headers
async function planFile(dir, prefix, rel, opts) {
    const filePath = path.join(dir, rel);
    const headers = { 'Content-Type': contentType(rel), 'Cache-Control': cacheControlFor(rel, opts) };
    if (opts.gzip && COMPRESSIBLE.test(rel)) {
        // gzip output is deterministic (no timestamp), so an unchanged file keeps the same MD5 between deploys
        const body = zlib.gzipSync(fs.readFileSync(filePath), { level: 9 });
        headers['Content-Encoding'] = 'gzip';
        return { rel, key: joinKey(prefix, rel), filePath, body, size: body.length, md5: md5(body), headers };
    }
    return { rel, key: joinKey(prefix, rel), filePath, body: null, size: fs.statSync(filePath).size, md5: opts.changedOnly ? await md5File(filePath) : null, headers };
}

// Uploads everything under dir through a transport (API or direct). Files whose bytes match what's already in the
// bucket (ETag = MD5 for single-part uploads) are skipped unless --force. --dry-run only reports the plan.
async function uploadAll(transport, { dir, prefix, opts }) {
    const files = filesToUpload(dir);
    if (!files.length) throw new Error(`Nothing to upload in ${dir}`);

    const items = [];
    await runLimited(files, 8, async rel => { items.push(await planFile(dir, prefix, rel, opts)); });
    items.sort((a, b) => a.rel.localeCompare(b.rel));

    const remote = opts.changedOnly ? await transport.etags(prefix) : {};
    const unchanged = items.filter(item => item.md5 && remote[item.key] === item.md5);
    const toUpload = items.filter(item => !unchanged.includes(item));
    const where = color.cyan(`${transport.label}/${prefix || ''}`);
    if (unchanged.length) log.info(`${unchanged.length} file(s) unchanged - skipped (--force to upload anyway)`);

    if (opts.dryRun) {
        log.title(`Dry run: would upload ${toUpload.length} file(s) to ${where}`);
        log.list(toUpload.slice(0, 50).map(i => `${i.key}  ${color.gray(`${utils.sizeConversion(i.size)}, ${i.headers['Content-Type']}${i.headers['Content-Encoding'] ? ', gzip' : ''}, ${i.headers['Cache-Control']}`)}`)
            .concat(toUpload.length > 50 ? [`... and ${toUpload.length - 50} more`] : []));
        return { uploaded: [], unchanged: unchanged.map(i => i.key), planned: toUpload.map(i => i.key), failed: [] };
    }
    if (!toUpload.length) {
        log.success('Everything is already up to date');
        return { uploaded: [], unchanged: unchanged.map(i => i.key), failed: [] };
    }

    log.info(`Uploading ${toUpload.length} file(s) from ${dir} to ${where}`);
    let done = 0;
    const tick = () => log.progress(`Uploaded ${++done}/${toUpload.length}`);
    const { uploaded, failed } = await transport.upload(toUpload, opts.concurrency, tick);
    log.progressEnd();
    return { uploaded, unchanged: unchanged.map(i => i.key), failed };
}

const openBody = item => item.body || fs.createReadStream(item.filePath);
const normaliseEtag = etag => String(etag || '').replace(/"/g, '').toLowerCase();

// through the app's storage connection (/v2/storage): signed PUT URLs, or multipart for local storage
const apiTransport = (orgAndApp, container, visibility) => ({
    label: container,
    etags: async prefix => {
        const { objects = [] } = await storage(orgAndApp, '/objects/list', { container, prefix: prefix ? `${prefix}/` : '' });
        return Object.fromEntries(objects.filter(o => o.etag).map(o => [o.key, normaliseEtag(o.etag)]));
    },
    upload: async (items, concurrency, tick) => {
        const uploaded = [];
        const failed = [];
        let warnedProxy = false;
        for (let i = 0; i < items.length; i += BATCH) {
            const batch = items.slice(i, i + BATCH);
            // signed URLs are short-lived, so ask for each batch just before sending it
            const res = await storage(orgAndApp, '/objects/upload-urls', { container, keys: batch.map(it => it.key), visibility });
            if (res.mode === 'signed') {
                const targets = Object.fromEntries((res.uploads || []).map(u => [u.key, u]));
                await runLimited(batch, concurrency, async item => {
                    const target = targets[item.key];
                    try {
                        if (!target) throw new Error('no upload URL returned');
                        await axios({
                            method: target.method || 'PUT',
                            url: target.url,
                            data: openBody(item),
                            maxBodyLength: Infinity,
                            headers: Object.assign({}, item.headers, { 'Content-Length': item.size }, target.headers || {})
                        });
                        uploaded.push(item.key);
                    } catch (err) {
                        failed.push({ key: item.key, error: (err.response && `HTTP ${err.response.status}`) || err.message });
                    }
                    tick();
                });
            } else {
                // proxy mode (local storage): the API stores the original files; it can't keep headers or encodings
                if (!warnedProxy && batch.some(it => it.body)) {
                    log.warn('Local storage stores files as-is - gzip and cache headers are not applied');
                    warnedProxy = true;
                }
                const form = new FormData();
                batch.forEach(it => {
                    form.append('files[]', fs.createReadStream(it.filePath), path.basename(it.rel));
                    form.append('paths[]', it.rel);
                });
                form.append('container', container);
                form.append('prefix', batch[0].key.slice(0, batch[0].key.length - batch[0].rel.length).replace(/\/$/, ''));
                try {
                    await storage(orgAndApp, '/objects/upload', { formData: form });
                    uploaded.push(...batch.map(it => it.key));
                } catch (err) {
                    batch.forEach(it => failed.push({ key: it.key, error: err.message || 'upload failed' }));
                }
                batch.forEach(tick);
            }
        }
        return { uploaded, failed };
    }
});

// straight to an S3-compatible bucket with local credentials (--env / --direct)
const directTransport = (s3, acl) => ({
    label: s3.bucket,
    etags: async prefix => Object.fromEntries((await s3.list(prefix ? `${prefix}/` : '')).map(o => [o.key, normaliseEtag(o.etag)])),
    upload: async (items, concurrency, tick) => {
        const uploaded = [];
        const failed = [];
        await runLimited(items, concurrency, async item => {
            try {
                await s3.put(item.key, { body: item.body, filePath: item.filePath, size: item.size, headers: item.headers, acl });
                uploaded.push(item.key);
            } catch (err) {
                failed.push({ key: item.key, error: err.message });
            }
            tick();
        });
        return { uploaded, failed };
    }
});

// removes objects under prefix that the upload didn't write (a non-empty prefix is required)
async function prune(ops, label, prefix, keep, assumeYes, dryRun = false) {
    if (!prefix) throw new Error('--prune needs a prefix; refusing to prune a whole bucket');
    const keepSet = new Set(keep);
    // excluded paths are left alone, so skipping a file never deletes the copy already in the bucket
    const stale = (await ops.list(`${prefix}/`)).filter(key => !key.endsWith('/') && !keepSet.has(key) && !isExcluded(key.slice(prefix.length + 1)));
    if (!stale.length) return log.info('Nothing to prune');

    log.warn(`${stale.length} object(s) under ${prefix}/ are not in this build${dryRun ? ' (dry run: would delete)' : ''}:`);
    log.list(stale.slice(0, 20).concat(stale.length > 20 ? [`... and ${stale.length - 20} more`] : []));
    if (dryRun) return;
    if (!assumeYes) {
        const { ok } = await prompt({ type: 'confirm', name: 'ok', default: false, message: `Delete them from ${label}?` });
        if (!ok) return log.info('Prune skipped');
    }
    const res = await ops.remove(stale);
    log.success(`Pruned ${res.deleted.length} object(s)`);
    if (res.failed.length) log.warn(`${res.failed.length} object(s) could not be deleted`);
}

const apiPruneOps = (orgAndApp, container) => ({
    list: async prefix => ((await storage(orgAndApp, '/objects/list', { container, prefix })).objects || []).map(o => o.key),
    remove: async keys => {
        const res = await storage(orgAndApp, '/objects/delete', { container, keys });
        return { deleted: res.deleted || [], failed: res.failed || [] };
    }
});

const directPruneOps = (s3, concurrency) => ({
    list: async prefix => (await s3.list(prefix)).map(o => o.key),
    remove: async keys => {
        const deleted = [];
        const failed = [];
        await runLimited(keys, concurrency, key => s3.delete(key).then(() => deleted.push(key), err => failed.push({ key, error: err.message })));
        return { deleted, failed };
    }
});

const DIRECT_KEYS = ['S3_BUCKET_ENDPOINT', 'S3_BUCKET_REGION', 'S3_BUCKET_KEY', 'S3_BUCKET_SECRET', 'S3_BUCKET_NAME',
    'S3_BUCKET_PATH_STYLE', 'S3_BUCKET_NO_ACL', 'DIGITAL_OCEAN_TOKEN'];


// --env <file> (or --env-file): credentials for --direct; real environment variables of the same name win (CI)
const envFileArg = () => {
    const value = typeof args.env === 'string' ? args.env : args['env-file'];
    return value ? path.resolve(String(value)) : null;
};

// a direct deploy's credentials when no --env is given: ~/.foctl/secrets/<repo>/deploy.<project>.env, then deploy.env
function defaultDeployEnvFile(root, project) {
    const repo = path.basename(path.resolve(root));
    return [project && `deploy.${project}.env`, 'deploy.env'].filter(Boolean)
        .map(name => utils.getConfigPath('secrets', repo, name))
        .find(file => fs.existsSync(file)) || null;
}

function loadDirectConfig(file = envFileArg()) {
    let values = {};
    if (file) {
        if (!fs.existsSync(file)) throw new Error(`Env file not found: ${file}`);
        utils.assertNotCommittable(file);
        utils.assertPrivateFile(file);
        values = parseEnvFile(fs.readFileSync(file, 'utf8'));
        log.info(`Credentials from ${file}`);
    }
    for (const key of DIRECT_KEYS) {
        if (process.env[key]) values[key] = process.env[key];
    }
    return values;
}


function report({ uploaded, failed }) {
    if (failed.length) {
        log.error(`${failed.length} file(s) failed:`);
        log.list(failed.slice(0, 20).map(f => `${f.key} - ${f.error}`));
        process.exitCode = 1;
    }
    if (uploaded.length) log.success(`Uploaded ${uploaded.length} file(s)`);
    return !failed.length;
}

// the production URL a project is served from -> { host, prefix }, from jeli.json's assetURL or baseHref
function projectTarget(jeliConfig, project, configuration) {
    const projectConfig = jeliConfig.projects && jeliConfig.projects[project];
    if (!projectConfig) throw new Error(`Unknown project ${project} - known: ${Object.keys(jeliConfig.projects || {}).join(', ')}`);
    const build = ((projectConfig.configurations || {})[configuration] || {}).buildOptions || {};
    const url = build.assetURL || build.baseHref || '';
    const folder = (build.output && build.output.folder) || (projectConfig.output && projectConfig.output.folder) || 'dist/';
    let host = null;
    let prefix = null;
    if (/^https?:\/\//i.test(url)) {
        const parsed = new URL(url);
        host = parsed.host;
        prefix = normalisePrefix(decodeURIComponent(parsed.pathname));
    }
    return { url, host, prefix, folder };
}

const flag = (name, fallback) => (args[name] === undefined ? fallback : args[name]);

// purges the deployed path from the CDN in front of the bucket; the endpoint for a host is found once and remembered
async function purgeCdn(orgAndApp, host, prefix) {
    const provider = String(flag('cdn', 'DO')).toUpperCase();
    const remembered = (getBucketData(orgAndApp).cdnEndpoints || {})[host];
    let endpointId = remembered && remembered.provider === provider ? remembered.id : null;
    if (!endpointId) {
        const res = await httpClient('GET', `/v2/deployments/${provider}/cdn/endpoints`, {}, orgAndApp);
        const endpoints = ((res && res.result) || res || {}).endpoints || [];
        const match = endpoints.find(e => [e.custom_domain, e.endpoint].includes(host));
        if (!match) {
            log.warn(`No ${provider} CDN endpoint serves ${host} - cache not purged (use --cdn=<provider> or --no-purge)`);
            return;
        }
        endpointId = match.id;
        saveBucketData(orgAndApp, { cdnEndpoints: Object.assign({}, getBucketData(orgAndApp).cdnEndpoints, { [host]: { provider, id: endpointId } }) });
    }

    const paths = [prefix ? `${prefix}/*` : '*'];
    try {
        await httpClient('POST', `/v2/deployments/${provider}/cdn/endpoints/${encodeURIComponent(endpointId)}/purge`, { paths }, orgAndApp);
        log.success(`Purged ${paths.join(', ')} from the ${host} CDN`);
    } catch (err) {
        log.error(`Files are uploaded but the CDN purge failed: ${(err && err.message) || err}`);
        process.exitCode = 1;
    }
}

async function purgeDirect(direct, host, prefix) {
    if (!direct.DIGITAL_OCEAN_TOKEN) return log.warn(`DIGITAL_OCEAN_TOKEN isn't set - ${host} CDN cache not purged (or pass --no-purge)`);
    const paths = [prefix ? `${prefix}/*` : '*'];
    try {
        const id = await purgeDoCdn(direct.DIGITAL_OCEAN_TOKEN, host, paths, process.env.FOCTL_DO_API_URL || undefined);
        if (!id) return log.warn(`No DigitalOcean CDN endpoint serves ${host} - cache not purged`);
        log.success(`Purged ${paths.join(', ')} from the ${host} CDN`);
    } catch (err) {
        log.error(`Files are uploaded but the CDN purge failed: ${(err.response && `HTTP ${err.response.status}`) || err.message}`);
        process.exitCode = 1;
    }
}

const PROVIDER_FIELDS = {
    s3: {
        settings: [
            { name: 'S3_BUCKET_ENDPOINT', flag: 'endpoint', message: 'Endpoint (blank for AWS, e.g. https://<region>.digitaloceanspaces.com)' },
            { name: 'S3_BUCKET_REGION', flag: 'region', message: 'Region (e.g. us-east-1)' }
        ],
        secrets: [
            { name: 'S3_BUCKET_KEY', env: 'S3_BUCKET_KEY', message: 'Access key' },
            { name: 'S3_BUCKET_SECRET', env: 'S3_BUCKET_SECRET', message: 'Secret key' }
        ]
    },
    gcs: { settings: [], secrets: [{ name: 'GCS_SERVICE_ACCOUNT', file: 'service-account', message: 'Path to the service account JSON key file' }] },
    azure: {
        settings: [
            { name: 'AZURE_STORAGE_ACCOUNT', flag: 'account', message: 'Storage account name' },
            { name: 'AZURE_STORAGE_ENDPOINT', flag: 'endpoint', message: 'Endpoint (blank for the default)' }
        ],
        secrets: [{ name: 'AZURE_STORAGE_KEY', env: 'AZURE_STORAGE_KEY', message: 'Account key' }]
    },
    local: { settings: [], secrets: [] }
};

class Buckets {
    // foctl buckets connect [org app] --provider s3 --endpoint <url> --region <r> [--path-style] [--no-acl]
    // saves the app's storage connection (PUT /v2/storage/settings, admin scope); secrets are prompted without echo,
    // or read from the same-named env vars for scripts, and a blank answer keeps the stored value
    static async connect(organisation, appName) {
        const orgAndApp = await orgAndAppQuest(false, { organisation, appName });
        const current = await storage(orgAndApp, '/settings', null, 'GET');
        const currentSettings = current.settings || {};
        const stored = current.secrets || {};

        let provider = args.provider;
        if (!provider) {
            ({ provider } = await prompt({ type: 'list', name: 'provider', choices: Object.keys(PROVIDER_FIELDS), default: current.provider || 's3', message: 'Storage provider' }));
        }
        provider = String(provider).toLowerCase();
        const fields = PROVIDER_FIELDS[provider];
        if (!fields) throw new Error(`Unknown provider ${provider} - use one of ${Object.keys(PROVIDER_FIELDS).join(', ')}`);

        const settings = {};
        for (const field of fields.settings) {
            if (args[field.flag] !== undefined) {
                settings[field.name] = String(args[field.flag]);
                continue;
            }
            const { value } = await prompt({ type: 'input', name: 'value', default: currentSettings[field.name] || '', message: field.message });
            settings[field.name] = value.trim();
        }
        if (provider === 's3') {
            // --path-style / --no-acl override; otherwise keep what's stored (Garage/MinIO need both, DO and AWS neither)
            settings.S3_BUCKET_PATH_STYLE = args['path-style'] !== undefined ? !!args['path-style'] : String(currentSettings.S3_BUCKET_PATH_STYLE) === 'true';
            settings.S3_BUCKET_NO_ACL = args.acl === false ? true : (args.acl === true ? false : String(currentSettings.S3_BUCKET_NO_ACL) === 'true');
        }

        const secrets = {};
        for (const field of fields.secrets) {
            let value = '';
            if (field.file) {
                const filePath = args[field.file] || (await prompt({ type: 'input', name: 'value', message: `${field.message}${stored[field.name] ? ' (blank keeps the stored one)' : ''}` })).value;
                if (filePath) {
                    if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
                    value = fs.readFileSync(filePath, 'utf8');
                    JSON.parse(value);
                }
            } else if (process.env[field.env]) {
                value = process.env[field.env];
            } else {
                ({ value } = await prompt({ type: 'password', name: 'value', mask: '*', message: `${field.message}${stored[field.name] ? ' (blank keeps the stored one)' : ''}` }));
            }
            if (value && value.trim()) secrets[field.name] = value.trim();
            else if (!stored[field.name]) throw new Error(`${field.name} is required`);
        }

        const view = await storage(orgAndApp, '/settings', { provider, settings, secrets }, 'PUT');
        log.success(`Saved the ${provider} connection for ${orgAndApp.organisation}/${orgAndApp.appName} (secrets: ${Object.keys(secrets).join(', ') || 'unchanged'})`);
        if (!view.capabilities) {
            process.exitCode = 1;
            return log.error(`Saved, but the connection doesn't work yet${view.error ? `: ${view.error}` : ''}`);
        }
        await Buckets.load(orgAndApp.organisation, orgAndApp.appName);
    }

    // foctl buckets load [org app]: the app's storage connection and its buckets
    static async load(organisation, appName, quiet = false) {
        const orgAndApp = await orgAndAppQuest(false, { organisation, appName });
        const settings = await storage(orgAndApp, '/settings', null, 'GET');
        if (!settings.capabilities) {
            log.error(`Storage isn't connected for ${orgAndApp.appName}${settings.error ? `: ${settings.error}` : ''} - set it up in Manager -> Buckets -> Connection`);
            process.exitCode = 1;
            return [];
        }
        const { containers = [] } = await storage(orgAndApp, '/containers', null, 'GET');
        const previous = getBucketData(orgAndApp).buckets || {};
        saveBucketData(orgAndApp, {
            provider: settings.provider,
            buckets: Object.fromEntries(containers.map(name => [name, previous[name] || {}]))
        });
        if (!quiet && args.json) log.json({ provider: settings.provider, buckets: containers });
        else if (!quiet) {
            log.title(`Buckets (${settings.provider}):`);
            log.list(containers.length ? containers : ['none']);
        }
        return containers;
    }

    static async list(organisation, appName) {
        const orgAndApp = await orgAndAppQuest(false, { organisation, appName });
        const data = getBucketData(orgAndApp);
        const names = Object.keys(data.buckets || {});
        if (args.json) return log.json({ provider: data.provider || null, buckets: names });
        if (!names.length) return log.warn(`No buckets loaded - run ${color.cyan('foctl buckets load')}`);
        log.title(`Buckets${data.provider ? ` (${data.provider})` : ''}:`);
        log.list(names);
    }

    // foctl buckets view [org app] [--bucket name] [--prefix path]
    static async view(organisation, appName) {
        const orgAndApp = await orgAndAppQuest(false, { organisation, appName });
        const container = await pickBucket(orgAndApp, args.bucket);
        const prefix = normalisePrefix(args.prefix);
        const { objects = [] } = await storage(orgAndApp, '/objects/list', { container, prefix: prefix ? `${prefix}/` : '' });
        const files = objects.filter(o => !o.key.endsWith('/'));
        if (args.json) return log.json(files);
        const total = files.reduce((sum, o) => sum + (parseInt(o.size) || 0), 0);
        log.title(`${container}/${prefix} - ${files.length} file(s), ${utils.sizeConversion(total)}`);
        log.plain(files.map(o => `  ${o.key}  ${color.gray(utils.sizeConversion(parseInt(o.size) || 0))}`).join('\n'));
    }

    // foctl buckets upload [org app] --dir dist --bucket name [--prefix path] [--private] [--prune] [--yes]
    static async upload(organisation, appName) {
        const orgAndApp = await orgAndAppQuest(false, { organisation, appName });
        const container = await pickBucket(orgAndApp, args.bucket);
        let dir = flag('dir', null);
        let prefix = args.prefix;
        if (!dir || prefix === undefined) {
            const answers = await prompt([
                { type: 'input', name: 'dir', default: dir || 'dist', message: 'Source folder', when: !dir },
                { type: 'input', name: 'prefix', default: '', message: 'Destination path in the bucket (blank = root)', when: prefix === undefined }
            ]);
            dir = dir || answers.dir;
            prefix = prefix === undefined ? answers.prefix : prefix;
        }
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`Source folder not found: ${dir}`);

        prefix = normalisePrefix(prefix);
        const opts = uploadOptions();
        const result = await uploadAll(apiTransport(orgAndApp, container, opts.private ? 'private' : 'public'), { dir, prefix, opts });
        const ok = report(result);
        if (ok && opts.prune) await prune(apiPruneOps(orgAndApp, container), container, prefix, result.uploaded.concat(result.unchanged, result.planned || []), !!args.yes, opts.dryRun);
        if (args.json) log.json(result);
    }

    // foctl buckets init [project] [--direct] [--bucket] [--gzip] [--prune] [--exclude] [--yes] - creates or updates fo.deploy.json
    // for a jeli.json project before any deploy; every question can be answered by its flag
    static async init(projectArg) {
        const configPath = path.resolve(flag('config', 'jeli.json'));
        if (!fs.existsSync(configPath)) throw new Error(`jeli.json not found at ${configPath} - run from the project root or pass --config`);
        const jeliConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const projects = Object.keys(jeliConfig.projects || {});
        const root = path.dirname(configPath);
        let project = projectArg || args.project;
        if (!project) ({ project } = await prompt({ type: 'list', name: 'project', message: 'Project', choices: projects, default: jeliConfig.default }));
        if (!projects.includes(project)) throw new Error(`${project} is not a jeli.json project (${projects.join(', ')})`);
        const current = loadDeployConfig(root, project);
        const repo = path.basename(root);

        const questions = [
            { type: 'confirm', name: 'direct', default: !!current.direct, message: `Deploy straight to the bucket with local keys (~/.foctl/secrets/${repo}/deploy.env)? No = through the app's storage connection` },
            { type: 'input', name: 'bucket', default: current.bucket || '', message: 'Bucket (blank: ask on the first deploy)' },
            { type: 'confirm', name: 'gzip', default: !!current.gzip, message: 'Store text files gzip-compressed?' },
            { type: 'confirm', name: 'prune', default: !!current.prune, message: 'Delete files from the bucket that are no longer in the build?' },
            { type: 'input', name: 'exclude', default: listOf(current.exclude).join(',') || '*.map', message: 'Leave out (comma-separated, gitignore-style)' },
            { type: 'confirm', name: 'longCache', default: !(current.cache && current.cache['assets/**']), message: 'Cache assets/** for a year (immutable)?' }
        ];
        // these are settings, not confirmations: --yes takes each one's default (a flag still answers it)
        const bool = value => !['false', '0', 'no', false, 0].includes(typeof value === 'string' ? value.toLowerCase() : value);
        const answers = args.yes
            ? Object.fromEntries(questions.map(q => [q.name, args[q.name] === undefined ? q.default : (q.type === 'confirm' ? bool(args[q.name]) : String(args[q.name]))]))
            : await prompt(questions);
        const settings = { direct: !!answers.direct, gzip: !!answers.gzip, prune: !!answers.prune, exclude: listOf(answers.exclude) };
        if (answers.bucket) settings.bucket = String(answers.bucket);
        if (answers.longCache) settings.cache = { 'assets/**': 'public, max-age=31536000, immutable' };
        const saved = saveDeployConfig(root, project, settings);
        log.success(`Saved ${project} in ${saved.file}`);
        log.plain(JSON.stringify(saved.settings, null, 2));
        if (saved.settings.direct && !defaultDeployEnvFile(root, project)) {
            log.warn(`Direct deploys need ~/.foctl/secrets/${repo}/deploy.env (S3_BUCKET_ENDPOINT, S3_BUCKET_REGION, S3_BUCKET_KEY, S3_BUCKET_SECRET, S3_BUCKET_NAME, DIGITAL_OCEAN_TOKEN), owner-only`);
        }
    }

    // foctl buckets deploy [org app] --project <name> [--bucket name] [--configuration production] [--skip-build] [--prune] [--no-purge] [--cdn DO] [--yes]
    // foctl buckets deploy <project> --env <file> (or --direct with env vars): no org/app, straight to the bucket
    // builds a jeli.json project and uploads its output to the path its production assetURL/baseHref serves from
    static async deploy(organisation, appName, projectArg) {
        const configPath = path.resolve(flag('config', 'jeli.json'));
        if (!fs.existsSync(configPath)) throw new Error(`jeli.json not found at ${configPath} - run from the project root or pass --config`);
        const jeliConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const projects = Object.keys(jeliConfig.projects || {});
        // "deploy <project>" (no org/app) is accepted as well as "deploy <org> <app> [project]"
        if (organisation && projects.includes(organisation) && !utils.foJson.get()[organisation]) {
            projectArg = organisation;
            organisation = appName = undefined;
        }
        if (organisation && !projects.includes(organisation) && !utils.foJson.get()[organisation]) {
            throw new Error(`${organisation} is neither a jeli.json project (${projects.join(', ')}) nor a loaded organisation - usage: foctl buckets deploy <project> --env <file> | <org> <app> [project]`);
        }
        const project = flag('project', projectArg || jeliConfig.default);
        const configuration = flag('configuration', 'production');
        const target = projectTarget(jeliConfig, project, configuration);
        const root = path.dirname(configPath);
        if (args.save) {
            const settings = deploySettingsFromFlags(args);
            if (Object.keys(settings).length) log.success(`Saved ${Object.keys(settings).join(', ')} for ${project} in ${saveDeployConfig(root, project, settings).file}`);
            else log.warn('--save: no deploy flags to record');
        }
        const deployConfig = loadDeployConfig(root, project);
        const opts = uploadOptions(deployConfig);

        let prefix = args.prefix !== undefined ? normalisePrefix(args.prefix) : target.prefix;
        if (prefix === null) {
            throw new Error(`${project} has no absolute assetURL/baseHref in its ${configuration} configuration - pass --prefix <path in bucket>`);
        }

        // where the files go: the app's storage connection (API), or straight to the bucket with local credentials
        let orgAndApp = null;
        let s3 = null;
        let direct = null;
        let container;
        // --env <file>, --direct, or "direct": true in fo.deploy.json upload straight to the bucket; otherwise via the app's storage.
        // Without --env, a direct deploy reads ~/.foctl/secrets/<repo>/deploy[.<project>].env when it exists
        if (args.direct || envFileArg() || deployConfig.direct) {
            const file = envFileArg() || defaultDeployEnvFile(root, project);
            direct = loadDirectConfig(file);
            if (!direct.S3_BUCKET_KEY || !direct.S3_BUCKET_SECRET) {
                const repo = path.basename(path.resolve(root));
                throw new Error(`No bucket credentials for a direct deploy: pass --env <file>, set S3_BUCKET_KEY/S3_BUCKET_SECRET, or put them in ${utils.getConfigPath('secrets', repo, 'deploy.env')} (or deploy.${project}.env)`);
            }
            container = flag('bucket', deployConfig.bucket || direct.S3_BUCKET_NAME);
            s3 = new S3Direct({
                endpoint: direct.S3_BUCKET_ENDPOINT, region: direct.S3_BUCKET_REGION, key: direct.S3_BUCKET_KEY,
                secret: direct.S3_BUCKET_SECRET, bucket: container, pathStyle: String(direct.S3_BUCKET_PATH_STYLE) === 'true'
            });
        } else {
            orgAndApp = await orgAndAppQuest(false, { organisation, appName });
            // which bucket a CDN host serves is remembered per app, so deploys after the first need no prompt
            const cdnBuckets = getBucketData(orgAndApp).cdnBuckets || {};
            container = await pickBucket(orgAndApp, args.bucket || deployConfig.bucket || (target.host && cdnBuckets[target.host]));
            if (target.host && cdnBuckets[target.host] !== container) {
                saveBucketData(orgAndApp, { cdnBuckets: Object.assign({}, cdnBuckets, { [target.host]: container }) });
            }
        }

        log.title(`Deploying ${project} (${configuration})`);
        log.list([
            `served from: ${target.url || '(no URL in config)'}`,
            `bucket:      ${container}`,
            `path:        ${prefix || '(bucket root)'}`,
            `output:      ${target.folder}`
        ]);

        if (!args['skip-build']) {
            log.info(`Building ${project}...`);
            // jeli build empties the output folder first, so only this project's files are uploaded
            execFileSync('npx', ['jeli', 'build', project, `--configuration=${configuration}`], { cwd: root, stdio: 'inherit' });
        }

        const dir = path.resolve(root, target.folder);
        if (!fs.existsSync(dir)) throw new Error(`Build output not found: ${dir}`);
        if (!args.yes && !opts.dryRun) {
            const { ok } = await prompt({ type: 'confirm', name: 'ok', default: true, message: `Upload ${dir} to ${container}/${prefix}?` });
            if (!ok) return log.info('Deploy cancelled');
        }

        const transport = direct
            ? directTransport(s3, (opts.private || String(direct.S3_BUCKET_NO_ACL) === 'true') ? null : 'public-read')
            : apiTransport(orgAndApp, container, opts.private ? 'private' : 'public');
        const result = await uploadAll(transport, { dir, prefix, opts });
        const ok = report(result);
        const keep = result.uploaded.concat(result.unchanged, result.planned || []);
        if (ok && opts.prune) await prune(direct ? directPruneOps(s3, opts.concurrency) : apiPruneOps(orgAndApp, container), container, prefix, keep, !!args.yes, opts.dryRun);
        // nothing changed in the bucket -> nothing to purge
        if (ok && target.host && opts.purge && !opts.dryRun && result.uploaded.length) {
            if (direct) await purgeDirect(direct, target.host, prefix);
            else await purgeCdn(orgAndApp, target.host, prefix);
        }
        if (opts.dryRun) log.info('Dry run - nothing was uploaded, deleted or purged');
        else if (ok && target.url && prefix === target.prefix) log.success(`Live at ${target.url}`);
        if (args.json) log.json(Object.assign({ project, bucket: container, prefix, url: target.url || null }, result));
    }
}

// actions resolve as promises; surface failures as an error + non-zero exit instead of an unhandled rejection
for (const name of ['connect', 'load', 'list', 'view', 'upload', 'deploy']) {
    const fn = Buckets[name];
    Buckets[name] = (...params) => fn.apply(Buckets, params).catch(err => {
        log.progressEnd && log.progressEnd();
        log.error((err && err.message) || err);
        process.exitCode = 1;
    });
}

// pure helpers for tests; an object (not a function), so the dispatcher never treats it as a command
Object.defineProperty(Buckets, 'internals', {
    value: { globToRegex, cacheControlFor, projectTarget, normalisePrefix, joinKey, parseCacheFlags, listOf, setExcludes, isExcluded, uploadOptions, loadDeployConfig, defaultDeployEnvFile, deploySettingsFromFlags, saveDeployConfig }
});

module.exports = Buckets;
