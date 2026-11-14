const path = require('path');
const httpClient = require('../http');
const utils = require('../utils');
const foJson = utils.foJson.get();
const { prompt } = require('../prompt');
const authTypes = ['Basic', 'Bearer', 'Any'];
const { args } = require('../env');
const { log } = require('../ui');
const env = require('../env');
const apiSpec = require('../api-spec');

const getAppApis = orgAndApp => foJson[orgAndApp.organisation].apps[orgAndApp.appName].apis;
const getDiffs = (a, b) => {
    const keys = b.map(api => `${api.METHOD}${api.URL}`);
    return a.filter(api => !keys.includes(`${api.METHOD}${api.URL}`));
};

/**
 * 
 * @param {*} orgAndApp 
 * @param {*} apis 
 * @param {*} remove 
 */
function writeApi(orgAndApp, apis, remove) {
    const appConfig = foJson[orgAndApp.organisation].apps[orgAndApp.appName];
    if (!appConfig.apis) {
        appConfig.apis = []
    }
    const existigApis = appConfig.apis.map(api => `${api.METHOD}${api.URL}`);
    const addApi = api => {
        const index = existigApis.indexOf(`${api.METHOD}${api.URL}`);
        if (index > -1) {
            appConfig.apis[index] = api;
        } else {
            appConfig.apis.push(api);
        }
    };

    if (!remove) {
        if (Array.isArray(apis)) {
            apis.forEach(addApi);
        } else {
            addApi(apis)
        }
    } else {
        const index = existigApis.indexOf(apis);
        if (index > -1) {
            appConfig.apis.splice(index, 1);
        }
    }

    // save the json
    utils.foJson.set(foJson);
}

class Apis {
    static withInstance = {
        // spec reads the platform's route list, not one app's
        skip: ['spec'],
        action: {
            create: false,
            rm: false,
            list: false,
            load: false,
            publish: false
        }
    };

    /**
     * Writes the platform's route list to a project's .api/api.json from the docs server's live spec.
     *   foctl api spec [--out=.api/api.json] [--check] [--public] [--docs=https://docs.example.com]
     * --check writes nothing and exits 1 when the file is out of date; --public keeps unprotected routes only.
     */
    static async spec() {
        const out = path.resolve(args.out || path.join('.api', 'api.json'));
        const docs = args.docs || env.config.docsHost || apiSpec.docsHostFrom(env.config.apiHost);
        const next = apiSpec.flattenSpec(await apiSpec.fetchSpec(docs), { publicOnly: !!args.public });
        const current = apiSpec.readRoutes(out);
        const diff = apiSpec.diffRoutes(current, next);
        const changes = diff.added.length + diff.removed.length + diff.changed.length;
        const summary = { file: out, docs, routes: next.length, ...diff, upToDate: !changes && current.length === next.length };

        if (log.jsonMode) log.json(summary);
        if (summary.upToDate) {
            log.success(`${path.relative(process.cwd(), out) || out} is up to date (${next.length} routes)`);
            return;
        }

        for (const [label, items] of [['added', diff.added], ['removed', diff.removed], ['changed', diff.changed]]) {
            if (items.length) {
                log.info(`${label} (${items.length})`);
                log.list(items);
            }
        }

        if (args.check) {
            log.fail(`${out} is out of date - run "foctl api spec" to update it`);
            return;
        }

        apiSpec.writeRoutes(out, next);
        log.success(`Wrote ${next.length} routes to ${out}`);
    }

    static async load(orgAndApp){
        const response = await httpClient('GET', '/application/api', null, orgAndApp)
            .catch(log.fail);

        if (response) {
            log.success(`Loaded ${response.length} api(s)`);
            if (args.checkDiff) {
                const localApis =  getAppApis(orgAndApp);
                const localDiffs = getDiffs(localApis, response);
                if (localDiffs.length) {
                    log.info(`Found ${localDiffs.length} api(s) in local that are not in server - run "foctl api publish" to make them live`);
                    for(const api of localDiffs) {
                        await httpClient('POST', '/functions', api, orgAndApp)
                            .catch(log.fail);
                    }
                }
            }
            
            writeApi(orgAndApp, response);
            this.list(orgAndApp);
        }
    }
    
    static async create(orgAndApp){
        const questions = [{
                type: "list",
                name: "METHOD",
                choices: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
                validate: function(input) {
                    const done = this.async();
                    if (!input) {
                        done('Please select a choice');
                        return;
                    }
    
                    done(null, true);
                },
                message: "Please select http method"
            },
            {
                type: "input",
                name: "URL",
                message: "Enter url",
                validate: function(input) {
                    const done = this.async();
                    if (!new RegExp("/+([a-zA-Z/])+").test(input)) {
                        done('You have entered an input url');
                        return;
                    }
    
                    done(null, true);
                }
            },
            {
                type: "list",
                name: "AUTH_TYPE",
                choices: authTypes,
                message: "Select auth type",
                default: 1
            },
            {
                type: "confirm",
                name: "PROTECTED_API",
                default: false,
                message: "Protected"
            },
            {
                type: "checkbox",
                name: "ROLES",
                message: "Select ROLES that can access this api (optional)",
                choices: ['ROLE_USER', 'ROLES_ADMIN', 'ROLES_SUPER_ADMIN']
            },
            {
                type: "confirm",
                name: "NO_CTRL",
                default: false,
                message: "Select yes to stop class generation"
            },
            {
                type: "input",
                name: "description",
                message: "Enter api description (optional)"
            }
        ];
    
        const postData = await prompt(questions);
        postData.METHOD = postData.METHOD.toLowerCase();
        postData.AUTH_TYPE  = authTypes.indexOf(postData.AUTH_TYPE);
        const response = await httpClient('POST', '/functions', postData, orgAndApp)
            .catch(log.fail);

        if (response) {
            log.success(`Api created ${postData.METHOD}${postData.URL} as a draft - run "foctl api publish" to make it live`)
            writeApi(orgAndApp, postData);
        }
    }

    static async rm(orgAndApp){
        const apis = getAppApis(orgAndApp);
        if (apis && apis.length) {
            const choices = apis.map(api => `${api.METHOD}${api.URL}`);
            const { api } = await prompt({
                name: "api",
                type: "list",
                choices
            });
            const postData  = apis[choices.indexOf(api)];
            const response = await httpClient('DELETE', '/functions', { URL: postData.URL, METHOD: postData.METHOD }, orgAndApp)
                .catch(log.fail);

            if (response) {
                log.success(`Api removed ${api} in the draft - run "foctl api publish" to make it live`)
                writeApi(orgAndApp, api, true);
            }
        } else {
            log.warn(`No apis created yet, please load from server or create a new one`);
        }
    }


    // API route changes are drafts until published
    static async publish(orgAndApp){
        const response = await httpClient('POST', '/functions/publish', {}, orgAndApp)
            .catch(log.fail);
        if (response) log.success('Api changes published');
    }

    static async list (orgAndApp){
        const apis = getAppApis(orgAndApp);
        if (apis){
            const list = apis.map(item => `${item.METHOD.toUpperCase()}${item.URL} : AuthType<${authTypes[item.AUTH_TYPE] || item.AUTH_TYPE}>`);
            log.title('APIs:');
            log.list(list);
        }
    }
}

module.exports = Apis;