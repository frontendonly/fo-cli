const fs = require('fs');
const path = require('path');
const { ZipArchive } = require('archiver');
const { log, color } = require('./ui');

module.exports = (config) => {
    return new Promise((resolve, reject) => {
        const sourceDir = config.dirPath || 'dist';
        const destPath = config.destPath || 'dist';

        if (!fs.existsSync(sourceDir)){
            throw new Error(`Source doesn't exists ${sourceDir}`);
        }

        // check if file will be written into same dest
        const resolvedSource = path.resolve(sourceDir);
        const resolvedFile = path.resolve(config.filePath);
        const relative = path.relative(resolvedSource, resolvedFile);
        if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))){
            return reject(`Cannot write into destination folder, please change file path`);
        }

        const output = fs.createWriteStream(config.filePath);
        const archive = new ZipArchive({
            zlib: { level: 9 }
        });

        output.on('close', function() {
            log.success(`Archive finalized ${color.dim(`(${archive.pointer()} total bytes)`)}`);
            resolve(true);
        });

        archive.on('warning', function(err) {
            if (err.code === 'ENOENT') {
                // log warning
                log.warn(err);
            } else {
                // throw error
                reject(err);
            }
        });

        archive.pipe(output);
        archive.on('error', reject);
        // append all in dist folder
        archive.directory(sourceDir, destPath);
        archive.finalize();
    })
}