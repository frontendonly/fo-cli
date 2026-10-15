// dotenv-style parsers shared by deploy credentials (--env) and app variables (vars push)

// KEY=value lines; quotes stripped; an unquoted value's trailing " # comment" dropped; "export KEY=" accepted
function parseEnvFile(content) {
    const out = {};
    for (const line of content.split(/\r?\n/)) {
        const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (!m) continue;
        let value = m[2];
        if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
        else value = value.replace(/\s+#.*$/, '');
        out[m[1]] = value;
    }
    return out;
}

// like parseEnvFile, but keeps order and marks "KEY=...  # secret" lines (vars pull writes secrets that way)
function parseVarsFile(content) {
    const out = [];
    for (const line of content.split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*?)\s*$/);
        if (!m) continue;
        let value = m[2];
        const secret = /#\s*secret\b/i.test(value) && !/^(['"]).*\1$/.test(value);
        if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
        else value = value.replace(/\s+#.*$/, '').replace(/^#.*$/, '');
        out.push({ key: m[1], value, secret });
    }
    return out;
}

module.exports = { parseEnvFile, parseVarsFile };
