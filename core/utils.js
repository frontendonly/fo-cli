const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { log } = require('./ui');
const project = require('./project');
const sizes = ['B','KB', 'MB', 'GB', 'TB'];
const HOME_ROOT = path.join(os.homedir(), '.foctl');
const LEGACY_FOLDER = '.focli';

const expandHome = value => value.replace(/^~(?=$|[\\/])/, os.homedir());

// .focli-path (trimmed, ~ expanded) overrides everything: the folder holds .env and the data, flat, as before
const readOverride = () => {
    try {
        const raw = fs.readFileSync('.focli-path', 'utf-8').trim();
        return raw ? expandHome(raw) : null;
    } catch (e) {
        return null;
    }
};

// --env <configured name>, else fo.project.json's env, else the config's default, else prod (same order as env.js)
const resolveEnvName = configRoot => {
    const argv = require('minimist')(process.argv);
    let config = null;
    try { config = JSON.parse(fs.readFileSync(path.join(configRoot, '.env'), 'utf-8')); } catch (e) {}
    if (typeof argv.env === 'string' && argv.env !== 'default' && config && typeof config[argv.env] === 'object') return argv.env;
    try {
        const projectEnv = project.selectedEnv(project.read(), argv);
        if (projectEnv) return projectEnv;
    } catch (e) {}
    return (config && config.default) || 'prod';
};

// where config (.env) and data live: an override, a not-yet-migrated ./.focli, or ~/.foctl (config) + ~/.foctl/<env> (data)
const resolveFolders = () => {
    const override = readOverride();
    if (override) return { configRoot: override, dataRoot: override, mode: 'override' };
    if (fs.existsSync(path.join(LEGACY_FOLDER, '.env')) || fs.existsSync(path.join(LEGACY_FOLDER, 'fo.json'))) {
        return { configRoot: LEGACY_FOLDER, dataRoot: LEGACY_FOLDER, mode: 'legacy' };
    }
    return { configRoot: HOME_ROOT, dataRoot: path.join(HOME_ROOT, resolveEnvName(HOME_ROOT)), mode: 'home' };
};

const folders = resolveFolders();
let jeliFolderPath = folders.dataRoot;
fs.mkdirSync(jeliFolderPath, { recursive: true, mode: 0o700 });
if (folders.mode === 'home') {
    try { fs.chmodSync(HOME_ROOT, 0o700); fs.chmodSync(jeliFolderPath, 0o700); } catch (e) {}
}

exports.HOME_ROOT = HOME_ROOT;
exports.LEGACY_FOLDER = LEGACY_FOLDER;
exports.folders = folders;
exports.expandHome = expandHome;
exports.resolveFolders = resolveFolders;
exports.getConfigPath = (...args) => path.join.apply(path, [folders.configRoot].concat(args));

const foJsonPath = path.join(jeliFolderPath, 'fo.json');
exports.foJson = {
    get: () => {
        try {
            const data = fs.readFileSync(foJsonPath, 'utf-8');
            if (data) {
                return JSON.parse(data);
            }
        } catch (e) {}
        return {};
    },
    set: (value) => {
        if (value) {
            fs.writeFileSync(foJsonPath, JSON.stringify(value, null, 3));
        }
    }
}

exports.getPath = (...args) => path.join.apply(path, [jeliFolderPath].concat(args));

// Machine-wide, not project-local: used for state that should follow the user
// across every fo-cli project (e.g. the login session), not just this checkout.
exports.getHomePath = (...args) => path.join.apply(path, [os.homedir(), '.foctl'].concat(args));

exports.getFile = (filePath, toJSON = false) => {
    return this.readFile(this.getPath(filePath), toJSON);
};

exports.readFile = (filePath, toJSON = false) => {
    try {
        const file = fs.readFileSync(filePath, 'utf-8');
        return (toJSON ? JSON.parse(file) : file);
    } catch (e) {
        return null;
    }
}

exports.writeFile = (filePath, content, toJSON = false) => {
    const target = this.getPath(filePath);
    try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, (toJSON ? JSON.stringify(content, null, 3) : content));
    } catch (e){
        log.error(`Unable to write ${target}: ${e.message}`);
    }
}

// <org>/<app>/<folder...>/<name><ext> inside the fo-cli folder; org, app and name are validated (they come from server data)
exports.appFilePath = (orgAndApp, folder, name, ext = '') =>
    [this.safeSegment(orgAndApp.organisation), this.safeSegment(orgAndApp.appName), folder, this.safeSegment(String(name)) + ext].join('/');

// a single path segment from remote data or user input: no separators, no "." / "..", no NUL
exports.safeSegment = name => {
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
        throw new Error(`Refusing to use unsafe name in a path: ${JSON.stringify(name)}`);
    }
    return name;
};

// files holding tokens or keys: owner read/write only, folder owner-only
exports.writePrivate = (filePath, content) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filePath, content, { mode: 0o600 });
    exports.ensurePrivate(filePath);
};

// tightens a file created before writePrivate existed (or by hand); never throws
exports.ensurePrivate = filePath => {
    try {
        if (process.platform !== 'win32' && fs.existsSync(filePath) && (fs.statSync(filePath).mode & 0o077)) {
            fs.chmodSync(filePath, 0o600);
        }
    } catch (e) {}
};

// a credentials file inside a git work tree must be ignored, or one "git add ." away from being published
exports.assertNotCommittable = file => {
    const dir = path.dirname(file);
    try {
        execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' });
    } catch (e) {
        return; // not in a repo (or no git)
    }
    try {
        execFileSync('git', ['-C', dir, 'check-ignore', '-q', file], { stdio: 'ignore' });
    } catch (e) {
        throw new Error(`${file} is inside a git repository and not ignored - add it to .gitignore (e.g. ".focli/") before storing credentials there`);
    }
};

// credential files (passwords): owner-only, like ssh private keys
exports.assertPrivateFile = file => {
    if (process.platform !== 'win32' && (fs.statSync(file).mode & 0o077)) {
        throw new Error(`${file} is readable by other users - run: chmod 600 "${file}"`);
    }
};

exports.createFolder = (folderPath, recursive) => {
    fs.mkdirSync(folderPath, {recursive});
}

exports.saveRawData = (fileName, data, append = true) => {
    const filePath = this.getPath(fileName);
    try {
        if (append) {
            fs.appendFileSync(filePath, data + "\n");
        } else {
           fs.writeFileSync(filePath, data); 
        }
    } catch (e){
        log.error(`Unable to write to file reasons: ${e.message}`)
    }
}

exports.sizeConversion = (size, c = 0) => {
    if (size > 1024)
        return this.sizeConversion(size / 1024, ++c);

    return `${(size || 0).toFixed(2)} ${sizes[c]}`;
};