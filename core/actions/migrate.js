// foctl migrate [--dry-run] [--keep] - moves this repo's .focli folder into ~/.foctl:
//   .env (environments) merged into ~/.foctl/.env, data (fo.json, <org>/<app>/...) into ~/.foctl/<env>/,
//   other credential files (auth.env, deploy.env) into ~/.foctl/secrets/<repo>/; stale .session files are dropped
const fs = require('fs');
const path = require('path');
const env = require('../env');
const utils = require('../utils');
const { log } = require('../ui');

const SKIP = ['.session', '.DS_Store'];

const plan = (legacy, home, repoName) => {
    const legacyEnv = utils.readFile(path.join(legacy, '.env'), true) || {};
    const envName = legacyEnv.default || 'prod';
    const homeEnv = utils.readFile(path.join(home, '.env'), true) || {};
    const mergedEnv = Object.assign({}, legacyEnv, homeEnv, { default: homeEnv.default || legacyEnv.default || 'prod' });
    const conflicts = Object.keys(legacyEnv).filter(key => key !== 'default' && homeEnv[key] && JSON.stringify(homeEnv[key]) !== JSON.stringify(legacyEnv[key]));

    const moves = [];
    fs.readdirSync(legacy).filter(name => !SKIP.includes(name) && name !== '.env').forEach(name => {
        const from = path.join(legacy, name);
        // sign-in files go where fo-cli looks for them (~/.foctl/auth[.<env>].env); other credentials stay per repo
        if (/^auth(\.[\w-]+)?\.env$/.test(name)) moves.push({ from, to: path.join(home, name), kind: 'sign-in' });
        else if (/\.env$/.test(name)) moves.push({ from, to: path.join(home, 'secrets', repoName, name), kind: 'credentials' });
        else if (name === 'fo.json') moves.push({ from, to: path.join(home, envName, 'fo.json'), kind: 'mirror' });
        else moves.push({ from, to: path.join(home, envName, name), kind: 'data' });
    });
    return { envName, mergedEnv, conflicts, moves, dropped: SKIP.filter(name => fs.existsSync(path.join(legacy, name))) };
};

// copies a file or folder without overwriting what is already there; fo.json merges org by org
const copy = (from, to) => {
    if (fs.statSync(from).isDirectory()) {
        fs.mkdirSync(to, { recursive: true, mode: 0o700 });
        fs.readdirSync(from).forEach(name => copy(path.join(from, name), path.join(to, name)));
        return;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    if (path.basename(to) === 'fo.json' && fs.existsSync(to)) {
        const merged = Object.assign({}, JSON.parse(fs.readFileSync(from, 'utf-8') || '{}'), JSON.parse(fs.readFileSync(to, 'utf-8') || '{}'));
        fs.writeFileSync(to, JSON.stringify(merged, null, 3), { mode: 0o600 });
        return;
    }
    if (!fs.existsSync(to)) {
        fs.copyFileSync(from, to);
        if (/\.env$|session/.test(to)) fs.chmodSync(to, 0o600);
    }
};

module.exports = async () => {
    const args = env.args;
    const legacy = path.resolve(utils.folders.mode === 'home' ? utils.LEGACY_FOLDER : utils.folders.dataRoot);
    if (!fs.existsSync(legacy) || legacy === path.resolve(utils.HOME_ROOT) || legacy.startsWith(path.resolve(utils.HOME_ROOT) + path.sep)) {
        return log.success('Nothing to migrate: no fo-cli folder in this repo');
    }
    const home = utils.HOME_ROOT;
    const p = plan(legacy, home, path.basename(process.cwd()));

    log.title(`Move ${legacy} -> ${home}`);
    log.list([`Environments -> ${path.join(home, '.env')} (default stays "${p.mergedEnv.default}")`]
        .concat(p.moves.map(m => `${path.relative(process.cwd(), m.from)} -> ${m.to}${m.kind === 'credentials' ? '  (update any --env/--auth paths)' : ''}`))
        .concat(p.dropped.map(name => `${name}: dropped (sessions live in ~/.foctl/session)`)));
    p.conflicts.forEach(name => log.warn(`Environment "${name}" differs between the two; ~/.foctl/.env's version is kept`));
    if (args['dry-run']) return;

    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.chmodSync(home, 0o700);
    utils.writePrivate(path.join(home, '.env'), JSON.stringify(p.mergedEnv, null, 3));
    p.moves.forEach(m => copy(m.from, m.to));
    if (!args.keep) {
        fs.rmSync(legacy, { recursive: true, force: true });
        if (fs.existsSync('.focli-path')) fs.rmSync('.focli-path');
    }
    log.success(`Moved to ${home}${args.keep ? ' (old folder kept: --keep)' : ''}. Run foctl doctor to check.`);
};

module.exports.plan = plan;
