const fs = require('fs');
const utils = require('../utils');

function ensureGitignored(pathName) {
    const gitignorePath = '.gitignore';
    // pathName is a directory, so gitignoring it already covers everything
    // nested inside (.env, fo.json, ...); .focli-path is the only other
    // local, machine-specific file left at the project root.
    const entries = [pathName, '.focli-path'];
    const existing = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf-8') : '';
    const existingLines = existing.split('\n').map(l => l.trim());
    const missing = entries.filter(entry => !existingLines.includes(entry));
    if (missing.length) {
        const prefix = (existing && !existing.endsWith('\n')) ? '\n' : '';
        fs.appendFileSync(gitignorePath, `${prefix}${missing.join('\n')}\n`);
    }
}

module.exports = async(pathName) => {
    pathName = pathName || '.focli';
    utils.createFolder(pathName, true);
    // Written straight to the project root (not via utils.writeFile/getPath,
    // which would nest it inside the jeli folder on a re-init).
    fs.writeFileSync('.focli-path', pathName);
    ensureGitignored(pathName);
}