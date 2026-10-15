const isTTY = !!process.stdout.isTTY && !process.env.NO_COLOR;

const codes = {
    bold: 1,
    dim: 2,
    red: 31,
    green: 32,
    yellow: 33,
    blue: 34,
    magenta: 35,
    cyan: 36,
    gray: 90
};

const paint = (code, text) => isTTY ? `\x1b[${code}m${text}\x1b[0m` : String(text);

// httpClient rejects with plain { message } objects (not Errors), so a naive
// `${msg}` template would print "[object Object]". Prefer .message when present
// (covers Error instances too); otherwise pretty-print objects/arrays as JSON.
const toDisplay = val => {
    if (typeof val === 'string') return val;
    if (val && typeof val.message === 'string') return val.message;
    if (val && typeof val === 'object') {
        try { return JSON.stringify(val, null, 2); } catch (e) { return String(val); }
    }
    return String(val);
};

const color = {
    bold: t => paint(codes.bold, t),
    dim: t => paint(codes.dim, t),
    red: t => paint(codes.red, t),
    green: t => paint(codes.green, t),
    yellow: t => paint(codes.yellow, t),
    blue: t => paint(codes.blue, t),
    magenta: t => paint(codes.magenta, t),
    cyan: t => paint(codes.cyan, t),
    gray: t => paint(codes.gray, t)
};

// Strips ANSI codes to measure a cell's real on-screen width, so colored
// content still lines up in columns.
const stripAnsi = str => String(str).replace(/\x1b\[[0-9;]*m/g, '');
const padEnd = (str, width) => str + ' '.repeat(Math.max(0, width - stripAnsi(str).length));

// --json: stdout carries only the JSON document; every human-readable line goes to stderr
const JSON_MODE = process.argv.includes('--json');
const out = (...a) => (JSON_MODE ? console.error : console.log)(...a);

const log = {
    info: msg => out(`${color.cyan('›')} ${toDisplay(msg)}`),
    success: msg => out(`${color.green('✔')} ${toDisplay(msg)}`),
    warn: msg => out(`${color.yellow('⚠')} ${toDisplay(msg)}`),
    error: msg => console.error(`${color.red('✖')} ${toDisplay(msg)}`),
    step: msg => out(`${color.magenta('…')} ${toDisplay(msg)}`),
    title: msg => out(color.bold(toDisplay(msg))),
    plain: (msg = '') => out(toDisplay(msg)),
    list: (items, bullet = '›') => out(items.map(i => `  ${color.dim(bullet)} ${toDisplay(i)}`).join('\n')),
    table: (headers, rows) => {
        const widths = headers.map((h, i) =>
            Math.max(stripAnsi(h).length, ...rows.map(r => stripAnsi(String(r[i] ?? '')).length))
        );
        const renderRow = cells => `  ${cells.map((c, i) => padEnd(String(c ?? ''), widths[i])).join('  ')}`;
        out(color.bold(renderRow(headers)));
        out(color.dim(`  ${widths.map(w => '─'.repeat(w)).join('  ')}`));
        rows.forEach(r => out(renderRow(r)));
    },
    progress: msg => {
        if (isTTY && !JSON_MODE) process.stdout.write(`\r\x1b[K${color.magenta('…')} ${toDisplay(msg)}`);
        else out(toDisplay(msg));
    },
    progressEnd: () => {
        if (isTTY && !JSON_MODE) process.stdout.write('\n');
    },
    json: value => console.log(JSON.stringify(value, null, 2)),
    jsonMode: JSON_MODE,
    // logs a failure and marks the run as failed (exit code 1) without stopping it
    fail: err => {
        console.error(`${color.red('✖')} ${toDisplay((err && (err.message || err.error)) || err || 'Request failed')}`);
        process.exitCode = 1;
    }
};

module.exports = { color, log };
