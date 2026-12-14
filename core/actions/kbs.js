const fs = require('fs');
const path = require('path');
// same IdP sign-in as foctl node (foctl node login); the core refuses app sessions here
const httpClient = require('../idp').request;
const { prompt } = require('../prompt');
const { args } = require('../env');
const { log, color } = require('../ui');

// The platform Key Broker Service (console admins with manage:core): the core's /v2/kbs routes. Values are never printed.
const unwrap = res => (res && res.result !== undefined ? res.result : res);
const when = t => t ? new Date(t * 1000).toLocaleString() : 'never';
const confirm = async message => (await prompt({ type: 'confirm', name: 'ok', default: false, message })).ok;
const PATH = /^[A-Za-z0-9._-]{1,64}\/[A-Za-z0-9._-]{1,64}\/[A-Za-z0-9._-]{1,64}$/;
const KINDS = ['resource', 'attestation'];
const MAX_BYTES = 262144;

const resourcePath = value => {
    if (!PATH.test(String(value || ''))) throw new Error('A resource path is <repository>/<type>/<tag> (letters, digits, . _ -)');
    return String(value);
};

const printSync = sync => {
    if (!sync) return log.plain('Last sync: never');
    const line = `Last sync: ${when(sync.at)} · ${sync.policies || 0} policies, ${sync.resources || 0} resources`;
    sync.ok ? log.plain(line) : log.warn(`${line} · failed`);
    [sync.error, ...(sync.errors || [])].filter(Boolean).forEach(e => log.plain(color.red(`  ${e}`)));
};

class Kbs {
    // foctl kbs status [--json]
    static async status() {
        const status = unwrap(await httpClient('GET', '/v2/kbs'));
        if (args.json) return log.json(status);
        if (!status.url) return log.warn('No KBS is deployed (KBS_URL is not set)');
        log.title(`KBS ${status.url} - ${status.healthy ? color.green('healthy') : color.red('unreachable')}`);
        const policies = Object.entries(status.policies || {});
        log.plain(`Policies: ${policies.length ? policies.map(([kind, p]) => `${kind} (${when(p.updatedAt)})`).join(', ') : 'KBS defaults'}`);
        policies.filter(([, p]) => p.allowsSample).forEach(([kind]) => log.warn(`The ${kind} policy lets in the sample attester - testing only, replace it before storing real secrets`));
        log.plain(`Resources: ${status.resources || 0}`);
        printSync(status.lastSync);
    }

    // foctl kbs resources [--json]
    static async resources() {
        const resources = (unwrap(await httpClient('GET', '/v2/kbs/resources'))).resources || [];
        if (args.json) return log.json(resources);
        if (!resources.length) return log.info('No resources stored');
        log.table(['Path', 'Size', 'Updated'], resources.map(r => [r.path, `${r.size} B`, when(r.updatedAt)]));
    }

    // foctl kbs set <repository/type/tag> [--file path] - without --file the value is asked for, hidden
    static async set(ref) {
        const target = resourcePath(ref);
        let value;
        if (args.file) value = fs.readFileSync(path.resolve(String(args.file)));
        else ({ value } = await prompt({ type: 'password', name: 'value', mask: '*', message: `Value for ${target}` }));
        value = Buffer.isBuffer(value) ? value : Buffer.from(String(value || ''), 'utf8');
        if (!value.length || value.length > MAX_BYTES) throw new Error(`A resource must be 1 byte to ${MAX_BYTES} bytes`);
        const saved = unwrap(await httpClient('PUT', `/v2/kbs/resources/${target}`, { value: value.toString('base64'), encoding: 'base64' }));
        if (args.json) return log.json(saved);
        saved.pushed
            ? log.success(`${saved.path} stored (${saved.size} B) and pushed to the KBS`)
            : log.warn(`${saved.path} stored (${saved.size} B) but the KBS did not take it - it is pushed again at the next sync (foctl kbs sync)`);
    }

    // foctl kbs rm <repository/type/tag>
    static async rm(ref) {
        const target = resourcePath(ref);
        if (!await confirm(`Delete ${target}? The KBS keeps serving it until it restarts.`)) return log.info('Nothing changed');
        const result = unwrap(await httpClient('DELETE', `/v2/kbs/resources/${target}`));
        if (args.json) return log.json(result);
        log.success(`${target} deleted - the KBS serves it until its next restart`);
    }

    // foctl kbs policy resource|attestation <file.rego>
    static async policy(kind, file) {
        if (!KINDS.includes(kind) || !file) throw new Error(`foctl kbs policy ${KINDS.join('|')} <file.rego>`);
        const rego = fs.readFileSync(path.resolve(String(file)), 'utf8');
        if (!rego.trim()) throw new Error(`${file} is empty`);
        if (!await confirm(`Replace the KBS ${kind} policy with ${path.basename(String(file))}?`)) return log.info('Nothing changed');
        const saved = unwrap(await httpClient('PUT', `/v2/kbs/policies/${kind}`, { rego }));
        if (args.json) return log.json(saved);
        saved.pushed
            ? log.success(`${kind} policy set and pushed to the KBS`)
            : log.warn(`${kind} policy stored but the KBS did not take it - it is pushed again at the next sync`);
        if (saved.allowsSample) log.warn(`This policy lets in the sample attester - testing only, replace it before storing real secrets`);
    }

    // foctl kbs sync
    static async sync() {
        const result = unwrap(await httpClient('POST', '/v2/kbs/sync'));
        if (args.json) return log.json(result);
        printSync(result);
    }
}

module.exports = Kbs;
