const httpClient = require('./http');
const fetch = require('./apis/fetch');
const { prompt } = require('./prompt');
const { args } = require('./env');

// An app's deployments live on its record in the core (metadata.deployments); calls go to the core's
// /v2/deployments/:provider/* routes with the user's own token (org admins only, checked server-side).
const unwrap = res => (res && res.result !== undefined ? res.result : res);

// all: also the deployments the platform itself serves (no instance)
async function loadDeployments(orgAndApp, all = false) {
    const records = await fetch([{ organisation: orgAndApp.organisation, db_name: orgAndApp.appName }], { tableName: 'user_db' });
    const record = (records || [])[0];
    if (!record) throw new Error(`Application ${orgAndApp.appName} not found in ${orgAndApp.organisation}`);
    return ((record.metadata || {}).deployments || []).filter(d => d && (all || (d.instance && d.instance.id)));
}

// --deployment <envName> picks one; a single deployment is used as-is; otherwise ask
async function pickDeployment(orgAndApp) {
    const deployments = await loadDeployments(orgAndApp);
    if (!deployments.length) throw new Error(`${orgAndApp.appName} has no running deployments`);
    if (args.deployment) {
        const match = deployments.find(d => d.envName === String(args.deployment));
        if (!match) throw new Error(`No deployment named ${args.deployment} - available: ${deployments.map(d => d.envName).join(', ')}`);
        return match;
    }
    if (deployments.length === 1) return deployments[0];
    const { deployment } = await prompt({
        type: 'list',
        name: 'deployment',
        message: 'Select deployment',
        choices: deployments.map(d => ({ name: `${d.envName} (${d.instance.type || 'FULL'})`, value: d.envName }))
    });
    return deployments.find(d => d.envName === deployment);
}

function deploymentRequest(orgAndApp, deployment, route, payload) {
    const instance = deployment.instance;
    const provider = instance.provider || 'DO';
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

// job timestamps arrive in seconds or milliseconds
const when = t => t ? new Date(t * (t > 1e12 ? 1 : 1000)).toLocaleString() : 'never';

module.exports = { loadDeployments, pickDeployment, deploymentRequest, when, unwrap };
