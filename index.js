#!/usr/bin/env node
const env = require('./core/env');
const { orgAndAppQuest } = require('./core/prompt');
const project = require('./core/project');
const { color, log } = require('./core/ui');
const commandName = env.args._[2];
let otherArgs = env.args._.splice(3);
const scriptPath = `./core/actions/${commandName}`;
const { KNOWN_COMMANDS: knownCommands, listActions, resolveHandler } = require('./core/dispatcher');

const printCommandList = (title, commands) => {
    log.plain();
    log.title(title);
    log.list(commands);
};

const main = async () => {
    try {
        if (!commandName || !knownCommands.includes(commandName)) {
            const err = new Error(commandName ? `Unknown command ${color.yellow(`<${commandName}>`)}` : 'Missing command');
            err.code = 'ERR_FOCTL_USAGE';
            throw err;
        }
        const cmd = require(scriptPath);
        let { fn, methodName, invalid, path, namespace, otherArgs: remainingArgs } = resolveHandler(cmd, otherArgs);
        otherArgs = remainingArgs;

        if (typeof fn != 'function') {
            const commandPath = [commandName, ...path].join(' ');
            const options = listActions(namespace || cmd);
            if (invalid) log.error(`Action ${color.yellow(`<${methodName}>`)} does not exist for ${color.cyan(commandPath)}`);
            printCommandList('Available options:', options.map(c => `${color.cyan('foctl')} ${commandPath} ${color.bold(c)}`));
            return;
        }

        // trigger instance
        let orgAndApp = null;
        if (cmd.withInstance) {
            if (!cmd.withInstance.skip.includes(methodName)) {
                let instance = { organisation: otherArgs.shift(), appName: otherArgs.shift() };
                if (!instance.organisation && env.args.organisation === undefined) {
                    const fromProject = project.instanceFromProject(project.read());
                    if (fromProject) {
                        // --appName still picks another app of the project's organisation
                        instance = Object.assign(fromProject, env.args.appName !== undefined ? { appName: undefined } : {});
                        log.info(`Using ${[instance.organisation, instance.appName].filter(Boolean).join('/')} from ${project.FILE}`);
                    }
                }
                if (!instance.organisation) log.info('Select env instance');
                orgAndApp = await orgAndAppQuest(cmd.withInstance.action[methodName], instance);
                otherArgs.unshift(orgAndApp);
            }
        }

        // every action is awaited here, so a failure anywhere becomes one error line and a non-zero exit code
        await fn.apply(cmd, otherArgs);
    } catch (e) {
        if (typeof log.progressEnd === 'function') log.progressEnd();
        log.error((e && (e.message || (typeof e === 'string' ? e : JSON.stringify(e)))) || 'Unknown error');
        if (e && e.code === 'ERR_FOCTL_USAGE') {
            printCommandList('Available commands:', knownCommands.map(t => `${color.cyan('foctl')} ${color.bold(t)}`));
        }
        process.exitCode = 1;
    }
};

main();
