const fs = require('fs');
const utils = require('../utils');
const foJson = utils.foJson.get();
const session = require('../session');
const push = require('../apis/push');
const { prompt } = require('../prompt');
const fetch = require('../apis/fetch');
const { log } = require('../ui');

function getOrgByEnv() {
    const orgs = Object.keys(foJson);
    const sessionData = session.get(true);
    const userId = sessionData.userId;
    return orgs.filter(org => foJson[org].UID == userId);
}

function addToStorage(orgName, data) {
    if (!foJson[orgName]) {
        foJson[orgName] = {
            created: +new Date,
            teams: [],
            apps: {},
            ...data
        };
        fs.mkdirSync(utils.getPath(orgName), { recursive: true });
    } else {
        Object.assign(foJson[orgName], data);
    }

    utils.foJson.set(foJson);
}

function rmFromStorage(orgName) {
    delete foJson[orgName];
    fs.rmSync(utils.getPath(orgName), { recursive: true })
    utils.foJson.set(foJson);
}

class Org {
    static async new() {
        const numRows = require('../apis/num_rows');
        const answers = await prompt([{
            type: "input",
            name: "organisation",
            "message": "Enter organisation"
        }]);

        if (answers.organisation) {
            const msg = `Organisation ${answers.organisation} already exists please enter a new name`;
            if (foJson && foJson.hasOwnProperty(answers.organisation)) {
                log.error(msg);
            } else {
                const isExists = await numRows({
                    name: answers.organisation
                }, { tableName: 'organisation' });
                if (!isExists) {
                    const sessionData = session.get();
                    var postData = [{
                        name: answers.organisation,
                        created: +new Date,
                        UID: sessionData.userId,
                        pending: false,
                        members: [{
                            email: sessionData.userInfo.email,
                            role: 'ROLE_SUPER_ADMIN',
                            created: +new Date,
                            name: sessionData.userInfo.name || sessionData.userInfo.email.split('@')[0],
                            userId: sessionData.userId
                        }]
                    }];

                    const response = await push(postData, 'insert', {
                        tableName: 'organisation'
                    });

                    if (response.result) {
                        postData.id = response.uuids[0];
                        addToStorage(answers.organisation, postData);
                        log.success(`Created ${answers.organisation}`)
                    }
                } else {
                    log.error(msg);
                }
            }
        }
    }

    static async rm() {
        const orgByEnv = getOrgByEnv();
        const answers = await prompt([{
            type: "list",
            name: "organisation",
            choices: orgByEnv,
            "message": "Select organisation to delete"
        }]);

        if (answers.organisation) {
            var data = foJson[answers.organisation];
            const sessionData = session.get();
            if (sessionData.userId !== data.UID) {
                log.error(`Unable to remove organisation ${answers.organisation}`);
                return;
            }

            const response = await push(data.id, 'delete', {
                tableName: 'organisation'
            });

            if (response.result) {
                const appIds = Object.keys(data.apps || {}).map(app => data.apps[app].id);
                rmFromStorage(answers.organisation);
                if (appIds.length) {
                    log.step('Removing all apps...');
                    await push(appIds, 'delete', {
                        tableName: 'user_db'
                    });
                }
                log.success(`Organisation ${answers.organisation} removed`);
            } else {
                log.error(`Unable to remove organisation ${answers.organisation}`);
            }
        }
    }

    static async load() {
        const sessionData = session.get(true);
        if (!sessionData) return log.error(`Session does not exists, please login to continue "foctl login"`);
        const UID = sessionData.userId;
        const email = sessionData.userInfo.email;

        const orgs = await fetch([
            { UID },
            { email },
            {
                members: {
                    type: '$find',
                    expressions: [{ UID }, { email }]
                }
            }], { tableName: "organisation" })
            .catch(log.fail);
        if (orgs) {
            orgs.forEach(org => addToStorage(org.name, org));
            log.success('Organisation updated');
        }
    }

    static async list() {
        const orgByEnv = getOrgByEnv();
        const rows = orgByEnv.map(name => {
            const org = foJson[name];
            return [
                org.name,
                org.role || '',
                Object.keys(org.apps || {}).length,
                (org.members || []).length,
                org.created ? new Date(org.created).toISOString().slice(0, 10) : ''
            ];
        });
        log.title('Organisations:');
        log.table(['NAME', 'ROLE', 'APPS', 'MEMBERS', 'CREATED'], rows);
    }

    static async sync() {
        const orgByEnv = getOrgByEnv();
        const answers = await prompt([{
            type: "list",
            name: "organisation",
            choices: orgByEnv,
            "message": "Select organisation to sync up"
        }]);

        if (answers.organisation) {
            const orgs = await fetch([{ name: answers.organisation }], { tableName: "organisation" })
                .catch(log.fail);
            if (orgs && orgs.length) {
                addToStorage(orgs[0].name, orgs[0]);
                log.success(`Organisation ${answers.organisation} synced`);
            } else {
                log.error(`Unable to sync organisation ${answers.organisation}`);
            }
        }
    }
}

module.exports = Org;