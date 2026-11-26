const httpClient = require('../http');
const utils = require('../utils');
const foJson = utils.foJson.get();
const { editor, promptName } = require('../prompt');
const { log } = require('../ui');
const getAppApis = orgAndApp => {
    const apis = foJson[orgAndApp.organisation].apps[orgAndApp.appName].apis;
    return (apis || []).filter(item => !item.NO_CTRL).map(item => item.CTRL_NAME);
}

const pushController = async (orgAndApp, apiName) => {
    const code = utils.readFile(utils.getPath(utils.appFilePath(orgAndApp, 'functions/controller', apiName, '.php')));
    if (code != null) {
        const response = await httpClient('PUT', '/functions/implementation', { CTRL_NAME: utils.safeSegment(apiName), ext: 'php', method: 'post', code }, orgAndApp)
            .catch(log.fail);
        if (response) {
            log.success(`Controller ${apiName} saved`);
        } else {
            log.error(`Unable to save controller ${apiName}`);
        }
    } else {
        log.warn('Nothing to push');
    }
};

class Controllers {
    static withInstance = {
        skip: [],
        action: {
            push: false,
            push_all: false,
            rm: false,
            list: false,
            load: false
        }
    };

    static async load(orgAndApp){
        const apis = getAppApis(orgAndApp);
        for (const api of apis) {
            try {
                const localPath = utils.appFilePath(orgAndApp, 'functions/controller', api, '.php');
                const { content } = await httpClient('GET', '/functions/implementation', { CTRL_NAME: utils.safeSegment(api), ext: 'php', method: 'get' }, orgAndApp);
                if (content) {
                    log.success(`Contents loaded for ${api} controller`);
                    utils.writeFile(localPath, content);
                }
            } catch (e) {
                log.error(`Failed to load ${api} content: ${e.message || e}`);
                process.exitCode = 1;
            }
        }
    };
    
    static async push (orgAndApp){
        const apis = getAppApis(orgAndApp);
        const apiName = await promptName(apis);
        await pushController(orgAndApp, apiName);
    }
    
    static async push_all(orgAndApp){
        const apis = getAppApis(orgAndApp);
        for(const api of apis) {
            await pushController(orgAndApp, api);
        }
    }
}

module.exports = Controllers;