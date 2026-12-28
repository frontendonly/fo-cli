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
const fs = require('fs');
const project = require('../project');
const backend = require('../backend');

// the project's own routes: backend/api/routes.json, else what the target has published (GET /functions)
async function projectRoutes(config, to) {
    if (!config) return {};
    const file = path.join(project.backendDir(config), backend.LAYOUT.routes);
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    const name = String(to || project.DEFAULT_TARGET);
    log.info(`No ${path.relative(process.cwd(), file) || file} - using the routes ${config.app} has published on "${name}"`);
    const app = await require('./backend').appFor(config, name);
    return require('../backend-api').fetchRoutes(app);
}

// flags win over fo.project.json apiSpec; a project path is relative to the project, a flag to where foctl runs
function specOptions(config) {
    const saved = (config && config.apiSpec) || {};
    const fromProject = value => value && path.resolve(config.root, value);
    const defaultClient = path.join('.api', 'api.client.json');
    const client = args.client === true ? defaultClient : args.client;
    return {
        out: args.out ? path.resolve(String(args.out)) : (fromProject(saved.out) || path.resolve(path.join('.api', 'api.json'))),
        client: client ? path.resolve(String(client)) : fromProject(saved.client === true ? defaultClient : saved.client),
        docs: args.docs || saved.docs,
        to: args.to || saved.to
    };
}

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
     *   foctl api spec [--out=.api/api.json] [--client[=.api/api.client.json]] [--to=<target>] [--check] [--public] [--docs=https://docs.example.com]
     * --check writes nothing and exits 1 when a file is out of date; --public keeps unprotected routes only;
     * --client also writes what an app bundles: routing fields only, plus the project's backend/api/routes.json
     * (or, without that file, the routes the --to target has published). fo.project.json apiSpec {out, client, docs, to} sets defaults.
     */
    static async spec() {
        const config = project.read();
        const options = specOptions(config);
        const out = options.out;
        const docs = options.docs || env.config.docsHost || apiSpec.docsHostFrom(env.config.apiHost);
        const next = apiSpec.flattenSpec(await apiSpec.fetchSpec(docs), { publicOnly: !!args.public });
        const files = [{ file: out, routes: next }];
        if (options.client) {
            files.push({ file: options.client, routes: apiSpec.clientRoutes(next, apiSpec.appRoutes(await projectRoutes(config, options.to))) });
        }

        const results = files.map(({ file, routes }) => {
            const current = apiSpec.readRoutes(file);
            const diff = apiSpec.diffRoutes(current, routes);
            const changes = diff.added.length + diff.removed.length + diff.changed.length;
            return { file, routes, diff, upToDate: !changes && current.length === routes.length };
        });

        if (log.jsonMode) log.json(results.length === 1
            ? { file: out, docs, routes: next.length, ...results[0].diff, upToDate: results[0].upToDate }
            : { docs, files: results.map(r => ({ file: r.file, routes: r.routes.length, ...r.diff, upToDate: r.upToDate })) });

        const label = file => path.relative(process.cwd(), file) || file;
        for (const result of results) {
            if (result.upToDate) {
                log.success(`${label(result.file)} is up to date (${result.routes.length} routes)`);
                continue;
            }
            for (const [name, items] of [['added', result.diff.added], ['removed', result.diff.removed], ['changed', result.diff.changed]]) {
                if (items.length) {
                    log.info(`${label(result.file)} ${name} (${items.length})`);
                    log.list(items);
                }
            }
        }

        const stale = results.filter(result => !result.upToDate);
        if (!stale.length) return;
        if (args.check) {
            log.fail(`${stale.map(r => r.file).join(', ')} out of date - run "foctl api spec" to update`);
            return;
        }

        for (const result of stale) {
            apiSpec.writeRoutes(result.file, result.routes);
            log.success(`Wrote ${result.routes.length} routes to ${result.file}`);
        }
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