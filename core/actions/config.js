const fs = require('fs');
const envVar = require('../env');
const { getConfigPath } = require('../utils');
const { log } = require('../ui');
/**
 * variable --env.default=prod|local
 * variable --env.local.apiHosts=""
 */
class Config {
    // writes the shipped platform defaults to .env; an existing file is left alone
    static async init(){
        const file = getConfigPath('.env');
        if (fs.existsSync(file)) return log.warn(`${file} already exists - change it with "foctl config set"`);
        envVar.setConfig(require('../../templates/default.json'));
        log.success(`Wrote ${file}`);
    }

    static async set(){
        if (envVar.args.env) {
            const userDefined = envVar.getConfig();
            Object.keys(envVar.args.env).forEach(key => {
                if (typeof envVar.args.env[key] === 'object') {
                    userDefined[key] = Object.assign(userDefined[key] || {}, envVar.args.env[key]);
                } else {
                    userDefined[key] = envVar.args.env[key];
                }
            });
    
            envVar.setConfig(userDefined);
        }
    }
    
    static async list(current){
        const userDefined = current ? envVar.config : envVar.getConfig();
        const flatten = [];
        Object.keys(userDefined).forEach(key => {
            if (typeof userDefined[key] === 'object') {
                Object.keys(userDefined[key]).forEach(ckey => {
                    flatten.push(`env.${key}.${ckey} = ${userDefined[key][ckey]}`)
                })
            } else {
                flatten.push(`env.${key} = ${userDefined[key]}`)
            }
        });
    
        log.title('Config:');
        log.list(flatten);
    }
    
    static async unset(){
        const userDefined = envVar.getConfig();
        if (envVar.args.env && userDefined[envVar.args.env]) {
            delete userDefined[envVar.args.env];
            envVar.setConfig(userDefined);
        }
    }
}

module.exports = Config;
