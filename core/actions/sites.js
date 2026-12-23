const fs = require('fs');
const httpClient = require('../http');
const siteDistPath = './dist.zip';
const utils = require('../utils');
const foJson = utils.foJson.get();
const { prompt } = require('../prompt');
const { args } = require('../env');
const { log } = require('../ui');
const project = require('../project');

const getSitesInfo = (orgAndApp, fallback = null, name) => {
    const siteObject = foJson[orgAndApp.organisation].apps[orgAndApp.appName].sites;
    if (siteObject) {
        return (name ? siteObject[name] : siteObject)
    }
    return fallback;
};

const uploadQuestions = async (currentVersion) => prompt([{
    type: "confirm",
    name: "cleanWorkSpace",
    default: true,
    "message": "Clean work space before upload (Default: YES)"
},
{
    type: "input",
    name: "filePath",
    default: siteDistPath,
    "message": "Enter file path"
},
{
    type: "input",
    name: "version",
    default: currentVersion,
    "message": "Version (files will be written to this folder)"
},
{
    type: "input",
    name: "changeLog",
    default: "Initial commits...",
    "message": "Enter changeLog for this upload"
},
{
    type: "confirm",
    name: "useAsRoot",
    default: true,
    "message": "Use current version as root (default: YES)"
},
{
    type: "confirm",
    name: "compress",
    default: true,
    "message": "Compress before upload (default: YES)"
}
]);

const compressionDetailsQuestions = [
    {
        type: "input",
        name: "dirPath",
        default: "dist",
        "message": "Enter Source path"
    }
];

const promptSiteName = async (orgAndApp, blankInput) => {
    const sites = Object.keys(getSitesInfo(orgAndApp, {}));
    if (!blankInput && !sites.length) {
        throw new Error('No sites created - create one with "foctl sites new"');
    }

    const { name } = await prompt(blankInput ? ({
        type: "input",
        name: "name",
        default: orgAndApp.appName,
        "message": "Enter site name"
    }) : ({
        type: "list",
        name: "name",
        choices: sites,
        "message": "Select site"
    }));

    return name;
}

/**
 *
 * @param {*} orgAndApp
 * @param {*} name
 * @param {*} remove
 * @param {*} config
 * @param {*} skipSave
 */
function updateSiteInfo(orgAndApp, name, remove, config, skipSave = false) {
    const appData = foJson[orgAndApp.organisation].apps[orgAndApp.appName];
    if (appData && !appData.sites) {
        appData.sites = {};
    }

    if (!remove) {
        appData.sites[name] = { ...orgAndApp, ...config };
    } else {
        delete appData.sites[name]
    }

    if (!skipSave)
        utils.foJson.set(foJson);
}

class Sites {
    static withInstance = {
        skip: [],
        action: {
            deploy: false,
            new: false,
            rm: false,
            load: false,
            rename: false,
            list: false,
            push_config: false,
            drop_artefact: false
        }
    };
    /**
     *
     * @param {*} organisation
     * @param {*} appName
     * @returns
     */
    static async deploy(orgAndApp) {
        const config = project.read();
        if (config) project.validate(config);
        const projectSites = project.siteNames(config);
        if (args.name === undefined && projectSites.length === 1) args.name = projectSites[0];
        const name = await promptSiteName(orgAndApp);
        // saved answers count as flags; flags passed on this run win
        Object.entries(project.siteDeployDefaults(config, name))
            .forEach(([key, value]) => { if (args[key] === undefined) args[key] = value; });
        const siteObject = getSitesInfo(orgAndApp, null, name);
        const answers = await uploadQuestions(siteObject.version);
        const cleanup = () => {
            if (answers.compress && fs.existsSync(answers.filePath)) fs.unlinkSync(answers.filePath);
        };
        const onDeployed = res => {
            cleanup();
            log.success(`${name} ${answers.version} deployed${res && res.message ? `: ${res.message}` : ''}`);
        };
        const onFailed = err => {
            cleanup();
            log.error(`Deploy of ${name} ${answers.version} failed: ${(err && err.message) || err || 'no response'}`);
            process.exitCode = 1;
        };

        const upload = () => {
            if (!fs.existsSync(answers.filePath)) {
                log.error("File doesn't exists");
                return null;
            }

            log.step('Deploying artefact....');
            const payLoad = {
                formData: {
                    'files[]': fs.createReadStream(answers.filePath),
                    site: name,
                    type: 'fileUpload',
                    version: answers.version,
                    changeLog: answers.changeLog,
                    cleanWorkSpace: String(answers.cleanWorkSpace),
                    useAsDefault: String(answers.useAsRoot)
                }
            };

            httpClient('POST', '/sites/file/upload', payLoad, orgAndApp).then(
                onDeployed,
                onFailed
            );
        }

        if (answers.compress) {
            const compressionDetails = await prompt(compressionDetailsQuestions);
            const archiver = require('../archiver');
            log.step(`Compressing dist from ${compressionDetails.dirPath} -> ${answers.filePath}`)
            archiver({
                filePath: answers.filePath,
                destPath: answers.version,
                ...compressionDetails
            }).then(upload, err => {
                log.error(`Error compressing file: ${err}`);
            });
        } else {
            upload();
        }
    }

    static async new(orgAndApp) {
        const name = await promptSiteName(orgAndApp, true);
        const response = await httpClient('PUT', '/sites/create', { name }, orgAndApp)
            .catch(log.fail);

        if (response) {
            updateSiteInfo(orgAndApp, name, false, response);
            log.success(`${name} site created successfully!`);
        }
    }

    static async rm(orgAndApp) {
        const name = await promptSiteName(orgAndApp);

        const response = await httpClient('DELETE', '/sites/remove', { name }, orgAndApp)
            .catch(log.fail)
        if (response) {
            updateSiteInfo(orgAndApp, name, true);
            log.success(`${name} site deleted successfully!`);
        }
    }

    static async load(orgAndApp) {
        const response = await httpClient('GET', '/sites/list', null, orgAndApp)
            .catch(log.fail)
        if (response) {
            const sitesObject = getSitesInfo(orgAndApp);
            const siteNames = Object.keys(sitesObject);
            const loaded = [];
            response.forEach(site => {
                updateSiteInfo(orgAndApp, site.name, false, site);
                loaded.push(site.name);
            });

            // remove the sites from configuration
            siteNames.forEach(name => {
                if (!loaded.includes(name)) {
                    delete sitesObject[name];
                    log.step(`Removing ${name} site`);
                }
            });
            utils.foJson.set(foJson);
            log.success('Site repository updated successfully!');
        }
    }

    static async rename(orgAndApp, newName) {
        const name = await promptSiteName(orgAndApp);
        const sitesObject = getSitesInfo(orgAndApp);
        if (newName && sitesObject) {
            if (sitesObject[newName]) {
                return log.error(`Sitename already exists, please enter a different name`);
            }

            const response = await httpClient('PUT', '/sites/rename', {
                current: name,
                new: newName
            }, orgAndApp).catch(log.fail);

            if (response) {
                sitesObject[newName] = sitesObject[name];
                delete sitesObject[name];
                utils.foJson.set(foJson);
                return log.success(`Site ${name} renamed -> ${newName}`);
            }
        }
    }

    static async list(orgAndApp) {
        const sitesObject = getSitesInfo(orgAndApp, {});
        const sites = Object.keys(sitesObject).map(site => `${site} . ${sitesObject[site].active ? 'on' : 'off'}line`);
        log.title('Sites:');
        log.list(sites);
    }

    /**
     * use --configPath=FILE_PATH to upload config from a file
     * @param {*} organisation
     * @param {*} appName
     */
    static async push_config(orgAndApp) {
        const name = await promptSiteName(orgAndApp);
        const sitesObject = getSitesInfo(orgAndApp);
        const postData = sitesObject[name];
        if (args.configPath) {
            const configMap = utils.readFile(args.configPath, true);
            if (configMap) {
                Object.assign(postData, { configMap });
            }
        }

        const response = await httpClient('PUT', '/sites/update', { name, configMap: postData.configMap, configOnly: true }, orgAndApp)
            .catch(log.fail);
        if (response && response.update) {
            log.success(`Site config updated`);
            utils.foJson.set(foJson);
            return;
        }

        log.error(`Failed to update site config, please try again`);
    }

    static async drop_artefact(orgAndApp) {
        const site = await promptSiteName(orgAndApp);
        const siteObject = getSitesInfo(orgAndApp, null, site);
        if (siteObject) {
            const versions = siteObject._versions;
            const { version } = await prompt([{
                type: "list",
                name: "version",
                default: "1.0.0",
                "message": "Select version to remove",
                choices: Object.keys(versions)
            }]);

            const response = await httpClient('DELETE', '/sites/remove/version', { site, version }, orgAndApp)
                .catch(log.fail);
            if (response) {
                delete siteObject._versions[version];
                // remove the site from version list
                log.success(`Site artefact removed`);
                utils.foJson.set(foJson);
                return;
            }
        }
    }
}

module.exports = Sites;
