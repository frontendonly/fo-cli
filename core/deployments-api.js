const httpClient = require('./http');
const fetch = require('./apis/fetch');
const { prompt } = require('./prompt');
const { args } = require('./env');

// An app's deployments live on its record in the core (metadata.deployments); calls go to the core's
// /v2/deployments/:provider/* routes with the user's own token (org admins only, checked server-side).
const unwrap = res => (res && res.result !== undefined ? res.result : res);
const providerOf = instance => (instance && instance.provider) || 'DO';
const isLive = d => !!(d && d.instance && d.instance.id);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// the app's user_db row; its id is what a metadata.deployments write targets
async function loadApp(orgAndApp) {
    const records = await fetch([{ organisation: orgAndApp.organisation, db_name: orgAndApp.appName }], { tableName: 'user_db' });
    // the fetch can return other apps' rows too
    const record = (records || []).find(r => r.db_name === orgAndApp.appName && (!r.organisation || r.organisation === orgAndApp.organisation));
    if (!record) throw new Error(`Application ${orgAndApp.appName} not found in ${orgAndApp.organisation}`);
    const deployments = ((record.metadata || {}).deployments || []).filter(Boolean);
    deployments.forEach(d => { d.instance = d.instance || {}; });
    return { id: record._id || record._ref || record.id, record, deployments };
}

// all: also the deployments the platform itself serves (no instance)
async function loadDeployments(orgAndApp, all = false) {
    return (await loadApp(orgAndApp)).deployments.filter(d => all || isLive(d));
}

// --deployment <envName> picks one (--type when an env has several); a single deployment is used as-is; otherwise ask
// the deployments a fo.project.json target names (its "deployment": a name or host), for that target's own app
function targetDeployments(deployments, orgAndApp, chosen) {
    if (chosen === undefined) {
        const project = require('./project');
        try { chosen = project.selectedTarget(project.read(), args); } catch (e) { chosen = null; }
    }
    if (!chosen || chosen.deployment === undefined || chosen.deployment === false) return [];
    if (chosen.organisation !== orgAndApp.organisation || chosen.appName !== orgAndApp.appName) return [];
    const wanted = String(chosen.deployment);
    return deployments.filter(d => d.envName === wanted || ((d.instance && d.instance.domains) || []).some(dm => dm && dm.name === wanted));
}

async function pickFrom(app, orgAndApp, { all = false } = {}) {
    const deployments = app.deployments.filter(d => all || isLive(d));
    if (!deployments.length) throw new Error(`${orgAndApp.appName} has no ${all ? '' : 'running '}deployments`);
    const label = d => `${d.envName} (${d.instance.type || 'FULL'})`;
    if (args.deployment) {
        const matches = deployments.filter(d => d.envName === String(args.deployment) && (!args.type || (d.instance.type || 'FULL') === String(args.type)));
        if (!matches.length) throw new Error(`No deployment named ${args.deployment} - available: ${deployments.map(label).join(', ')}`);
        if (matches.length > 1) throw new Error(`${args.deployment} has several deployments (${matches.map(label).join(', ')}) - pass --type`);
        return matches[0];
    }
    const fromTarget = targetDeployments(deployments, orgAndApp);
    if (fromTarget.length === 1) return fromTarget[0];
    if (fromTarget.length) deployments.splice(0, deployments.length, ...fromTarget);
    if (deployments.length === 1) return deployments[0];
    const { deployment } = await prompt({
        type: 'list',
        name: 'deployment',
        message: 'Select deployment',
        choices: deployments.map((d, idx) => ({ name: label(d), value: idx }))
    });
    return deployments[deployment];
}

async function pickDeployment(orgAndApp, options) {
    return pickFrom(await loadApp(orgAndApp), orgAndApp, options);
}

function deploymentRequest(orgAndApp, deployment, route, payload) {
    const instance = deployment.instance;
    const provider = providerOf(instance);
    return httpClient('POST', `/v2/deployments/${encodeURIComponent(provider)}/${route}`, {
        id: instance.id,
        provider,
        region: instance.region,
        cloudAccountId: instance.cloudAccountId,
        envName: deployment.envName,
        appName: orgAndApp.appName,
        space: orgAndApp.organisation,
        payload
    }, null).then(unwrap);
}

// the core runs the switch-over (jeli.web.svc SwitchOver); each status call moves it one step
const SWITCH_OVER_PROVIDERS = ['do', 'selfhosted', 'aws', 'gcp', 'azure'];
function switchOver(orgAndApp, deployment, step, extra = {}) {
    const instance = deployment.instance;
    const provider = String(providerOf(instance)).toLowerCase();
    return httpClient('POST', `/v2/deployments/${encodeURIComponent(provider)}/switchover/${step}`, Object.assign({
        id: instance.id,
        region: instance.region,
        cloudAccountId: instance.cloudAccountId,
        envName: deployment.envName,
        appName: orgAndApp.appName,
        space: orgAndApp.organisation
    }, extra), null).then(unwrap);
}

// envName + createdDate is how the dashboard addresses one entry of metadata.deployments
function entryConditions(app, deployment) {
    if (deployment.createdDate === undefined) {
        const sameEnv = app.deployments.filter(d => d.envName === deployment.envName);
        if (sameEnv.length > 1) throw new Error(`${deployment.envName} has several deployments and no createdDate to tell them apart - edit it in the dashboard`);
        return [{ envName: { value: deployment.envName, type: 'eq' } }];
    }
    return [{ envName: { value: deployment.envName, type: 'eq' }, createdDate: deployment.createdDate }];
}

// ops: [{ op: 'ins'|'upd'|'del', deployment }] applied server-side as $exp on the app record, so entries
// written by someone else meanwhile are kept (a whole-array write would merge by index)
async function writeDeployments(app, ops) {
    const $exp = ops.map(({ op, deployment }) => op === 'ins'
        ? { key: 'metadata.deployments', op, value: deployment }
        : { key: 'metadata.deployments', op, repl: true, conditions: entryConditions(app, deployment), value: op === 'upd' ? deployment : null });
    const res = await httpClient('PUT', '/database/push', {
        data: { update: [{ _ref: app.id, _data: { $exp, lastModified: Date.now() } }] }
    }, { tableName: 'user_db' }, false);
    const failed = ((unwrap(res) || {}).failed || {}).update || [];
    if (failed.length) throw new Error('The app record was not updated');
}

const stripGeneratedConfig = res => {
    const { generatedConfig, ...rest } = res || {};
    return rest;
};

function instanceInfo(orgAndApp, deployment, id) {
    const instance = deployment.instance;
    return httpClient('GET', `/v2/deployments/${encodeURIComponent(providerOf(instance))}/info`, {
        id,
        appName: orgAndApp.appName,
        space: orgAndApp.organisation,
        envName: deployment.envName,
        region: instance.region,
        type: instance.type,
        cloudAccountId: instance.cloudAccountId
    }, null).then(unwrap);
}

// same cadence as the dashboard: 5s, +5s every 10 polls, 50 polls
async function waitForAction(orgAndApp, deployment, actionId) {
    let delay = 5000;
    for (let count = 1; count <= 50; count++) {
        if (count > 1 && (count - 1) % 10 === 0) delay += 5000;
        await sleep(delay);
        const res = await httpClient('POST', `/v2/deployments/${encodeURIComponent(providerOf(deployment.instance))}/progress`, {
            actionId,
            appName: orgAndApp.appName,
            space: orgAndApp.organisation,
            envName: deployment.envName
        }, null).then(unwrap).catch(() => null);
        if (res && res.status === 'completed') return true;
    }
    return false;
}

async function waitForHealth(domain, tries = 8, delay = 30000) {
    for (let count = 0; count < tries; count++) {
        try {
            const res = await globalThis.fetch(`https://${domain}/health/check`, { signal: AbortSignal.timeout(15000) });
            const body = await res.json();
            if (body && body.isAlive) return true;
        } catch (e) { /* not up yet */ }
        if (count < tries - 1) await sleep(delay);
    }
    return false;
}

const HEALTH_PROBED_TYPES = ['FULL', 'APIS', 'DB_CLIENT', 'WS'];

// mirrors the dashboard's createDeployment(): create, wait for the cloud action, read the instance back, probe it
async function provision(orgAndApp, deployment, params = {}, onStep = () => {}) {
    const payload = Object.assign({}, deployment, {
        appName: orgAndApp.appName,
        space: orgAndApp.organisation,
        config: Object.assign({}, deployment.config, params)
    });
    const created = unwrap(await httpClient('POST', `/v2/deployments/${encodeURIComponent(providerOf(deployment.instance))}`, payload, null)) || {};
    if (deployment.autoScale) return created;

    let id = created.instanceId;
    if (created.actionId) {
        onStep('Waiting for the cloud provider to create the server...');
        if (!await waitForAction(orgAndApp, deployment, created.actionId)) throw new Error('The server was not ready in time - run "foctl deployments sync" later to record it');
        id = created.id;
    }
    if (!id) throw new Error('Unable to create instance');

    const info = await instanceInfo(orgAndApp, deployment, id);
    const domain = ((info.domains || [])[0] || {}).name;
    if (domain && HEALTH_PROBED_TYPES.includes(deployment.instance.type || 'FULL')) {
        onStep(`Installing and starting the service on ${domain} (several minutes)...`);
        info.healthy = await waitForHealth(domain);
    }
    return info;
}

// full: also forget the entry server-side (keys, preview billing); otherwise only the server is removed
function dropInstance(orgAndApp, deployment, full) {
    return httpClient('DELETE', `/v2/deployments/${encodeURIComponent(providerOf(deployment.instance))}`, {
        envName: deployment.envName,
        instance: deployment.instance,
        space: orgAndApp.organisation,
        appName: orgAndApp.appName,
        preview: deployment.preview,
        createdDate: deployment.createdDate,
        full
    }, null).then(unwrap);
}

function pointDomain(domain, provider, target, proxied = false, register = false) {
    const payload = { domain, cloud_provider: provider, target, proxied };
    return register
        ? httpClient('POST', '/v2/dns/domain/register', payload, null).then(unwrap)
        : httpClient('PUT', '/v2/dns/domain/target', payload, null).then(unwrap);
}

function domainStatus(domain) {
    return httpClient('GET', '/v2/dns/domain/status', { domain }, null).then(unwrap);
}

function sizes(provider, region) {
    return httpClient('GET', `/v2/deployments/${encodeURIComponent(provider)}/sizes`, { region }, null).then(unwrap);
}

function uptime(envName) {
    return httpClient('GET', '/v2/deployments/uptime', envName ? { envName } : {}, null).then(unwrap);
}

function sshToken(orgAndApp, data) {
    return httpClient('POST', `/v2/application/${encodeURIComponent(orgAndApp.organisation)}/${encodeURIComponent(orgAndApp.appName)}/ssh/token`, data, null).then(unwrap);
}

// job timestamps arrive in seconds or milliseconds
const when = t => t ? new Date(t * (t > 1e12 ? 1 : 1000)).toLocaleString() : 'never';

module.exports = {
    loadApp, loadDeployments, pickFrom, pickDeployment, targetDeployments, deploymentRequest, writeDeployments, entryConditions,
    stripGeneratedConfig, instanceInfo, waitForAction, waitForHealth, provision, dropInstance, pointDomain,
    domainStatus, sizes, uptime, sshToken, providerOf, isLive, when, unwrap, switchOver, SWITCH_OVER_PROVIDERS, sleep
};
