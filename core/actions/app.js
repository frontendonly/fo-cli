const fs = require('fs');
const utils = require('../utils');
const foJson = utils.foJson.get();
const session = require('../session');
const push = require('../apis/push');
const httpClient = require('../http');
const { prompt, validate } = require('../prompt');
const fetch = require('../apis/fetch');
const { log } = require('../ui');
const Transfer = require('../transfer');
const appStorage = ['F1 (Free 100MB)', 'F2 (3 GB)'];
const organisations = Object.keys(foJson);

function addToStorage(appName, data) {
    const apps = foJson[data.organisation].apps;
    if (!apps[appName]) {
        data.sites = {};
        data.apis = [];
        data.config = null;
        apps[appName] = data;
        const appPath = utils.getPath(data.organisation, appName);
        fs.mkdirSync(appPath, { recursive: true });
        ['functions', 'functions/controller', 'functions/hooks', 'templates'].forEach(filePath => {
            fs.mkdirSync(`${appPath}/${filePath}`);
        });
    } else {
        Object.assign(apps[appName], data);
    }
    utils.foJson.set(foJson);
}

function rmFromStorage(orgName, appName) {
    delete foJson[orgName].apps[appName];
    fs.rmSync(utils.getPath(orgName, appName), { recursive: true });
    utils.foJson.set(foJson);
}
class Apps {
    static withInstance = {
        skip: ['new'],
        action: {
            rm: false,
            info: false,
            conf: false,
            load: true,
            check_and_update: false,
            list: true,
            export: false,
            import: false,
            promote: false
        }
    };

    static async export(orgAndApp) {
        await Transfer.export(orgAndApp);
    }

    static async import(orgAndApp, filePath) {
        await Transfer.import(orgAndApp, filePath);
    }

    static async promote(orgAndApp) {
        await Transfer.promote(orgAndApp);
    }

    static async new() {
        if (!organisations.length) {
            log.warn('Please create an organisation before creating app');
            return;
        }

        var questions = [{
            type: "input",
            message: "Application name:",
            name: "db_name",
            validate: function (input) {
                const done = this.async();
                if (!new RegExp("^[a-zA-Z0-9-]+$").test(input)) {
                    done('Only alpha-numeric allowed');
                    return;
                }
                done(null, true)
            }
        },
        {
            type: "input",
            message: "Version (numbers only):",
            name: "version",
            default: 1,
            validate: function (input) {
                const done = this.async();
                if (!(/[0-9.]+$/g.test(input))) {
                    done('Only numbers allowed');
                    return;
                }

                done(null, true)
            }
        },
        {
            type: "list",
            choices: appStorage,
            default: 2,
            message: "Select storage",
            name: "storage"
        },
        {
            type: "input",
            message: "Description:",
            name: "version"
        },
        {
            type: "list",
            choices: organisations,
            message: "Select organisation:",
            name: "organisation"
        },
        {
            type: "confirm",
            message: "In market place:",
            default: true,
            name: "in_market"
        }
        ]

        const numRows = require('../apis/num_rows');
        const answers = await prompt(questions);
        const isExists = await numRows({
            db_name: answers.db_name,
            organisation: answers.organisation
        }, { tableName: 'user_db' });
        if (!isExists) {
            const sessionData = session.get();
            answers.UID = sessionData.userId;
            answers.storage = appStorage.indexOf(answers.storage);
            answers.payment_frequency = 1;
            const response = await push(answers, 'insert', {
                tableName: 'user_db'
            });

            if (response.result) {
                answers.id = response.uuids[0];
                addToStorage(answers.db_name, answers);
                log.success(`Created app ${answers.db_name}`);
            }
        } else {
            log.error(`Application ${answers.db_name} already exists`);
        }
    }

    static async rm(orgAndApp) {
        const appData = foJson[orgAndApp.organisation].apps[orgAndApp.appName];
        const sessionData = session.get();
        if (sessionData.userId !== appData.UID) {
            log.error(`Unable to remove app ${orgAndApp.appName}`);
            return;
        }

        log.step(`Deleting app ${orgAndApp.appName}...`);
        const response = await push(appData.id, 'delete', {
            tableName: 'user_db'
        });

        if (response.result) {
            rmFromStorage(orgAndApp.organisation, orgAndApp.appName);
            log.success(`App removed`);
        } else {
            log.error('[App:rm] Unable to remove app from server');
        }
    }

    static async info(orgAndApp) {
        const response = await httpClient('GET', '/application/info', null, orgAndApp);
        if (!response) throw new Error('No application info returned');
        const size = v => utils.sizeConversion(Number(v) || 0);
        const SIZES = ['disk'];
        const quota = (type, q) => {
            const unlimited = q.limit === -1 || q.limit === 'unlimited';
            const fmt = SIZES.includes(type) ? size : v => v;
            return `   ${type.padEnd(14)}${fmt(q.used || 0)} of ${unlimited ? 'unlimited' : fmt(q.limit || 0)}`;
        };
        const storage = Object.entries(response.storageBreakdown || {}).map(([k, v]) => (v && typeof v === 'object')
            ? `   ${k.padEnd(14)}${size(v.totalSize)}\n` + (v.tables || []).map(tb => `     ${String(tb.name).padEnd(12)}${size(tb.size)}`).join('\n')
            : `   ${k.padEnd(14)}${size(v)}`);
        const quotas = Object.entries((response.info || {}).config || {}).map(([type, q]) => quota(type, q || {}));
        const versions = response.versions || {};
        const date = ms => ms ? new Date(Number(ms)).toISOString().slice(0, 10) : '-';
        log.plain([
            '',
            `> APP_KEY       ${response.apiKey || '-'}`,
            `> App version   ${versions.app || '-'} (core ${versions.core || '-'})`,
            `> Published     ${response.published ? 'Yes' : 'No'}`,
            `> Plan          ${response.isFree ? 'Free' : 'Paid plan'}${response.paid ? '' : ' (unpaid)'}`,
            `> Period        ${date((response.info || {}).start_date)} to ${date((response.info || {}).end_date)}`,
            '> Usage',
            ...quotas,
            '> Storage',
            ...storage,
            ''
        ].join('\n'));
    }

    static async conf(orgAndApp) {
        const appData = foJson[orgAndApp.organisation].apps[orgAndApp.appName];
        const postData = await prompt([{
            type: "input",
            name: "access_token_time",
            message: "Access token limit (seconds)",
            default: (appData.config && appData.config['access_token_time'] || 1500),
            validate: validate.numbers
        },
        {
            type: "input",
            name: "refresh_token_time",
            default: (appData.config && appData.config['refresh_token_time'] || 2592000),
            message: "refresh token limit (seconds)",
            validate: validate.numbers
        },
        {
            type: "input",
            name: "maximumTokenPerUser",
            message: "Maximum token per user",
            default: (appData.config && appData.config['maximumTokenPerUser'] || 1),
            validate: validate.numbers
        }
        ]);

        // prompts return text; the route types these as numbers
        Object.keys(postData).forEach(key => { postData[key] = Number(postData[key]); });
        const response = await httpClient('PUT', '/application/configuration', postData, orgAndApp)
            .catch(log.fail);

        if (response) {
            appData.config = Object.assign((appData.config || {}), postData);
            addToStorage(orgAndApp.appName, appData, true);
            log.success(`App configuration updated`);
        }
    }

    static async load(orgAndApp) {
        const sessionData = session.get(true);
        const apps = await fetch([{ organisation: orgAndApp.organisation, UID: sessionData.userId }], { tableName: "user_db" })
            .catch(log.fail);
        if (apps) {
            apps.forEach(app => {
                // app._data.id = app._ref;
                addToStorage(app.db_name, app);
            });
            log.success('Apps updated');
        }
    }

    static async check_and_update(orgAndApp) {
        const response = await httpClient('POST', '/application/update/check', { overrideSchemaIfNewer: true }, orgAndApp)
            .catch(log.fail);

        if (response) {
            log.plain(response);
        }
    }

    static async list(orgAndApp) {
        const apps = foJson[orgAndApp.organisation].apps;
        const appNames = Object.keys(apps);
        if (!appNames.length) return log.warn(`No apps created!`);
        const rows = appNames.map(name => {
            const app = apps[name];
            return [
                name,
                app.version ?? '',
                appStorage[app.storage] || 'F3 Custom',
                app.metadata?.type || '',
                app.paid ? 'yes' : 'no',
                app.in_market ? 'yes' : 'no',
                app.metadata?.deployments?.length || 0
            ];
        });
        log.title('Apps:');
        log.table(['NAME', 'VERSION', 'STORAGE', 'TYPE', 'PAID', 'MARKET', 'ENVS'], rows);
    }
}

module.exports = Apps;