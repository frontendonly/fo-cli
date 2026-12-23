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

const MAX_CORE_ENTRIES = 5000;
const sizeOf = bytes => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.ceil((bytes || 0) / 1024)} KB`;
const entryMs = entry => {
    const t = entry && entry.time;
    if (typeof t === 'number') return t > 1e12 ? t : t * 1000;
    // the core writes UTC times without a zone
    const s = String(t || '').replace(' ', 'T');
    const parsed = Date.parse(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z');
    return Number.isNaN(parsed) ? 0 : parsed;
};
const entryKey = entry => JSON.stringify(entry);
const LEVEL_COLORS = { ERROR: 'red', CRITICAL: 'red', WARN: 'yellow' };
const formatCore = entry => {
    if (!entry || typeof entry !== 'object') return String(entry);
    const { time, level, message, correlationId, context, ...rest } = entry;
    const text = Array.isArray(message) ? message.join(' ') : (typeof message === 'string' ? message : JSON.stringify(message !== undefined ? message : rest));
    const extra = context && (Array.isArray(context) ? context.length : Object.keys(context).length) ? ` ${color.gray(JSON.stringify(context))}` : '';
    const lvl = level ? (color[LEVEL_COLORS[level]] || (v => v))(String(level).padEnd(5)) + ' ' : '';
    return `${color.gray(time || '')} ${lvl}${text}${extra}`;
};

class Logs {
    static withInstance = {
        skip: ['core'],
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

    // foctl logs core [log] [--list] [--since 2h] [--search text] [--level error,warn | --errors] [--limit 100] [--all] [--follow|-f] [--json]
    // the core's own logs (console admins with manage:core, signed in with "foctl node login"); log defaults to core
    static async core(name) {
        const idp = require('../idp');
        const args = env.args;
        if (args.list) {
            const logs = (unwrap(await idp.request('GET', '/v2/core-logs')) || {}).logs || [];
            if (args.json) return log.json(logs);
            return log.table(['Log', 'Size', 'Changed'], logs.map(l => [l.name, sizeOf(l.size), l.modified ? new Date(l.modified * 1000).toLocaleString() : '-']));
        }
        const query = {
            log: name ? String(name) : (args.log !== undefined ? String(args.log) : 'core'),
            from: args.since !== undefined ? sinceSeconds(args.since) * 1000 : undefined,
            content: args.search !== undefined ? String(args.search) : undefined,
            level: args.errors ? 'ERROR,CRITICAL' : (args.level !== undefined ? String(args.level) : undefined),
            itemsPerPage: Math.min(500, args.limit !== undefined ? Number(args.limit) : 100)
        };
        const follow = !!(args.follow || args.f);
        const print = entries => entries.forEach(entry => args.json ? console.log(JSON.stringify(entry)) : log.plain(formatCore(entry)));
        const fetchPage = async lastIndex => unwrap(await idp.request('GET', '/v2/core-logs/entries', Object.assign({}, query, { lastIndex }))) || {};

        let res = await fetchPage(-1);
        const entries = [...(res.contents || [])];
        while (args.all && res.more && entries.length < MAX_CORE_ENTRIES) {
            res = await fetchPage(res.lastIndex);
            entries.push(...(res.contents || []));
        }
        if (args.json && !follow) return log.json(entries);
        // newest first from the server; oldest first reads like a log
        print(entries.slice().reverse());
        if (!entries.length && !follow) log.info(`No entries in ${query.log} for this filter (widen it with --since 1d, or list logs with --list)`);
        if (!follow) {
            if (res.more && !args.all) log.info('More entries are older than these - pass --all or a larger --limit');
            return;
        }

        log.info('Following new entries (Ctrl-C to stop)...');
        const seen = new Set(entries.map(entryKey));
        let since = entries.length ? entryMs(entries[0]) : Date.now();
        const interval = Math.max(1, Number(args.interval) || 3) * 1000;
        for (;;) {
            await sleep(interval);
            try {
                const fresh = ((unwrap(await idp.request('GET', '/v2/core-logs/entries', Object.assign({}, query, { from: since || undefined, lastIndex: -1 }))) || {}).contents || [])
                    .filter(entry => !seen.has(entryKey(entry)));
                fresh.forEach(entry => seen.add(entryKey(entry)));
                if (fresh.length) since = Math.max(since, entryMs(fresh[0]));
                print(fresh.reverse());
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
