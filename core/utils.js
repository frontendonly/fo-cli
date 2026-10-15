const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { log } = require('./ui');
// Same default as core/actions/init.js, so an un-init'd project still gets a
// central folder instead of silently scattering files across the project root.
let jeliFolderPath = '.focli';
const sizes = ['B','KB', 'MB', 'GB', 'TB'];

try {
    jeliFolderPath = fs.readFileSync('.focli-path').toString('utf-8');
} catch(e) {}

fs.mkdirSync(jeliFolderPath, { recursive: true });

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