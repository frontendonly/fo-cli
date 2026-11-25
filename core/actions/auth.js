// foctl auth set|show|rm - the sign-in files login reads without --auth: ~/.foctl/auth.<env>.env, else ~/.foctl/auth.env
const fs = require('fs');
const path = require('path');
const env = require('../env');
const utils = require('../utils');
const { prompt } = require('../prompt');
const { log } = require('../ui');
const { parseEnvFile } = require('../envfile');

const args = env.args;

// --shared: auth.env (every environment without its own file); --env <name>: that environment's; default: this run's
// environment (fo.project.json target with --to, else the config's default)
const fileFor = () => {
    if (args.shared) return { file: utils.getConfigPath('auth.env'), label: 'every environment without its own file' };
    const name = typeof args.env === 'string' ? args.env : env.env;
    if (!/^[\w-]+$/.test(String(name))) throw new Error(`Invalid environment name: ${name}`);
    return { file: utils.getConfigPath(`auth.${name}.env`), label: `environment "${name}"`, name };
};

const read = file => (fs.existsSync(file) ? parseEnvFile(fs.readFileSync(file, 'utf8')) : null);

// a value the env-file parser reads back exactly: quoted with a quote it doesn't end in; no newlines
const quote = value => {
    const text = String(value);
    if (/[\r\n]/.test(text)) throw new Error('Values cannot contain line breaks');
    return text.includes('"') ? `'${text}'` : `"${text}"`;
};

const format = values => Object.entries(values).filter(([, v]) => v !== undefined && v !== '')
    .map(([key, value]) => `${key}=${quote(value)}`).join('\n') + '\n';

class Auth {
    // foctl auth set [--env <name> | --to <target> | --shared] [--email you@x.com] - asks for the password (hidden);
    // FOCTL_PASSWORD answers it in scripts. Keeps the other values in the file.
    static async set() {
        const { file, label, name } = fileFor();
        const current = read(file) || {};
        const answers = await prompt([
            // without a terminal the saved email is kept
            { type: 'input', name: 'email', message: 'Email', default: current.FOCTL_EMAIL, when: !args.email && (process.stdin.isTTY || !current.FOCTL_EMAIL) },
            { type: 'password', name: 'password', message: 'Password', mask: '*', when: !process.env.FOCTL_PASSWORD }
        ]);
        const email = String(args.email || answers.email || current.FOCTL_EMAIL || '').trim();
        const password = process.env.FOCTL_PASSWORD || answers.password;
        if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error('A valid email is needed');
        if (!password) throw new Error('A password is needed');
        utils.writePrivate(file, format(Object.assign({}, current, { FOCTL_EMAIL: email, FOCTL_PASSWORD: password })));
        log.success(`Saved ${file} (${label}), owner-only`);
        if (!name || name === env.env) log.info(`Sign in with it: foctl login${args.to ? ` --to ${args.to}` : ''} --remember-device`);
        else log.info(`Sign in with it from a project whose target uses "${name}" (foctl login --to <target>), or switch environments first: foctl config set --env.default=${name}`);
    }

    // foctl auth show - which file each environment signs in with, and its email (never the password)
    static async show() {
        const config = utils.readFile(utils.getConfigPath('.env'), true) || {};
        const names = Object.keys(config).filter(key => key !== 'default' && config[key] && typeof config[key] === 'object');
        const shared = read(utils.getConfigPath('auth.env'));
        const rows = names.map(name => {
            const own = read(utils.getConfigPath(`auth.${name}.env`));
            const used = own || shared;
            const source = own ? `auth.${name}.env` : (shared ? 'auth.env' : 'none - login asks');
            return { environment: name, file: source, email: (used && used.FOCTL_EMAIL) || '' };
        });
        if (args.json) return log.json(rows);
        rows.forEach(row => log.plain(`${row.environment.padEnd(12)} ${row.file.padEnd(20)} ${row.email}`));
    }

    // foctl auth rm [--env <name> | --to <target> | --shared] [--yes]
    static async rm() {
        const { file, label } = fileFor();
        if (!fs.existsSync(file)) return log.warn(`No ${path.basename(file)} to remove`);
        if (!args.yes) {
            const { ok } = await prompt({ type: 'confirm', name: 'ok', default: false, message: `Remove ${file} (${label})?` });
            if (!ok) return;
        }
        fs.rmSync(file);
        log.success(`Removed ${file}`);
    }
}

module.exports = Auth;
module.exports.format = format;
