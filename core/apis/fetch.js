const httpClient = require('../http');
const fetchApi = '/database/fetch';

/**
 * 
 * @param {*} param 
 * @param {*} appInfo 
 */
module.exports = async(param, appInfo) => {
    const query = {
        limit: "JDB_MAX",
        mode: true,
        type: "_",
        where: param
    };

    // errors propagate to the caller (which reports them and sets the exit code)
    return httpClient('POST', fetchApi, { query }, appInfo);
}