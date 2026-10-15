const { prompt } = require('../prompt');
const { args } = require('../env');
const { log, color } = require('../ui');
const { pickDeployment, deploymentRequest, when } = require('../deployments-api');

// Scheduler jobs on a deployment (the dashboard's Jobs panel). Pick the deployment with --deployment <envName>.
const jobsOf = async (orgAndApp, deployment) => ((await deploymentRequest(orgAndApp, deployment, 'jobs', { action: 'list' })) || {}).jobs || [];

async function pickJob(orgAndApp, deployment, name) {
    if (name) return String(name);
    const jobs = await jobsOf(orgAndApp, deployment);
    if (!jobs.length) throw new Error('No jobs registered on this deployment');
    const { job } = await prompt({ type: 'list', name: 'job', message: 'Select job', choices: jobs.map(j => j.name) });
    return job;
}

async function toggle(orgAndApp, name, enabled) {
    const deployment = await pickDeployment(orgAndApp);
    const job = await pickJob(orgAndApp, deployment, name);
    await deploymentRequest(orgAndApp, deployment, 'jobs', { action: 'toggle', job, enabled });
    log.success(`${job} ${enabled ? 'enabled' : 'disabled'} on ${deployment.envName}`);
}

class Jobs {
    static withInstance = {
        skip: [],
        action: { list: false, run: false, enable: false, disable: false, log: false }
    };

    // foctl jobs list <org> <app> [--deployment env] [--json]
    static async list(orgAndApp) {
        const deployment = await pickDeployment(orgAndApp);
        const jobs = await jobsOf(orgAndApp, deployment);
        if (args.json) return log.json({ deployment: deployment.envName, jobs });
        if (!jobs.length) return log.warn(`No jobs registered on ${deployment.envName}`);
        log.title(`Jobs on ${deployment.envName}`);
        log.table(['Job', 'Schedule', 'Status', 'Last run', 'Next run', 'Failures'], jobs.map(job => [
            job.name,
            job.period || '',
            job.enabled ? (job.status || 'scheduled') : color.gray('disabled'),
            when(job.lastRun),
            job.enabled ? when(job.nextRun) : '-',
            job.failureCount ? color.red(String(job.failureCount)) : '0'
        ]));
    }

    // foctl jobs run <org> <app> [job]
    static async run(orgAndApp, name) {
        const deployment = await pickDeployment(orgAndApp);
        const job = await pickJob(orgAndApp, deployment, name);
        log.step(`Running ${job} on ${deployment.envName}...`);
        const result = await deploymentRequest(orgAndApp, deployment, 'jobs', { action: 'run', job });
        if (args.json) return log.json(result);
        log.success(`${job} finished`);
    }

    static async enable(orgAndApp, name) {
        return toggle(orgAndApp, name, true);
    }

    static async disable(orgAndApp, name) {
        return toggle(orgAndApp, name, false);
    }

    // foctl jobs log <org> <app> [job] [--date YYYYMMDD]
    static async log(orgAndApp, name) {
        const deployment = await pickDeployment(orgAndApp);
        const job = await pickJob(orgAndApp, deployment, name);
        const result = (await deploymentRequest(orgAndApp, deployment, 'jobs', { action: 'log', job, date: args.date ? String(args.date) : undefined })) || {};
        if (args.json) return log.json(result);
        log.title(`${job} log (${result.date || 'today'})${(result.dates || []).length ? color.gray(`  other days: ${result.dates.join(', ')}`) : ''}`);
        log.plain(result.log || 'No log entries for this day.');
    }
}

module.exports = Jobs;
