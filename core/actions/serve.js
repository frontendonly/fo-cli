const fs = require('fs');
const path = require('path');
const http = require('http');
const { args } = require('../env');
const { log, color } = require('../ui');

const MIME_TYPES = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain',
    '.map': 'application/json',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.wasm': 'application/wasm',
    '.webmanifest': 'application/manifest+json',
    '.xml': 'application/xml',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.pdf': 'application/pdf'
};

class Serve {
    static async start(dirPath) {
        const rootDir = path.resolve(dirPath || args.dir || 'dist');
        const port = Number(args.port) || 8080;

        if (!fs.existsSync(rootDir)) {
            log.error(`Directory doesn't exist: ${rootDir}`);
            return;
        }

        // realpath, so symlinks inside the folder can't serve files from outside it
        const realRoot = fs.realpathSync(rootDir);
        const inside = p => p === realRoot || p.startsWith(realRoot + path.sep);
        const send = (res, status, body, type = 'text/plain') => {
            res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
            res.end(body);
        };

        const server = http.createServer((req, res) => {
            if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, 'Method not allowed');
            let urlPath;
            try {
                urlPath = decodeURIComponent(req.url.split('?')[0]);
            } catch (e) {
                return send(res, 400, 'Bad request');
            }
            if (urlPath.includes('\0')) return send(res, 400, 'Bad request');

            const requestedPath = path.normalize(path.join(realRoot, urlPath));
            if (!inside(requestedPath)) return send(res, 403, 'Forbidden');

            fs.realpath(requestedPath, (err, realPath) => {
                if (!err && !inside(realPath)) return send(res, 403, 'Forbidden');
                const target = err ? null : realPath;
                fs.stat(target || requestedPath, (statErr, stats) => {
                    const filePath = (!statErr && stats.isDirectory()) ? path.join(target, 'index.html') : target;
                    if (!filePath) return serveIndex(res);
                    fs.readFile(filePath, (readErr, data) => {
                        // fall back to root index.html to support client-side routing
                        if (readErr) return serveIndex(res);
                        send(res, 200, req.method === 'HEAD' ? undefined : data, MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
                    });
                });
            });
        });

        const serveIndex = res => fs.readFile(path.join(realRoot, 'index.html'), (err, data) => err
            ? send(res, 404, 'Not found')
            : send(res, 200, data, 'text/html; charset=utf-8'));

        server.on('error', err => {
            log.error(err.code === 'EADDRINUSE' ? `Port ${port} is already in use - pass --port=<number>` : err.message);
            process.exitCode = 1;
        });

        // local only unless asked: a preview build shouldn't be reachable from the rest of the network
        const host = args.host || '127.0.0.1';
        server.listen(port, host, () => {
            const shown = ['0.0.0.0', '::'].includes(host) ? 'localhost' : host;
            log.success(`Serving ${color.dim(rootDir)} at ${color.cyan(`http://${shown}:${port}`)}`);
            if (['0.0.0.0', '::'].includes(host)) log.warn('Listening on every network interface (--host) - anyone on your network can open it');
            log.plain(color.dim(`  (use --port=<number>, --dir=<path> or --host=0.0.0.0 to override)`));
        });
    }
}

module.exports = Serve;
