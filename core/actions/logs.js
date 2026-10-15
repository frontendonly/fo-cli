const httpClient = require('../http');
const { prompt } = require('../prompt');
const env = require('../env');
const { log, color } = require('../ui');
const logApi = '/application/logs';

const unwrap = res => (res && res.result !== undefined ? res.result : res);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// --since 15m | 2h | 1d | <unix seconds>; the API's own default is the last 30 minutes
function sinceSeconds(value) {
    if (value === undefined) return undefined;
    const m = String(value).match(/^(\d+)\s*([smhd])$/i);
    if (m) return Math.floor(Date.now() / 1000) - Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase()];
    if (/^\d+$/.test(String(value))) return Number(value);
    throw new Error(`--since takes a duration like 15m, 2h or 1d (got ${value})`);
}

const format = entry => {
    if (!entry || typeof entry !== 'object') return String(entry);
    const time = entry.time ? new Date(entry.time * (entry.time > 1e12 ? 1 : 1000)).toISOString().replace('T', ' ').slice(0, 19) : '';
    const { time: _t, ...rest } = entry;
    return `${color.gray(time)} ${typeof rest.message === 'string' ? rest.message : JSON.stringify(rest)}`;
};

class Logs {
    static withInstance = {
        skip: [],
        action: {
            get: false,
            clear: false
        }
    };

    // foctl logs get <org> <app> [--since 15m] [--search text] [--limit 50] [--follow|-f] [--json]
    static async get(orgAndApp) {
        const args = env.args;
        const follow = !!(args.follow || args.f);
        const query = {
            from: sinceSeconds(args.since),
            content: args.search !== undefined ? String(args.search) : undefined,
            itemsPerPage: args.limit !== undefined ? Number(args.limit) : undefined
        };
        let lastIndex = -1;
        const page = async () => {
            const res = unwrap(await httpClient('GET', logApi, Object.assign({}, query, { lastIndex }), orgAndApp)) || {};
            const contents = res.contents || [];
            if (res.lastIndex !== undefined && res.lastIndex !== null) lastIndex = res.lastIndex;
            return contents;
        };

        const first = await page();
        if (args.json && !follow) return log.json(first);
        first.forEach(entry => args.json ? console.log(JSON.stringify(entry)) : log.plain(format(entry)));
        if (!follow) {
            if (!first.length) log.info('No log entries in this window (widen it with --since 2h)');
            return;
        }

        log.info('Following new entries (Ctrl-C to stop)...');
        const interval = Math.max(1, Number(args.interval) || 3) * 1000;
        for (;;) {
            await sleep(interval);
            try {
                (await page()).forEach(entry => args.json ? console.log(JSON.stringify(entry)) : log.plain(format(entry)));
            } catch (err) {
                log.warn(`Fetching logs failed, retrying: ${err.message || err}`);
            }
        }
    }

    // foctl logs clear <org> <app> [--yes]
    static async clear(orgAndApp) {
        const { ok } = await prompt({ type: 'confirm', name: 'ok', default: false, message: `Clear all logs for ${orgAndApp.appName}?` });
        if (!ok) return log.info('Logs kept');
        await httpClient('DELETE', logApi, {}, orgAndApp);
        log.success('Logs cleared');
    }
}

module.exports = Logs;
