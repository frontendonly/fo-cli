const inquirer = require('inquirer');
const { log } = require('./ui');

exports.editor = async (data, name) => {
    const isJson = data && (typeof data  === 'object');
    const {editorContent} = await inquirer.prompt([
        {
            type: "editor",
            name: "editorContent",
            default: (isJson ? JSON.stringify(data, null, 3) : data || ''),
            "message": "Edit content"
        }
    ]);
    return {[name]: isJson ? JSON.parse(editorContent) : editorContent};
};
// Non-interactive answers, so any command can run in scripts/CI:
// - a flag with the question's name answers it (--version=1.2.0), except passwords (see authenticator)
// - --yes answers confirmations with yes and takes each question's default
// - without a terminal, a question still needing input fails with the flag to pass instead of hanging
const RESERVED_FLAGS = ['_', 'env', 'yes', 'json'];
const coerce = (question, value) => {
    if (question.type === 'confirm') return !['false', '0', 'no', 'n', false, 0].includes(typeof value === 'string' ? value.toLowerCase() : value);
    if (question.type === 'number') return Number(value);
    if (question.type === 'list' && Array.isArray(question.choices)) {
        const values = question.choices.map(c => (c && typeof c === 'object') ? c.value : c);
        const match = values.find(v => String(v) === String(value));
        if (match === undefined) throw new Error(`--${question.name} must be one of: ${values.join(', ')}`);
        return match;
    }
    return typeof value === 'string' ? value : String(value);
};

// the deployment fo.project.json's target names (by name or host), when this app has it and --appEnv wasn't given
const targetDeployment = envs => {
    const { args } = require('./env');
    if (args.appEnv !== undefined) return null;
    const project = require('./project');
    const chosen = project.selectedTarget(project.read(), args);
    if (!chosen || chosen.deployment === undefined || chosen.deployment === false) return null;
    const wanted = String(chosen.deployment);
    return Object.keys(envs).find(key => key === wanted || envs[key] === wanted) || null;
};
exports.targetDeployment = targetDeployment;

exports.prompt = async questions => {
    const { args } = require('./env');
    const list = Array.isArray(questions) ? questions : [questions];
    const answers = {};
    const ask = [];
    for (const question of list) {
        if (question.when === false) continue;
        const name = question.name;
        if (name && question.type !== 'password' && !RESERVED_FLAGS.includes(name) && args[name] !== undefined) {
            answers[name] = coerce(question, args[name]);
        } else if (args.yes && question.type === 'confirm') {
            answers[name] = true;
        } else if (args.yes && question.default !== undefined && typeof question.default !== 'function') {
            answers[name] = question.default;
        } else {
            ask.push(question);
        }
    }
    if (!ask.length) return answers;
    if (!process.stdin.isTTY) {
        const needed = ask.map(q => q.type === 'password' ? `${q.message} (password)` : `--${q.name}`).join(', ');
        const err = new Error(`Input needed and no terminal to ask: ${needed}`);
        err.code = 'ERR_FOCTL_INPUT';
        throw err;
    }
    return inquirer.prompt(ask, answers);
};
// the core's current deployment list (the copy saved by "foctl app load" goes stale); the saved one when offline
const freshDeployments = async (foJson, cmdData) => {
    const app = (foJson[cmdData.organisation].apps || {})[cmdData.appName] || {};
    const saved = app.metadata?.deployments || [];
    try {
        const deployments = await require('./deployments-api').loadDeployments(cmdData, true);
        app.metadata = Object.assign(app.metadata || {}, { deployments });
        require('./utils').foJson.set(foJson);
        return deployments;
    } catch (e) {
        if (saved.length) log.warn(`Could not refresh ${cmdData.appName}'s deployments (${e.message || e}); using the saved list`);
        return saved;
    }
};

/**
 * 
 * @param {*} foJson 
 * @param {*} skipApp 
 * @param {*} fromCmd 
 * @returns 
 */
exports.orgAndAppQuest = async (skipApp, cmdData) => {
    const utils = require('./utils');
    const foJson = utils.foJson.get();

    const organisations = Object.keys(foJson);
    if (!organisations.length) {
        throw new Error('No organisation loaded - run "foctl org load" (or create one with "foctl org new")');
    }
    cmdData = cmdData || {};
    // a name passed on the command line that isn't in the local data would otherwise fall through to a picker
    // that can't offer it
    if (cmdData.organisation && !organisations.includes(cmdData.organisation)) {
        throw new Error(`Organisation ${cmdData.organisation} isn't in your local data - run "foctl org load" (it must be one you own or are a member of)`);
    }
    if (!organisations.includes(cmdData.organisation)) {
        Object.assign(cmdData, await this.prompt({
            type: "list",
            name: "organisation",
            default: "ONE-FE",
            message: "Select organisation",
            choices: organisations
        }));
    }

    if (!skipApp) {
        const apps = Object.keys(foJson[cmdData.organisation].apps || {});
        if (!apps.length) {
            throw new Error(`No apps loaded for ${cmdData.organisation} - run "foctl app load ${cmdData.organisation}"`);
        }
        if (cmdData.appName && !apps.includes(cmdData.appName)) {
            throw new Error(`Application ${cmdData.appName} isn't loaded for ${cmdData.organisation} - run "foctl app load ${cmdData.organisation}"`);
        }
        if (!apps.includes(cmdData.appName)) {
            Object.assign(cmdData, await this.prompt({
                type: "list",
                name: "appName",
                message: "Select application",
                default: "FO-SITE-BUILDER",
                choices: apps
            }));
        }
    }

    const deployments = await freshDeployments(foJson, cmdData);
    if (deployments.length) {
        const envs = { default: null };
        for (const deployment of deployments) {
            const host = ((deployment.instance || {}).domains || [])[0]?.name;
            if (deployment.standalone && deployment.instance && deployment.instance.id && host) {
                envs[deployment.envName] = host;
            }
        }

        // --appEnv answers it, else the target's "deployment"; "env" is taken by --env (the foctl environment)
        const fromTarget = targetDeployment(envs);
        const { appEnv } = fromTarget ? { appEnv: fromTarget } : await this.prompt([{
            type: "list",
            choices: Object.keys(envs),
            default: 'default',
            message: "Select Environment",
            name: "appEnv"
        }]);
        cmdData.env = envs[appEnv];
    }

    return cmdData;
};

exports.validate = {
    numbers: function(input) {
        const done = this.async();
        if (!/[0-9]/.test(input)) {
            return done('Only numbers are allowed')
        }

        done(null, true);
    }
}


exports.promptName = async (lists) => {
    const { name } = await this.prompt(!lists ? ({
        type: "input",
        name: "name",
        default: "Sample Name",
        "message": "Enter a name"
    }) : ({
        type: "list",
        name: "name",
        choices: lists,
        "message": "Please select from list"
    }));

    return name;
}