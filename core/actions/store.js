const httpClient = require('../http');
const env = require('../env');
const { prompt } = require('../prompt');
const { log, color } = require('../ui');

// Store purchase notifications (renewals, cancellations, refunds) sent to the server of the --to target.
const STORES = ['googleplay', 'appstore'];
const CHANNELS = ['live', 'test'];
const unwrap = res => (res && res.result !== undefined ? res.result : res);

// the public URL the store pushes to: the same host this command talks to
function baseUrl(orgAndApp) {
    const host = orgAndApp.env ? `https://${orgAndApp.env}/api` : env.config.apiHost;
    return /^https:\/\//.test(String(host || '')) ? String(host).replace(/\/+$/, '') : undefined;
}

function stores() {
    if (env.args.store === undefined) return STORES;
    const store = String(env.args.store);
    if (!STORES.includes(store)) throw new Error(`--store must be ${STORES.join(' or ')}`);
    return [store];
}

function channel() {
    const value = String(env.args.channel || '');
    if (!CHANNELS.includes(value)) throw new Error(`Pass --channel ${CHANNELS.join('|')} (test = Google Play licence testers, App Store sandbox)`);
    return value;
}

const yes = flag => (flag ? color.green('yes') : color.red('no'));
const target = status => status.webhook || color.yellow(status.webhookError || 'no public https address');

function printGoogle(status) {
    log.info(`Google Play -> ${target(status)}`);
    log.table(['Channel', 'Topic', 'Exists', 'Google can publish', 'This server subscribed'],
        CHANNELS.map(c => [c, status.channels[c].topic, yes(status.channels[c].exists), yes(status.channels[c].publisher), yes(status.channels[c].current)]));
    log.info('Play Console > Monetise with Play > Monetisation setup > Real-time developer notifications: topic = the live topic; '
        + 'under licence test purchases, the test topic.');
}

function printApple(status) {
    log.info(`App Store -> ${target(status)}`);
    log.table(['Channel', 'URL', 'Version', 'Points here'],
        CHANNELS.map(c => [c === 'live' ? 'live (production)' : 'test (sandbox)', status.channels[c].url || color.gray('(none)'), status.channels[c].version || '-', yes(status.channels[c].current)]));
}

async function each(list, run) {
    const results = {};
    for (const store of list) {
        try {
            results[store] = unwrap(await run(store));
        } catch (err) {
            results[store] = { error: (err && err.message) || String(err) };
        }
    }
    return results;
}

function report(results) {
    if (env.args.json) return log.json(results);
    for (const [store, result] of Object.entries(results)) {
        if (result.error) log.warn(`${store}: ${result.error}`);
        else if (result.channels && store === 'googleplay') printGoogle(result);
        else if (result.channels) printApple(result);
        else log.success(`${store} ${result.channel}: ${result.enabled ? 'on' : 'off'}${result.current === false && result.enabled ? ' (not confirmed)' : ''}`);
    }
}

class Store {
    static withInstance = {
        skip: [],
        action: { status: false, setup: false, off: false }
    };

    // foctl store status <org> <app> [--store googleplay|appstore] [--json] --to <target>
    static async status(orgAndApp) {
        const query = { baseUrl: baseUrl(orgAndApp) };
        report(await each(stores(), store => httpClient('GET', `/v2/payment/${store}/notifications`, query, orgAndApp)));
    }

    // foctl store setup <org> <app> --channel live|test [--store googleplay|appstore] --to <target>
    static async setup(orgAndApp) {
        const body = { channel: channel(), enabled: true, baseUrl: baseUrl(orgAndApp) };
        report(await each(stores(), store => httpClient('PUT', `/v2/payment/${store}/notifications`, body, orgAndApp)));
        if (!env.args.json) log.info('Run "foctl store status" to see the topics for Play Console.');
    }

    // foctl store off <org> <app> --channel live|test [--store googleplay|appstore] --to <target>
    static async off(orgAndApp) {
        const body = { channel: channel(), enabled: false, baseUrl: baseUrl(orgAndApp) };
        const list = stores();
        const { ok } = await prompt({ type: 'confirm', name: 'ok', default: false, message: `Stop ${body.channel} ${list.join(' and ')} notifications to this server for ${orgAndApp.appName}?` });
        if (!ok) return log.info('Nothing changed');
        report(await each(list, store => httpClient('PUT', `/v2/payment/${store}/notifications`, body, orgAndApp)));
    }
}

module.exports = Store;
