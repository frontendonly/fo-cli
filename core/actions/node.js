const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
// node admin calls carry the IdP token (foctl node login); the core refuses app sessions there
const idp = require('../idp');
const httpClient = idp.request;
const { getConfigPath } = require('../utils');
const { loadApp } = require('../deployments-api');
const { prompt } = require('../prompt');
const { args } = require('../env');
const { log, color } = require('../ui');

// Self-hosted deployment nodes (console admins with manage:core): the core's /v2/nodes routes, signed in through the IdP.
const unwrap = res => (res && res.result !== undefined ? res.result : res);
const when = t => t ? new Date(t * 1000).toLocaleString() : 'never';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const confirm = async message => (await prompt({ type: 'confirm', name: 'ok', default: false, message })).ok;
const ID = /^n[a-f0-9]{12}$/;
const ACTIONS = { start: 'power_on', stop: 'shutdown', restart: 'reboot', drop: 'drop' };
const LOGS = ['cloud-init', 'nginx', 'services'];

const listNodes = async () => (unwrap(await httpClient('GET', '/v2/nodes'))).nodes || [];

// an id, or a node name when it is unique
async function resolveNode(ref) {
    if (ref && ID.test(String(ref))) return String(ref);
    const nodes = await listNodes();
    if (!nodes.length) throw new Error('No nodes registered');
    if (ref) {
        const matches = nodes.filter(n => n.name === String(ref));
        if (matches.length === 1) return matches[0].id;
        throw new Error(matches.length ? `Several nodes are named ${ref} - use the id` : `No node ${ref}`);
    }
    if (nodes.length === 1) return nodes[0].id;
    const { node } = await prompt({ type: 'list', name: 'node', message: 'Select node', choices: nodes.map(n => ({ name: `${n.name} (${n.id})`, value: n.id })) });
    return node;
}

const agentLabel = node => {
    const machine = node.machine || {};
    const policy = node.agentPolicy && node.agentPolicy !== 'auto' ? ` (${node.agentPolicy})` : '';
    return `${machine.agent || '?'}${policy}${machine.updateError ? color.red(' update failed') : ''}`;
};

const state = node => [
    node.online ? color.green('online') : color.gray('offline'),
    node.cordoned ? color.yellow(node.autoCordon ? 'cordoned (auto)' : 'cordoned') : '',
    node.install ? color.red(`install ${node.install.state}`) : ''
].filter(Boolean).join(', ');

// what the host reports it enforces; the core drops a verified node to community while any is missing
function printTrust(node) {
    const report = (node.machine || {}).integrity;
    const level = (node.trust || {}).level || 'community';
    if (!report) return log.plain(`Trust: ${level} · no integrity report yet`);
    const flag = (ok, label) => ok ? color.green(label) : color.gray(`no ${label}`);
    log.plain(`Trust: ${level} · ${[flag(report.secureBoot, 'Secure Boot'), flag(report.tpm, 'TPM'), flag(report.apparmor, 'AppArmor'), `lockdown ${report.lockdown || 'none'}`].join(', ')}`);
}

function printIssues(node) {
    if (node.install) log.warn(`Install ${node.install.state} at ${node.install.step || '?'} (${when(node.install.at)}): ${node.install.message || ''}`);
    if (node.autoCordon) log.warn(`Cordoned automatically ${when(node.autoCordon.at)}: ${node.autoCordon.reason} - only a platform admin lifts it (foctl node uncordon)`);
}

function printJob(job) {
    const out = [job.result && job.result.stdout, job.result && job.result.stderr, job.error].filter(Boolean).join('\n').trim();
    if (out) log.plain(out);
}

function printContainers(node, orphans) {
    const live = Object.fromEntries((node.inventory || []).map(c => [c.name, c]));
    const names = [...new Set([...Object.keys(node.containers || {}), ...Object.keys(live)])].sort();
    if (!names.length) return log.info('No containers');
    log.table(['Container', 'Belongs to', 'Size', 'Status', 'Address', 'cloud-init'], names.map(name => {
        const owner = (node.containers || {})[name];
        const item = live[name];
        return [
            name,
            owner ? `${owner.organisation}/${owner.application} ${color.gray(owner.cname || '')}` : color.yellow(orphans.includes(name) ? 'orphan' : '?'),
            owner ? owner.slug : '',
            item ? item.status : color.gray('not created yet'),
            (item && item.ipv4) || '',
            (item && item.cloudInit) || ''
        ];
    }));
}

function printJobs(jobs) {
    log.table(['Job', 'Type', 'Container', 'Status', 'Queued'], jobs.map(job => [
        job.id,
        `${job.type}${job.payload && job.payload.action ? ` ${job.payload.action}` : ''}`,
        (job.payload && job.payload.name) || '',
        job.status === 'failed' ? color.red(job.status) : job.status,
        when(job.createdAt)
    ]));
}

// Agent releases: signed here with the private key (never sent anywhere); nodes check against scripts/self-hosted/release.pub
const keyPath = () => path.resolve(String(args.key || getConfigPath('secrets', 'node-release.key')));

class Agent {
    // foctl node agent keygen [--key path] [--pub path]
    static async keygen() {
        const file = keyPath();
        if (fs.existsSync(file)) throw new Error(`${file} already exists - releases signed with it would stop verifying if it changed`);
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
        const pub = publicKey.export({ type: 'spki', format: 'pem' });
        if (args.pub) fs.writeFileSync(path.resolve(String(args.pub)), pub);
        log.success(`Private key: ${file} (keep it off the core and out of git)`);
        log.plain(args.pub ? `Public key written to ${args.pub}` : 'Commit this as jeli.web.svc/scripts/self-hosted/release.pub:');
        if (!args.pub) log.plain(pub);
    }

    // foctl node agent release <agent.py> [--key path]: VERSION is bumped past the newest release (written back to the file)
    // unless the file is already newer; the version stays inside the signed file, so nodes and the core read it from the code
    static async release(file) {
        if (!file) throw new Error('foctl node agent release <path to agent.py>');
        const filePath = path.resolve(String(file));
        let source = fs.readFileSync(filePath, 'utf8');
        const current = Number((source.match(/^VERSION = '(\d+)'/m) || [])[1]);
        if (!current) throw new Error(`${file} has no VERSION line`);
        if (!fs.existsSync(keyPath())) throw new Error(`No signing key at ${keyPath()} - foctl node agent keygen, or pass --key`);

        const newest = ((unwrap(await httpClient('GET', '/v2/nodes/agent/releases')) || {}).releases || [])[0];
        const sha256 = crypto.createHash('sha256').update(source, 'utf8').digest('hex');
        if (newest && Number(newest.version) === current && newest.sha256 === sha256) return log.info(`Agent ${current} is already released - change agent.py first`);
        const version = newest && Number(newest.version) >= current ? Number(newest.version) + 1 : current;

        const bump = version !== current ? ` (VERSION ${current} -> ${version} in ${path.basename(filePath)})` : '';
        if (!await confirm(`Release agent ${version}${bump}? Nodes on auto update to it within a poll.`)) return log.info('Nothing released');
        if (bump) {
            source = source.replace(/^VERSION = '\d+'/m, `VERSION = '${version}'`);
            fs.writeFileSync(filePath, source);
        }
        const signature = crypto.sign(null, Buffer.from(source, 'utf8'), fs.readFileSync(keyPath(), 'utf8')).toString('base64');
        const release = unwrap(await httpClient('POST', '/v2/nodes/agent/releases', { source, signature }));
        if (args.json) return log.json(release);
        log.success(`Agent ${release.version} released (sha256 ${String(release.sha256).slice(0, 12)}…)${bump ? ` - commit the bumped ${path.basename(filePath)}` : ''}`);
    }

    // foctl node agent releases [--json]
    static async releases() {
        const releases = (unwrap(await httpClient('GET', '/v2/nodes/agent/releases'))).releases || [];
        if (args.json) return log.json(releases);
        if (!releases.length) return log.warn('No agent releases yet - foctl node agent release <agent.py>');
        log.table(['Version', 'sha256', 'Released'], releases.map(r => [String(r.version), String(r.sha256).slice(0, 16), when(r.createdAt)]));
    }

    // foctl node agent policy <node> auto|hold|pinned:<version>
    static async policy(ref, policy) {
        if (!/^(auto|hold|pinned:\d+)$/.test(String(policy || ''))) throw new Error('foctl node agent policy <node> auto|hold|pinned:<version>');
        const id = await resolveNode(ref);
        unwrap(await httpClient('PATCH', `/v2/nodes/${id}`, { agentPolicy: String(policy) }));
        log.success(`${id}: agent updates ${policy === 'auto' ? 'follow the newest release' : policy === 'hold' ? 'held' : `pinned to ${policy.slice(7)}`}`);
    }
}

// moves one deployment off its node with the app's own no-downtime switch-over (foctl deployments switchover), which
// also records the new server on the app; the core places the new server on another node (a cordoned one never)
async function moveContainer(node, name) {
    const owner = (node.containers || {})[name];
    if (!owner) throw new Error(`${name} belongs to no deployment - an orphan is deleted, not moved (foctl node container ${node.id} ${name} drop)`);
    const orgAndApp = { organisation: owner.organisation, appName: owner.application };
    const { deployments } = await loadApp(orgAndApp);
    const deployment = deployments.find(d => d.instance && `${owner.application}_${d.instance.type || 'FULL'}-${d.envName}` === owner.cname);
    if (!deployment) throw new Error(`${owner.organisation}/${owner.application} has no deployment named ${owner.cname}`);
    const saved = { deployment: args.deployment, type: args.type, canary: args.canary };
    Object.assign(args, { deployment: deployment.envName, type: deployment.instance.type || 'FULL', canary: false });
    try {
        await require('./deployments').switchover(orgAndApp, 'start');
    } finally {
        Object.assign(args, saved);
    }
    return `${owner.organisation}/${owner.application} ${deployment.envName}`;
}

class Node {
    static agent = Agent;

    // foctl node login: sign in through the IdP in the browser (once per environment; refreshed after that)
    static async login() {
        await idp.login();
        // the lightest admin route: proves the core accepts this token (same check as every IdP admin command)
        try {
            await httpClient('GET', '/v2/core-logs');
            log.success('Signed in through the IdP - the core accepts this sign-in for admin commands');
        } catch (err) {
            process.exitCode = 1;
            log.error(`Signed in, but the core refused this IdP token for admin commands: ${(err && err.message) || err}`);
        }
    }

    // foctl node logout
    static async logout() {
        idp.logout();
        log.success('IdP sign-in removed for this environment');
    }

    // foctl node list [--json]
    static async list() {
        const nodes = await listNodes();
        if (args.json) return log.json(nodes);
        if (!nodes.length) return log.warn('No nodes registered - foctl node register <name>');
        log.table(['Node', 'Id', 'State', 'Agent', 'Free RAM', 'Free disk', 'Deployments', 'Seen'], nodes.map(n => [
            n.name,
            n.id,
            state(n),
            agentLabel(n),
            `${(n.free || {}).memoryMB || 0} MB`,
            `${(n.free || {}).diskGB || 0} GB`,
            String(Object.keys(n.containers || {}).length),
            when(n.seenAt)
        ]));
    }

    // foctl node status <node> [--json]
    static async status(ref) {
        const id = await resolveNode(ref);
        const result = unwrap(await httpClient('GET', `/v2/nodes/${id}`));
        if (args.json) return log.json(result);
        const { node, orphans = [], jobs = [] } = result;
        const machine = node.machine || {};
        log.title(`${node.name} (${node.id}) - ${state(node)}`);
        log.plain(`${machine.hostname || '?'} · ${machine.os || '?'} · ${machine.cpus || 0} CPU · ${machine.memoryMB || 0} MB RAM · LXD ${machine.lxd || '?'} · agent ${agentLabel(node)}`);
        if (machine.updateError) log.warn(`Last agent update: ${machine.updateError}`);
        log.plain(`Free: ${(node.free || {}).memoryMB || 0} MB RAM, ${(node.free || {}).diskGB || 0} GB of the ${machine.poolGB || 0} GB pool · ${node.tunnel ? `tunnel ${node.tunnel.id}` : 'LAN only'} · seen ${when(node.seenAt)}`);
        printTrust(node);
        printIssues(node);
        printContainers(node, orphans);
        if (jobs.length) {
            log.title('Recent jobs');
            printJobs(jobs);
        }
    }

    // foctl node containers <node> [--json]
    static async containers(ref) {
        const id = await resolveNode(ref);
        const result = unwrap(await httpClient('GET', `/v2/nodes/${id}`));
        if (args.json) return log.json({ containers: result.node.containers || {}, inventory: result.node.inventory || [], orphans: result.orphans || [] });
        printContainers(result.node, result.orphans || []);
    }

    // foctl node register <name>
    static async register(name) {
        if (!name) ({ name } = await prompt({ type: 'input', name: 'name', message: 'Node name' }));
        const node = unwrap(await httpClient('POST', '/v2/nodes', { name: String(name) }));
        if (args.json) return log.json(node);
        log.success(`Node ${node.id} registered. Its secret is shown only now.`);
        log.plain('On the new Ubuntu machine, run:');
        log.plain(node.command);
    }

    // foctl node rotate_secret <node>
    static async rotate_secret(ref) {
        const id = await resolveNode(ref);
        if (!await confirm(`Replace the secret of ${id}? Its agent stops working until the new one is on the machine.`)) return log.info('Nothing changed');
        const rotated = unwrap(await httpClient('POST', `/v2/nodes/${id}/secret`));
        if (args.json) return log.json(rotated);
        log.success('New secret set. On the machine, run:');
        log.plain(rotated.command);
    }

    // foctl node tunnel <node>
    static async tunnel(ref) {
        const id = await resolveNode(ref);
        const tunnel = unwrap(await httpClient('POST', `/v2/nodes/${id}/tunnel`));
        if (args.json) return log.json(tunnel);
        log.success(`Tunnel ${tunnel.tunnelId}. Treat the token like a password. On the machine, run:`);
        log.plain(tunnel.command);
    }

    // foctl node rm <node> [--force]
    static async rm(ref) {
        const id = await resolveNode(ref);
        const question = args.force
            ? `Forget ${id} even if it still holds deployments? They keep running, but the platform loses track of them.`
            : `Forget ${id}? Its agent can no longer claim jobs.`;
        if (!await confirm(question)) return log.info('Nothing changed');
        const result = unwrap(await httpClient('DELETE', `/v2/nodes/${id}${args.force ? '?force=1' : ''}`));
        if (args.json) return log.json(result);
        log.success(`Node ${id} removed${(result.held || []).length ? ` - left untracked: ${result.held.join(', ')}` : ''}`);
        if (result.note) log.warn(result.note);
        log.info('Its agent is told to stop. Clear the machine with: sudo fo-node uninstall');
    }

    // foctl node cordon <node>
    static async cordon(ref) {
        const id = await resolveNode(ref);
        unwrap(await httpClient('PATCH', `/v2/nodes/${id}`, { cordoned: true }));
        log.success(`${id} takes no new deployments; its running ones are kept`);
    }

    // foctl node uncordon <node>
    static async uncordon(ref) {
        const id = await resolveNode(ref);
        unwrap(await httpClient('PATCH', `/v2/nodes/${id}`, { cordoned: false }));
        log.success(`${id} takes deployments again`);
    }

    // foctl node move <node> <container>
    static async move(ref, name) {
        const id = await resolveNode(ref);
        if (!name) throw new Error('foctl node move <node> <container>');
        const { node } = unwrap(await httpClient('GET', `/v2/nodes/${id}`));
        if (!node.cordoned) log.info(`${id} is not cordoned: the new server goes to another node when one has room, else back onto this one`);
        await moveContainer(node, String(name));
    }

    // foctl node drain <node>: cordon, then move every deployment off it
    static async drain(ref) {
        const id = await resolveNode(ref);
        let { node } = unwrap(await httpClient('GET', `/v2/nodes/${id}`));
        const names = Object.keys(node.containers || {}).sort();
        if (!await confirm(`Drain ${node.name} (${id})? It takes no new deployments and its ${names.length} deployment(s) are switched over to other nodes, one at a time.`)) return log.info('Nothing changed');
        if (!node.cordoned) unwrap(await httpClient('PATCH', `/v2/nodes/${id}`, { cordoned: true }));
        log.success(`${id} cordoned`);
        const saved = args.yes;
        args.yes = true;
        const failed = [];
        try {
            for (const name of names) {
                log.title(`${name}`);
                try {
                    await moveContainer(node, name);
                    if (process.exitCode) failed.push(name);
                } catch (err) {
                    failed.push(name);
                    log.error(`${name}: ${err.message || err}`);
                }
                process.exitCode = undefined;
            }
        } finally {
            args.yes = saved;
        }
        ({ node } = unwrap(await httpClient('GET', `/v2/nodes/${id}`)));
        const left = Object.keys(node.containers || {});
        if (!left.length) return log.success(`${id} is empty - foctl node rm ${id} retires it`);
        process.exitCode = 1;
        log.warn(`Still on ${id}: ${left.join(', ')}${failed.length ? ` (failed: ${failed.join(', ')})` : ''} - deployments that keep data on their server have to be replaced instead`);
    }

    // foctl node recover <node> [--no-wait]: a node down 10+ minutes; stateless deployments are rebuilt on other nodes
    static async recover(ref) {
        const id = await resolveNode(ref);
        const existing = await httpClient('GET', `/v2/nodes/${id}`).then(unwrap).catch(() => null);
        if (existing && existing.node && existing.node.online) throw new Error(`${id} is online - use foctl node drain ${id}`);
        if (!await confirm(`Recover ${id}? It is marked lost and cordoned, and its stateless deployments are rebuilt on other nodes (old servers are kept stopped 7 days if it returns).`)) return log.info('Nothing changed');
        let recovery = unwrap(await httpClient('POST', `/v2/nodes/${id}/recover`)).recovery;
        const shown = {};
        const show = () => recovery.items.forEach(item => {
            const line = `${item.phase}${item.error ? ` - ${item.error}` : ''}`;
            if (shown[item.container] === line) return;
            shown[item.container] = line;
            const label = `${item.organisation}/${item.application} ${item.envName || item.container}`;
            if (item.phase === 'done') log.success(`${label}: rebuilt on ${item.newServer || 'a new server'}`);
            else if (['failed', 'skipped'].includes(item.phase)) log.error(`${label}: ${line}`);
            else if (item.mode === 'manual') log.warn(`${label}: ${item.error}`);
            else log.step(`${label}: ${item.phase}`);
        });
        const running = () => recovery.items.some(i => i.mode === 'switchover' && !['done', 'failed', 'cancelled'].includes(i.phase));
        show();
        while (args.wait !== false && running()) {
            await sleep(10000);
            recovery = unwrap(await httpClient('GET', `/v2/nodes/${id}/recovery`)).recovery;
            show();
        }
        if (args.json) log.json(recovery);
        if (running()) return log.info(`Still running - foctl node recover ${id} again picks it up`);
        if (recovery.items.some(i => ['failed', 'skipped'].includes(i.phase))) process.exitCode = 1;
        if (!recovery.items.length) log.info('Nothing was placed on this node');
    }

    // foctl node container <node> <container> start|stop|restart|drop [--wait <s>]
    static async container(ref, name, action) {
        const id = await resolveNode(ref);
        if (!name) throw new Error('foctl node container <node> <container> start|stop|restart|drop');
        if (!ACTIONS[action]) throw new Error(`Action must be one of ${Object.keys(ACTIONS).join(', ')}`);
        if (['stop', 'drop'].includes(action) && !await confirm(action === 'drop' ? `Delete orphan container ${name}? This cannot be undone.` : `Stop ${name}? The app on it goes offline.`)) return log.info('Nothing changed');
        const result = unwrap(await httpClient('POST', `/v2/nodes/${id}/containers/${name}`, { do: ACTIONS[action], wait: Number(args.wait || 0) || undefined }));
        if (args.json) return log.json(result);
        const job = result.job || {};
        if (['done', 'failed'].includes(job.status)) return job.status === 'done' ? log.success(`${action} ${name}: done`) : log.error(`${action} ${name}: ${job.error || 'failed'}`);
        log.success(`Queued ${action} for ${name}${result.online ? '' : ' - the node is offline; it runs when the agent checks in'}`);
    }

    // foctl node logs <node> <container> cloud-init|nginx|services
    static async logs(ref, name, which = 'cloud-init') {
        const id = await resolveNode(ref);
        if (!name) throw new Error('foctl node logs <node> <container> [cloud-init|nginx|services]');
        if (!LOGS.includes(which)) throw new Error(`Log must be one of ${LOGS.join(', ')}`);
        const result = unwrap(await httpClient('POST', `/v2/nodes/${id}/containers/${name}`, { do: 'logs', log: which, wait: 45 }));
        if (args.json) return log.json(result);
        const job = result.job || {};
        if (!['done', 'failed'].includes(job.status)) return log.warn(`Still waiting for the agent${result.online ? '' : ' (node offline)'} - see foctl node jobs ${id}`);
        printJob(job);
    }

    // foctl node jobs <node> [--limit n] [--watch]
    static async jobs(ref) {
        const id = await resolveNode(ref);
        const fetchJobs = async () => (unwrap(await httpClient('GET', `/v2/nodes/${id}/jobs`, { limit: Number(args.limit || 20) }))).jobs || [];
        if (args.json) return log.json(await fetchJobs());
        do {
            const jobs = await fetchJobs();
            if (args.watch) log.plain(color.dim(`— ${new Date().toLocaleTimeString()}`));
            jobs.length ? printJobs(jobs) : log.info('No jobs');
            if (args.watch) await sleep(3000);
        } while (args.watch);
    }
}

module.exports = Node;
