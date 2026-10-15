const { prompt } = require('../prompt');
const { args } = require('../env');
const { log } = require('../ui');
const { loadDeployments, pickDeployment, deploymentRequest } = require('../deployments-api');

class Deployments {
    static withInstance = {
        skip: [],
        action: { list: false, update: false }
    };

    // foctl deployments list <org> <app> [--json]
    static async list(orgAndApp) {
        const deployments = await loadDeployments(orgAndApp);
        if (args.json) return log.json(deployments.map(d => ({ envName: d.envName, ...d.instance })));
        if (!deployments.length) return log.warn(`${orgAndApp.appName} has no running deployments`);
        log.table(['Env', 'Type', 'Provider', 'Region', 'IP', 'Domain'], deployments.map(d => [
            d.envName,
            d.instance.type || 'FULL',
            d.instance.provider || '',
            d.instance.region || '',
            d.instance.ipAddress || '',
            ((d.instance.domains || [])[0] || {}).name || ''
        ]));
    }

    // foctl deployments update <org> <app> [--deployment env] [--yes]: pull the latest platform code onto the
    // instance and restart it (the dashboard's Update Code)
    static async update(orgAndApp) {
        const deployment = await pickDeployment(orgAndApp);
        const { ok } = await prompt({
            type: 'confirm',
            name: 'ok',
            default: false,
            message: `Update ${deployment.envName} to the latest code? The service restarts briefly.`
        });
        if (!ok) return log.info('Update cancelled');

        log.step(`Updating ${deployment.envName} (this can take a few minutes)...`);
        const outcome = await deploymentRequest(orgAndApp, deployment, 'action', { type: 'update' }) || {};
        if (args.json) log.json(outcome);
        if (outcome.status === 'failed') {
            process.exitCode = 1;
            return log.error(`Update failed: ${outcome.detail || 'unknown error'}`);
        }
        log.success(outcome.status === 'up-to-date' ? `Already up to date (${outcome.detail || ''})` : `Updated to ${outcome.detail || 'the latest version'}`);
    }
}

module.exports = Deployments;
