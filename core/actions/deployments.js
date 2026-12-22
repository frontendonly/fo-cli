const httpClient = require('../http');
const { prompt } = require('../prompt');
const { args } = require('../env');
const { log, color } = require('../ui');
const api = require('../deployments-api');

const { loadApp, loadDeployments, pickFrom, pickDeployment, deploymentRequest, writeDeployments, isLive, providerOf } = api;

// confTypes with no data of their own on the server - replacing one loses nothing (deployments.element.js)
const STATELESS_TYPES = ['FULL', 'APIS', 'WS', 'CONSOLE', 'SOCKET-ADMIN', 'AI', 'IDP', 'CUSTOM_APP'];
const REPLICA_TYPE = { REDIS: 'REDIS_REPLICA', DB: 'DB_REPLICA' };
const POWER_ACTIONS = ['reboot', 'power_cycle', 'shutdown', 'power_off', 'power_on'];
const SWITCHOVER_STEPS = ['start', 'status', 'promote', 'cancel'];
// a followed switch-over is advanced this often, as the dashboard does
const SWITCH_OVER_POLL_MS = 10000;
// a deploy-all run creates these first, so what depends on them finds them up
const DEPLOY_FIRST = ['DB', 'DB_REPLICA', 'POSTGRES', 'REDIS', 'REDIS_REPLICA', 'GARAGE', 'MINIO', 'KAFKA', 'CLICKHOUSE', 'DB_CLIENT'];

const typeOf = d => d.instance.type || 'FULL';
const domainNames = d => (d.instance.domains || []).map(x => (x && x.name) || x).filter(Boolean);
const confirm = async (message, name = 'ok') => (await prompt({ type: 'confirm', name, default: false, message }))[name];

// --param KEY=value (repeatable): configuration the type asks for (the dashboard's "Configuration required" form)
function params() {
    return [].concat(args.param || []).reduce((accum, item) => {
        const at = String(item).indexOf('=');
        if (at < 1) throw new Error(`Expected --param KEY=value, got ${item}`);
        accum[String(item).slice(0, at).trim()] = String(item).slice(at + 1);
        return accum;
    }, {});
}

async function deployOne(orgAndApp, app, deployment) {
    log.step(`Deploying ${deployment.envName} (${typeOf(deployment)}) - this takes several minutes...`);
    const info = await api.provision(orgAndApp, deployment, params(), msg => log.step(msg));
    const { healthy, ...instance } = api.stripGeneratedConfig(info);
    Object.assign(deployment.instance, instance);
    await writeDeployments(app, [{ op: 'upd', deployment }]);
    if (healthy === false) log.warn(`${deployment.envName} did not answer its health check yet - check it with "foctl deployments uptime"`);
    log.success(`${deployment.envName} deployed${deployment.instance.ipAddress ? ` at ${deployment.instance.ipAddress}` : ''}${domainNames(deployment).length ? ` (${domainNames(deployment)[0]})` : ''}`);
}

const compareVersions = (a, b) => {
    const x = String(a).split('.').map(Number);
    const y = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
    }
    return 0;
};

// requirements this runtime doesn't meet (same rules as the server's BuildInfo::unmet)
function unmetRequirements(requires, runtime) {
    const unmet = [];
    const match = String(requires.php || '').trim().match(/^(>=|>|<=|<|==|=)?\s*([\d.]+)$/);
    if (match) {
        const cmp = compareVersions(runtime.php || '0', match[2]);
        const ok = { '>=': cmp >= 0, '>': cmp > 0, '<=': cmp <= 0, '<': cmp < 0, '==': cmp === 0, '=': cmp === 0 }[match[1] || '>='];
        if (!ok) unmet.push(`needs PHP ${requires.php} (has ${runtime.php || 'unknown'})`);
    }
    const have = new Set((runtime.extensions || []).map(e => String(e).toLowerCase()));
    const missing = (requires.extensions || []).filter(e => !have.has(String(e).toLowerCase()));
    if (missing.length) unmet.push(`missing PHP extensions: ${missing.join(', ')}`);
    return unmet;
}

const storageBytes = breakdown => breakdown && typeof breakdown === 'object'
    ? Object.values(breakdown).reduce((sum, v) => sum + (typeof v === 'number' ? v : Number((v && v.totalSize) || 0)), 0)
    : null;

// server = the deployment's application/info, live = the platform's; legacy servers predate the deployment block
function compareBuilds(server, live, type) {
    const dep = server.deployment || null;
    const build = (dep && dep.build) || {};
    const liveBuild = live.build || {};
    const requires = (live.requires || {})[type] || {};
    const runtime = (dep && dep.runtime) || {};
    const unmet = dep ? unmetRequirements(requires, runtime) : [];
    let state;
    if (!dep || !dep.build) state = 'legacy';
    else if (unmet.length) state = 'incompatible';
    else if (build.commit && liveBuild.commit) state = build.commit === liveBuild.commit ? 'current' : 'behind';
    else state = build.version && build.version === (liveBuild.version || (live.versions || {}).core) ? 'current' : 'behind';

    return {
        state,
        unmet,
        server: {
            version: build.version || (server.versions || {}).core || null,
            commit: build.commit || null,
            deployedAt: build.deployedAt || null,
            php: runtime.php || null,
            os: runtime.os || null,
            provisioned: (dep && dep.provisioned) || null,
            lastUpdate: (dep && dep.lastUpdate) || null,
            // the whole storage folder when the server reports it; older servers only report the app's files
            dataBytes: runtime.storageBytes ?? storageBytes(server.storageBreakdown),
            dataScope: runtime.storageBytes !== undefined && runtime.storageBytes !== null ? 'storage folder' : 'app files only'
        },
        live: {
            version: liveBuild.version || (live.versions || {}).core || null,
            commit: liveBuild.commit || null,
            deployedAt: liveBuild.deployedAt || null,
            requires
        }
    };
}

async function removeInstanceOnly(orgAndApp, app, deployment) {
    await api.dropInstance(orgAndApp, deployment, false);
    Object.assign(deployment.instance, { id: null, domains: [], status: null, ipAddress: null, lastModified: Date.now() });
    await writeDeployments(app, [{ op: 'upd', deployment }]);
}

class Deployments {
    static withInstance = {
        skip: [],
        action: {
            list: false, update: false, deploy: false, remove: false, sync: false, domain: false, resize: false,
            power: false, standby: false, promote: false, uptime: false, ssh: false, dedupe: false, previews: false, diff: false
        },
        verbs: {
            domain: ['attach', 'status'], power: POWER_ACTIONS, addon: ['add', 'remove'],
            switchover: SWITCHOVER_STEPS, previews: ['list', 'rm']
        }
    };

    // foctl deployments diff <org> <app> [--deployment env | --host <hostname> [--type T]] [--json]: the deployment's
    // build and runtime next to live; --host also reaches a server the app's record doesn't list
    static async diff(orgAndApp) {
        const deployment = args.host
            ? { envName: String(args.host).split('.')[0].slice(0, 12), instance: { type: args.type ? String(args.type) : 'FULL', domains: [{ name: String(args.host) }] } }
            : await pickDeployment(orgAndApp);
        const host = domainNames(deployment)[0];
        if (!host) throw new Error(`${deployment.envName} has no domain to ask - run "foctl deployments sync" first`);
        const target = { organisation: orgAndApp.organisation, appName: orgAndApp.appName };
        const [server, live] = await Promise.all([
            httpClient('GET', '/application/info', null, Object.assign({}, target, { env: host })).then(api.unwrap),
            httpClient('GET', '/application/info', null, target).then(api.unwrap)
        ]);
        const result = compareBuilds(server || {}, live || {}, typeOf(deployment));
        if (args.json) return log.json(Object.assign({ envName: deployment.envName, host }, result));

        const s = result.server;
        const l = result.live;
        const short = c => c ? String(c).slice(0, 12) : '-';
        const when = t => t ? new Date(typeof t === 'number' ? t * 1000 : t).toLocaleString() : '-';
        log.title(`${deployment.envName} (${typeOf(deployment)}) - ${host}`);
        log.table(['', 'Deployment', 'Live'], [
            ['Version', s.version || '-', l.version || '-'],
            ['Commit', short(s.commit), short(l.commit)],
            ['Deployed', when(s.deployedAt), when(l.deployedAt)],
            ['PHP', s.php || '-', l.requires.php || '-'],
            ['OS', s.os || '-', ''],
            ['Provisioned from', s.provisioned ? `${s.provisioned.version || '?'} (${short(s.provisioned.commit)})` : '-', ''],
            ['Last update', s.lastUpdate ? `${when(s.lastUpdate.at)}: ${(s.lastUpdate.from || {}).version || '?'} -> ${(s.lastUpdate.to || {}).version || '?'}` : '-', ''],
            [`Data on server (${s.dataScope})`, s.dataBytes === null ? '-' : require('../utils').sizeConversion(s.dataBytes), '']
        ]);
        result.unmet.forEach(line => log.warn(line));
        const advice = {
            current: color.green('current - nothing to do'),
            behind: color.yellow('behind - run "foctl deployments update"'),
            incompatible: color.red('incompatible - the runtime can\'t run the live build; replace the server ("foctl deployments deploy --replace")'),
            legacy: color.red('legacy - this server can\'t report its build; replace it to bring it up to date')
        };
        log.plain(`State: ${advice[result.state]}`);
    }

    // foctl deployments list <org> <app> [--all] [--json]
    static async list(orgAndApp) {
        const deployments = await loadDeployments(orgAndApp, !!args.all);
        if (args.json) return log.json(deployments.map(d => ({ envName: d.envName, ...d.instance })));
        if (!deployments.length) return log.warn(`${orgAndApp.appName} has no ${args.all ? '' : 'running '}deployments`);
        log.table(['Env', 'Type', 'Status', 'Provider', 'Region', 'IP', 'Domain'], deployments.map(d => [
            d.envName + (d.preview ? color.gray(' (preview)') : ''),
            typeOf(d),
            isLive(d) ? color.green('live') : color.gray('not deployed'),
            d.instance.provider || '',
            d.instance.region || '',
            d.instance.ipAddress || '',
            domainNames(d)[0] || ''
        ]));
    }

    // foctl deployments update <org> <app> [--deployment env] [--yes]: pull the latest platform code onto the
    // instance and restart it (the dashboard's Update Code)
    static async update(orgAndApp) {
        const deployment = await pickDeployment(orgAndApp);
        if (!await confirm(`Update ${deployment.envName} to the latest code? The service restarts briefly.`)) return log.info('Update cancelled');

        log.step(`Updating ${deployment.envName} (this can take a few minutes)...`);
        const outcome = await deploymentRequest(orgAndApp, deployment, 'action', { type: 'update' }) || {};
        if (args.json) log.json(outcome);
        if (outcome.status === 'failed') {
            process.exitCode = 1;
            return log.error(`Update failed: ${outcome.detail || 'unknown error'}`);
        }
        log.success(outcome.status === 'up-to-date' ? `Already up to date (${outcome.detail || ''})` : `Updated to ${outcome.detail || 'the latest version'}`);
    }

    // foctl deployments deploy <org> <app> [--deployment env] [--param KEY=value] [--replace] [--wipe] [--all]
    // A live deployment is replaced (removed, then created again under the same env name - downtime while it
    // installs); a data-holding type also needs --wipe. Without downtime: switchover.
    static async deploy(orgAndApp) {
        const app = await loadApp(orgAndApp);
        if (args.all) {
            const pending = app.deployments.filter(d => !isLive(d));
            if (!pending.length) return log.info('Every deployment is already live');
            const rank = d => (DEPLOY_FIRST.indexOf(typeOf(d)) + 1) || DEPLOY_FIRST.length + 1;
            const ordered = pending.slice().sort((a, b) => rank(a) - rank(b));
            if (!await confirm(`Deploy ${ordered.map(d => `${d.envName} (${typeOf(d)})`).join(', ')}?`)) return log.info('Deploy cancelled');
            let failed = 0;
            for (const deployment of ordered) {
                try { await deployOne(orgAndApp, app, deployment); } catch (e) { failed++; log.error(`${deployment.envName}: ${e.message || e}`); }
            }
            if (failed) process.exitCode = 1;
            return;
        }

        const deployment = await pickFrom(app, orgAndApp, { all: true });
        if (!isLive(deployment)) return deployOne(orgAndApp, app, deployment);

        const stateless = STATELESS_TYPES.includes(typeOf(deployment));
        if (!args.replace) throw new Error(`${deployment.envName} is live - pass --replace to remove it and deploy it again${stateless ? ' (or "foctl deployments switchover" for no downtime)' : ' (this deletes its data, so --wipe is needed too)'}`);
        if (!stateless && !args.wipe) throw new Error(`Replacing ${deployment.envName} (${typeOf(deployment)}) permanently deletes its data - pass --wipe as well to confirm`);
        const warning = stateless
            ? `Replace ${deployment.envName}? Its server is removed and a new one is created - it is unavailable while the new one installs (several minutes).`
            : `Replace ${deployment.envName}? Its data is permanently deleted and a new, empty instance is created. This cannot be undone.`;
        if (!await confirm(warning)) return log.info('Deploy cancelled');

        log.step(`Removing the current ${deployment.envName} server...`);
        await removeInstanceOnly(orgAndApp, app, deployment);
        await deployOne(orgAndApp, app, deployment);
    }

    // foctl deployments switchover <org> <app> [start|status|promote|cancel] [--deployment env] [--canary] [--no-wait]
    // A new server for a live stateless deployment, traffic moved once it's healthy, the old one removed after the drain
    // (the core's SwitchOver). Waits and follows the steps unless --no-wait; when done, the entry gets the new server.
    static async switchover(orgAndApp, step = 'start') {
        if (!SWITCHOVER_STEPS.includes(step)) throw new Error('Usage: foctl deployments switchover <org> <app> [start|status|promote|cancel] [--deployment env] [--canary] [--no-wait]');
        const app = await loadApp(orgAndApp);
        const deployment = await pickFrom(app, orgAndApp);
        if (step === 'start') {
            const provider = String(providerOf(deployment.instance)).toLowerCase();
            if (!api.SWITCH_OVER_PROVIDERS.includes(provider)) throw new Error(`Switch-over isn't available on ${provider} - use "deploy --replace"`);
            if (!STATELESS_TYPES.includes(typeOf(deployment))) throw new Error(`${typeOf(deployment)} keeps its data on its server - it can only be replaced`);
            if ((deployment.instance.addons || []).includes('database')) throw new Error(`${deployment.envName} runs its own database - switching over would leave its data behind`);
            if (!await confirm(`Switch ${deployment.envName} to a new server with no downtime${args.canary ? ', holding it as a canary until you promote it' : ''}?`)) return log.info('Switch-over cancelled');
        }
        if (step === 'cancel' && !await confirm(`Cancel the switch-over of ${deployment.envName}? The new server is removed.`)) return log.info('Kept running');

        let state = await api.switchOver(orgAndApp, deployment, step, step === 'start' ? { canary: !!args.canary } : {});
        let shown = null;
        const show = () => {
            if (state.phase === shown) return;
            shown = state.phase;
            const server = state.newServer && state.newServer.ipAddress ? ` (new server ${state.newServer.ipAddress})` : '';
            log.step(`${deployment.envName}: ${state.phase}${server}`);
        };
        show();
        const waiting = ['provisioning', 'installing', 'certificate', 'switching', 'draining'];
        while (args.wait !== false && step !== 'cancel' && waiting.includes(state.phase)) {
            await api.sleep(SWITCH_OVER_POLL_MS);
            state = await api.switchOver(orgAndApp, deployment, 'status');
            show();
        }
        if (args.json) log.json(state);

        if (state.phase === 'done') {
            Object.assign(deployment.instance, state.result || {});
            await writeDeployments(app, [{ op: 'upd', deployment }]);
            return log.success(`${deployment.envName} switched over with no downtime - now on ${deployment.instance.ipAddress}`);
        }
        if (state.phase === 'failed') {
            process.exitCode = 1;
            return log.error(`Switch-over failed: ${state.error || 'unknown error'} - ${deployment.envName} still runs on its old server`);
        }
        if (state.phase === 'ready') return log.info(`The canary is ready - "foctl deployments switchover ${orgAndApp.organisation} ${orgAndApp.appName} promote --deployment ${deployment.envName}" moves traffic, "cancel" removes it`);
        if (state.phase === 'cancelled') return log.success('Switch-over cancelled, the new server removed');
        log.info(`Still running (${state.phase}) - follow it with "foctl deployments switchover ${orgAndApp.organisation} ${orgAndApp.appName} status --deployment ${deployment.envName}"`);
    }

    // foctl deployments addon <org> <app> add|remove [--copy none|structure|data] [--deployment env]
    // The Database add-on on a live FULL server. add: the engine installed in place, its database copied from the platform's
    // as chosen (default structure); remove: the server's database backed up to the platform (and copied into its database) first.
    static async addon(orgAndApp, action) {
        if (!['add', 'remove'].includes(action)) throw new Error('Usage: foctl deployments addon <org> <app> add|remove [--copy none|structure|data] [--deployment env]');
        const copies = { none: -1, structure: 0, data: 1 };
        const copy = args.copy === undefined ? 'structure' : String(args.copy);
        if (action === 'add' && !(copy in copies)) throw new Error('--copy is none, structure or data');
        const app = await loadApp(orgAndApp);
        const deployment = await pickFrom(app, orgAndApp);
        if (typeOf(deployment) !== 'FULL') throw new Error('Only a FULL deployment has the Database add-on');
        const enable = action === 'add';
        const has = (deployment.instance.addons || []).includes('database');
        if (enable === has) return log.info(`The Database add-on is already ${has ? 'on' : 'off'} for ${deployment.envName}`);
        const question = enable
            ? `Add a database to ${deployment.envName}, copying ${copy === 'none' ? 'nothing' : copy === 'data' ? 'the tables and records' : 'the tables'} from the platform?`
            : `Remove ${deployment.envName}'s database? It's backed up to the platform first; the app on that server then runs without one.`;
        if (!await confirm(question)) return log.info('Nothing changed');

        log.step(`${enable ? 'Adding' : 'Removing'} the database on ${deployment.envName} (this can take a few minutes)...`);
        const outcome = await deploymentRequest(orgAndApp, deployment, 'action', { type: 'addon', name: 'database', enable, databaseCopy: enable ? copies[copy] : -1 }) || {};
        deployment.instance.addons = outcome.addons || [];
        if (enable) deployment.instance.databaseCopy = copies[copy];
        await writeDeployments(app, [{ op: 'upd', deployment }]);
        if (args.json) log.json(outcome);
        log.success(enable
            ? `${deployment.envName} now runs its own database${outcome.copied ? ` (${outcome.copied} table(s) copied)` : ''}`
            : `Database handed back${outcome.imported !== null && outcome.imported !== undefined ? ' and copied into the platform' : ''}; backup ${outcome.backup || 'kept'}`);
    }

    // foctl deployments remove <org> <app> [--deployment env] [--full]: removes the server; --full also removes the entry
    static async remove(orgAndApp) {
        const app = await loadApp(orgAndApp);
        const deployment = await pickFrom(app, orgAndApp, { all: !!args.full });
        const what = args.full ? `${deployment.envName} (${typeOf(deployment)}) and its entry` : `the ${deployment.envName} (${typeOf(deployment)}) server`;
        if (!await confirm(`Permanently delete ${what}? This cannot be undone.`)) return log.info('Remove cancelled');

        if (!args.full) {
            await removeInstanceOnly(orgAndApp, app, deployment);
            return log.success(`${deployment.envName} server removed - deploy it again with "foctl deployments deploy --deployment ${deployment.envName}"`);
        }
        if (isLive(deployment)) await api.dropInstance(orgAndApp, deployment, true);
        await writeDeployments(app, [{ op: 'del', deployment }]);
        log.success(`${deployment.envName} removed`);
    }

    // foctl deployments sync <org> <app> [--deployment env]: record a changed IP / new domains from the provider
    static async sync(orgAndApp) {
        const app = await loadApp(orgAndApp);
        const deployment = await pickFrom(app, orgAndApp);
        const latest = await api.instanceInfo(orgAndApp, deployment, deployment.instance.id) || {};
        const oldIp = deployment.instance.ipAddress;
        const newIp = latest.ipAddress && latest.ipAddress !== oldIp ? latest.ipAddress : null;
        const known = domainNames(deployment);
        const newDomains = (latest.domains || []).filter(d => d && d.name && !known.includes(d.name));
        if (!newIp && !newDomains.length) return log.success('Instance is already up to date');

        if (newIp) log.info(`IP address: ${oldIp || '(none)'} -> ${newIp}`);
        newDomains.forEach(d => log.info(`New domain: ${d.name}`));
        if (!await confirm('Apply these changes?')) return log.info('Sync cancelled');

        if (newIp) deployment.instance.ipAddress = newIp;
        deployment.instance.domains = (deployment.instance.domains || []).concat(newDomains);
        await writeDeployments(app, [{ op: 'upd', deployment }]);
        if (newIp) {
            for (const domain of known.concat(newDomains.map(d => d.name))) {
                await api.pointDomain(domain, deployment.instance.provider, newIp);
            }
        }
        log.success(newIp ? 'Instance updated and domain records synced' : 'Domain mappings recorded');
    }

    // foctl deployments domain <org> <app> attach <domain> [--proxied] | status <domain>
    static async domain(orgAndApp, action, name) {
        if (action === 'status') {
            if (!name) throw new Error('Pass the domain: foctl deployments domain <org> <app> status <domain>');
            const status = await api.domainStatus(name);
            return args.json ? log.json(status) : log.plain(status);
        }
        if (action !== 'attach' || !name) throw new Error('Usage: foctl deployments domain <org> <app> attach <domain> [--proxied] | status <domain>');

        const app = await loadApp(orgAndApp);
        const deployment = await pickFrom(app, orgAndApp);
        const existing = domainNames(deployment).includes(name);
        await api.pointDomain(name, deployment.instance.provider, deployment.instance.ipAddress, !!args.proxied, !existing);
        if (!existing) {
            deployment.instance.domains = (deployment.instance.domains || []).concat({ name });
            await writeDeployments(app, [{ op: 'upd', deployment }]);
        }
        log.success(`${name} ${existing ? 'repointed' : 'attached'} to ${deployment.envName}`);
    }

    // foctl deployments resize <org> <app> --size <slug> [--deployment env]: only to a bigger size
    static async resize(orgAndApp) {
        const app = await loadApp(orgAndApp);
        const deployment = await pickFrom(app, orgAndApp);
        const current = deployment.instance;
        const options = Object.values(await api.sizes(providerOf(current), current.region) || {}).flat();
        let slug = args.size ? String(args.size) : null;
        if (!slug) {
            ({ slug } = await prompt({
                type: 'list',
                name: 'slug',
                message: 'Select new size',
                choices: options.map(o => ({ name: `${o.slug} - ${o.vcpus} vCPU, ${o.memory} MB, ${o.disk || current.disk} GB${o.price_monthly ? `, $${o.price_monthly}/mo` : ''}`, value: o.slug }))
            }));
        }
        const size = options.find(o => o.slug === slug);
        if (!size) throw new Error(`Unknown size ${slug} for ${providerOf(current)} ${current.region || ''}`);
        const target = { slug: size.slug, cpu: size.vcpus, memory: size.memory, disk: size.disk || current.disk, transfer: size.transfer };
        if (size.slug === current.slug || (current.cpu >= target.cpu && current.disk >= target.disk && current.memory >= target.memory)) {
            throw new Error(`${slug} is not bigger than the current size (${current.slug || 'unknown'})`);
        }
        const growsDisk = current.disk < target.disk;
        if (!await confirm(`Resize ${deployment.envName} to ${slug}?${growsDisk ? ' The disk grows too - that cannot be reversed.' : ''} The server restarts.`)) return log.info('Resize cancelled');

        log.step(`Resizing ${deployment.envName}...`);
        await deploymentRequest(orgAndApp, deployment, 'action', { type: 'resize', disk: growsDisk, size: slug });
        Object.assign(deployment.instance, target);
        deployment.lastModified = Date.now();
        await writeDeployments(app, [{ op: 'upd', deployment }]);
        log.success(`${deployment.envName} resized to ${slug}`);
    }

    // foctl deployments power <org> <app> <reboot|power_cycle|shutdown|power_off|power_on>
    static async power(orgAndApp, action) {
        if (!POWER_ACTIONS.includes(action)) throw new Error(`Pass one of: ${POWER_ACTIONS.join(', ')}`);
        const deployment = await pickDeployment(orgAndApp);
        if (!await confirm(`Run ${action} on ${deployment.envName}?`)) return log.info('Cancelled');
        const done = await deploymentRequest(orgAndApp, deployment, 'action', { type: action });
        if (!done) {
            process.exitCode = 1;
            return log.error(`Unable to perform ${action}`);
        }
        log.success(`${action} sent to ${deployment.envName}`);
    }

    // foctl deployments standby <org> <app> [--deployment env] [--provider p --region r --dataCenter z]: adds a
    // standby entry for a DB or REDIS primary; deploy it with "deployments deploy --deployment <env>-replica"
    static async standby(orgAndApp) {
        const app = await loadApp(orgAndApp);
        const primary = await pickFrom(app, orgAndApp);
        const replicaType = REPLICA_TYPE[typeOf(primary)];
        if (!replicaType) throw new Error(`Only DB and REDIS deployments can have a standby (${primary.envName} is ${typeOf(primary)})`);
        const envName = `${primary.envName}-replica`;
        if (app.deployments.some(d => d.envName === envName && typeOf(d) === replicaType)) throw new Error(`A standby for ${primary.envName} already exists`);

        const provider = String(args.provider || primary.instance.provider || 'do');
        const region = args.region ? String(args.region) : (provider === (primary.instance.provider || 'do') ? primary.instance.region : null);
        const dataCenter = args.dataCenter ? String(args.dataCenter) : (region === primary.instance.region ? primary.instance.dataCenter : null);
        if (!region || !dataCenter) throw new Error('Pass --region and --dataCenter for a standby outside the primary\'s location');

        const ip = primary.instance.ipAddress;
        const standby = Object.assign({}, primary, {
            envName,
            createdDate: Date.now(),
            instance: Object.assign({}, primary.instance, { type: replicaType, id: undefined, ipAddress: undefined, domains: [], provider, region, dataCenter }),
            config: replicaType === 'DB_REPLICA' ? { replicationAllowedIp: ip } : { primaryIp: ip }
        });
        await writeDeployments(app, [{ op: 'ins', deployment: standby }]);
        log.success(`Standby ${envName} added - deploy it with "foctl deployments deploy ${orgAndApp.organisation} ${orgAndApp.appName} --deployment ${envName}"`);
    }

    // foctl deployments promote <org> <app> [--deployment env]: make a DB standby the primary
    static async promote(orgAndApp) {
        const app = await loadApp(orgAndApp);
        const deployment = await pickFrom(app, orgAndApp);
        if (typeOf(deployment) !== 'DB_REPLICA') throw new Error(`${deployment.envName} is not a DB standby`);
        if (!await confirm(`Promote ${deployment.envName} to primary? The current primary is not demoted and nothing pointing at it is changed.`)) return log.info('Promote cancelled');
        await deploymentRequest(orgAndApp, deployment, 'action', { type: 'promote' });
        deployment.instance.type = 'DB';
        await writeDeployments(app, [{ op: 'upd', deployment }]);
        log.success(`${deployment.envName} promoted to primary`);
    }

    // foctl deployments uptime <org> <app> [--deployment env] [--json]
    static async uptime(orgAndApp) {
        const deployment = await pickDeployment(orgAndApp);
        const history = (await api.uptime(deployment.envName) || {})[deployment.envName];
        if (args.json) return log.json(history || null);
        const samples = (history && history.samples) || [];
        if (!samples.length) return log.warn(`No health samples for ${deployment.envName} yet`);
        const fmt = v => (v === null || v === undefined) ? '-' : String(v);
        log.title(`Health of ${deployment.envName} (last ${Math.min(samples.length, 20)} of ${samples.length})`);
        log.table(['Time', 'Up', 'Probe ms', 'Avg ms', 'Errors %', 'CPU 1m', 'Mem MB', 'Disk %'], samples.slice(-20).map(s => [
            new Date(s.ts).toLocaleString(),
            s.up === false ? color.red('no') : color.green('yes'),
            fmt(s.latencyMs), fmt(s.avgResponseTimeMs), fmt(s.errorRatePercent), fmt(s.cpuLoad1m), fmt(s.memUsageMB), fmt(s.diskUsedPercent)
        ]));
    }

    // foctl deployments ssh <org> <app> [--deployment env] [--ssh-host host]: interactive shell through the
    // platform's SSH proxy (ssh.<platform domain>), the same session the dashboard opens
    static async ssh(orgAndApp) {
        if (typeof globalThis.WebSocket !== 'function') throw new Error('foctl deployments ssh needs Node 22 or newer');
        if (!process.stdin.isTTY) throw new Error('foctl deployments ssh needs a terminal');
        const deployment = await pickDeployment(orgAndApp);
        if (!deployment.instance.ipAddress) throw new Error(`${deployment.envName} has no IP address - run "foctl deployments sync" first`);
        const { token } = await api.sshToken(orgAndApp, { host: deployment.instance.ipAddress, type: typeOf(deployment), env: deployment.envName }) || {};
        if (!token) throw new Error('No SSH session token was issued');

        const apiUrl = new URL(require('../env').config.apiHost);
        const host = String(args['ssh-host'] || `ssh.${apiUrl.hostname.replace(/^api\./, '')}`);
        const scheme = apiUrl.protocol === 'http:' ? 'ws' : 'wss';
        log.step(`Connecting to ${deployment.envName} (${deployment.instance.ipAddress})...`);
        await new Promise((resolve, reject) => {
            const ws = new WebSocket(`${scheme}://${host}/ssh/connect?token=${encodeURIComponent(token)}`);
            const send = msg => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));
            const onInput = chunk => send({ type: 'data', data: Buffer.from(chunk).toString('base64') });
            let failure = null;
            const finish = () => {
                process.stdin.off('data', onInput);
                if (process.stdin.isTTY) process.stdin.setRawMode(false);
                process.stdin.pause();
                failure ? reject(new Error(failure)) : resolve();
            };
            ws.onopen = () => {
                process.stdin.setRawMode(true);
                process.stdin.resume();
                process.stdin.on('data', onInput);
            };
            ws.onmessage = event => {
                const msg = JSON.parse(String(event.data));
                if (msg.type === 'connected') log.success('SSH session established');
                else if (msg.type === 'data') process.stdout.write(Buffer.from(msg.data, 'base64'));
                else if (msg.type === 'error' || msg.type === 'disconnected') {
                    if (msg.type === 'error') failure = msg.message || 'SSH session failed';
                    ws.close();
                }
            };
            ws.onerror = () => { failure = failure || `Could not reach the SSH proxy on ${host} - pass --ssh-host`; };
            ws.onclose = finish;
        });
        log.info('SSH session closed');
    }

    // foctl deployments dedupe <org> <app>: keep one entry per env + type (the live one, else the oldest)
    static async dedupe(orgAndApp) {
        const app = await loadApp(orgAndApp);
        const groups = new Map();
        app.deployments.forEach(d => {
            const key = `${d.envName}::${typeOf(d)}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(d);
        });
        let ambiguous = false;
        const dupes = [...groups.values()].filter(g => g.length > 1).flatMap(group => {
            const keeper = group.find(isLive) || group.slice().sort((a, b) => (a.createdDate || 0) - (b.createdDate || 0))[0];
            const rest = group.filter(d => d !== keeper);
            if (rest.some(d => d.createdDate === undefined || d.createdDate === keeper.createdDate)) ambiguous = true;
            return rest;
        });
        if (!dupes.length) return log.success('No duplicate deployments');
        if (ambiguous) throw new Error('Some duplicates share a createdDate (or have none), so they cannot be removed one by one - remove them in the dashboard');
        dupes.forEach(d => log.info(`Duplicate: ${d.envName} (${typeOf(d)})${isLive(d) ? ' - live, its server is removed too' : ''}`));
        if (!await confirm(`Permanently remove ${dupes.length} duplicate(s)?`)) return log.info('Dedupe cancelled');
        for (const d of dupes) {
            if (isLive(d)) await api.dropInstance(orgAndApp, d, true);
        }
        await writeDeployments(app, dupes.map(deployment => ({ op: 'del', deployment })));
        log.success(`Removed ${dupes.length} duplicate(s)`);
    }

    // foctl deployments previews <org> <app> [list|rm]
    static async previews(orgAndApp, action = 'list') {
        const app = await loadApp(orgAndApp);
        const previews = app.deployments.filter(d => d.preview);
        if (action === 'list') {
            if (args.json) return log.json(previews.map(d => ({ envName: d.envName, expiresAt: d.expiresAt || null, ...d.instance })));
            if (!previews.length) return log.info('No preview environments');
            return log.table(['Env', 'Type', 'Status', 'Expires'], previews.map(d => [
                d.envName, typeOf(d), isLive(d) ? 'live' : 'not deployed', d.expiresAt ? new Date(d.expiresAt).toLocaleString() : '-'
            ]));
        }
        if (action !== 'rm') throw new Error('Usage: foctl deployments previews <org> <app> [list|rm]');
        if (!previews.length) return log.info('No preview environments');
        if (!await confirm(`Delete all ${previews.length} preview environment(s)? This cannot be undone.`)) return log.info('Cancelled');
        for (const d of previews) {
            if (isLive(d)) await api.dropInstance(orgAndApp, d, true);
        }
        await writeDeployments(app, previews.map(deployment => ({ op: 'del', deployment })));
        log.success(`Removed ${previews.length} preview environment(s)`);
    }
}

module.exports = Deployments;
