// Command resolution, kept separate from index.js so it can be tested without running a command.
const KNOWN_COMMANDS = ['app', 'api', 'auth', 'backend', 'buckets', 'config', 'controllers', 'db', 'deployments', 'details', 'doctor', 'editor', 'init', 'jobs', 'kbs', 'login', 'logs', 'migrate', 'mobile', 'new', 'node', 'org', 'serve', 'sites', 'store', 'vars'];

// Action modules are either a bare async function (called directly) or an ES class
// whose static members form a (possibly nested, e.g. db.schema.load_refs) subcommand
// tree. A class is still `typeof 'function'`, so it can't be treated as a leaf itself —
// resolveHandler keeps descending through classes until it lands on a real method.
const isClass = fn => typeof fn === 'function' && /^class[\s{]/.test(Function.prototype.toString.call(fn));

// Lists the real, callable subcommands of a namespace class — nested namespaces are
// flagged with '...' rather than expanded, since resolveHandler reports against
// whichever level actually failed to resolve.
const listActions = cmd => {
    if (!isClass(cmd)) return [];
    return Object.getOwnPropertyNames(cmd)
        .filter(name => !['length', 'name', 'prototype', 'withInstance'].includes(name))
        .filter(name => typeof cmd[name] === 'function')
        .map(name => isClass(cmd[name]) ? `${name} ...` : name);
};

const resolveHandler = (cmd, otherArgs) => {
    let node = cmd;
    let methodName = '';
    let consumed = 0;
    let invalid = false;
    const path = [];
    while (isClass(node) && consumed < otherArgs.length) {
        const nextName = otherArgs[consumed];
        const next = Object.prototype.hasOwnProperty.call(node, nextName) ? node[nextName] : null;
        methodName = nextName;
        if (typeof next !== 'function') { invalid = true; break; }
        node = next;
        consumed++;
        if (isClass(node)) path.push(nextName);
    }
    const fn = (typeof node === 'function' && !isClass(node)) ? node : null;
    // methodName is always the real resolved leaf name (needed for withInstance.action
    // lookups on success); `invalid` separately marks whether resolution actually failed,
    // so an incomplete-but-valid path (e.g. "db schema") doesn't get reported as an error.
    return { fn, methodName, invalid, path, namespace: isClass(node) ? node : null, otherArgs: otherArgs.slice(consumed) };
};

// "<org> <app>" lead the words unless the first is one of the action's own verbs (withInstance.verbs)
const leadsWithInstance = (cmd, methodName, words) => {
    const verbs = ((cmd.withInstance || {}).verbs || {})[methodName] || [];
    const isVerb = verbs instanceof RegExp ? verbs.test(String(words[0])) : verbs.includes(String(words[0]));
    return !(words.length && isVerb);
};

module.exports = { KNOWN_COMMANDS, isClass, listActions, resolveHandler, leadsWithInstance };
