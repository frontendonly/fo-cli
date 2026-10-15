const fs = require('fs');
const path = require('path');
const httpClient = require('../http');
const utils = require('../utils');
const { prompt } = require('../prompt');
const { args } = require('../env');
const { log, color } = require('../ui');
const { parseVarsFile } = require('../envfile');

// App variables (Manager -> Variables): the user-defined KEY=value list. Secrets are write-only - the API never
// returns their values, a blank value keeps the stored one, and each variable's secret flag is always sent back
// so saving never turns a secret into a plain variable.
const unwrap = res => (res && res.result !== undefined ? res.result : res);
const KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

async function current(orgAndApp) {
    const view = unwrap(await httpClient('GET', '/application/variables', {}, orgAndApp)) || {};
    return (view.userDefined || []).map(v => ({ key: v.key, type: Number(v.type) || 0, value: v.type == 1 ? '' : (v.value ?? '') }));
}

// the API replaces the whole list, so every save sends all of it
function save(orgAndApp, list) {
    return httpClient('PUT', '/application/variables/add', { userDefined: list.map(v => ({ key: v.key, type: v.type, value: v.value })) }, orgAndApp);
}

function parseAssignments(items) {
    return items.map(item => {
        const at = String(item).indexOf('=');
        if (at < 1) throw new Error(`Expected KEY=value, got ${item}`);
        const key = String(item).slice(0, at).trim();
        if (!KEY.test(key)) throw new Error(`Invalid variable name: ${key}`);
        return { key, value: String(item).slice(at + 1) };
    });
}


const secretList = () => new Set([].concat(args.secret || []).flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean));
const defaultFile = orgAndApp => utils.getPath(utils.safeSegment(orgAndApp.organisation), utils.safeSegment(orgAndApp.appName), 'vars.env');

class Vars {
    static withInstance = {
        skip: [],
        action: { list: false, set: false, rm: false, pull: false, push: false }
    };

    // foctl vars list <org> <app> [--json]
    static async list(orgAndApp) {
        const list = await current(orgAndApp);
        if (args.json) return log.json(list.map(v => ({ key: v.key, secret: v.type === 1, value: v.type === 1 ? null : v.value })));
        if (!list.length) return log.warn('No variables set');
        log.table(['Key', 'Value'], list.map(v => [v.key, v.type === 1 ? color.gray('(secret)') : v.value]));
    }

    // foctl vars set <org> <app> KEY=value [KEY=value...] [--secret KEY,KEY]
    static async set(orgAndApp, ...assignments) {
        if (!assignments.length) throw new Error('Nothing to set - pass KEY=value pairs');
        const secrets = secretList();
        const list = await current(orgAndApp);
        for (const { key, value } of parseAssignments(assignments)) {
            const existing = list.find(v => v.key === key);
            const type = secrets.has(key) ? 1 : (existing ? existing.type : 0);
            if (existing) Object.assign(existing, { value, type });
            else list.push({ key, value, type });
        }
        await save(orgAndApp, list);
        log.success(`Saved ${assignments.length} variable(s)`);
    }

    // foctl vars rm <org> <app> KEY [KEY...]
    static async rm(orgAndApp, ...keys) {
        if (!keys.length) throw new Error('Pass the variable name(s) to remove');
        const list = await current(orgAndApp);
        const missing = keys.filter(k => !list.some(v => v.key === k));
        if (missing.length) throw new Error(`Not set: ${missing.join(', ')}`);
        const { ok } = await prompt({ type: 'confirm', name: 'ok', default: false, message: `Remove ${keys.join(', ')} from ${orgAndApp.appName}?` });
        if (!ok) return log.info('Nothing removed');
        await save(orgAndApp, list.filter(v => !keys.includes(v.key)));
        log.success(`Removed ${keys.join(', ')}`);
    }

    // foctl vars pull <org> <app> [--file path]: plain values written out; secrets as "KEY=  # secret" (blank keeps them)
    static async pull(orgAndApp) {
        const list = await current(orgAndApp);
        const file = path.resolve(args.file ? String(args.file) : defaultFile(orgAndApp));
        const body = [`# ${orgAndApp.organisation}/${orgAndApp.appName} variables - pulled ${new Date().toISOString()}`,
            '# Secrets are never downloaded: leave them blank to keep the stored value, or fill one in to replace it.']
            .concat(list.map(v => v.type === 1 ? `${v.key}=  # secret` : `${v.key}=${/[\s#'"]/.test(v.value) ? JSON.stringify(v.value) : v.value}`))
            .join('\n') + '\n';
        utils.writePrivate(file, body);
        log.success(`Wrote ${list.length} variable(s) to ${file}`);
    }

    // foctl vars push <org> <app> [--file path] [--secret KEY,KEY] [--prune]: variables missing from the file are kept
    // unless --prune
    static async push(orgAndApp) {
        const file = path.resolve(args.file ? String(args.file) : defaultFile(orgAndApp));
        if (!fs.existsSync(file)) throw new Error(`Variables file not found: ${file} (run "foctl vars pull" first, or pass --file)`);
        const entries = parseVarsFile(fs.readFileSync(file, 'utf8'));
        const secrets = secretList();
        const list = await current(orgAndApp);
        const fileKeys = new Set(entries.map(e => e.key));
        const removed = args.prune ? list.filter(v => !fileKeys.has(v.key)) : [];

        const next = list.filter(v => !removed.includes(v));
        for (const entry of entries) {
            const existing = next.find(v => v.key === entry.key);
            const type = (entry.secret || secrets.has(entry.key)) ? 1 : (existing ? existing.type : 0);
            if (existing) Object.assign(existing, { value: entry.value, type });
            else next.push({ key: entry.key, value: entry.value, type });
        }

        if (removed.length) {
            const { ok } = await prompt({ type: 'confirm', name: 'ok', default: false, message: `Remove ${removed.map(v => v.key).join(', ')} (not in the file)?` });
            if (!ok) return log.info('Nothing pushed');
        }
        await save(orgAndApp, next);
        log.success(`Pushed ${entries.length} variable(s)${removed.length ? `, removed ${removed.length}` : ''}`);
    }
}

module.exports = Vars;
