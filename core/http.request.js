const btoa = value => Buffer.from(value).toString('base64');
const env = require('./env');
const session = require('./session');
const request = require('axios');
const { sizeConversion } = require('./utils');
const { log } = require('./ui');

/**
 * 
 * @param {*} method 
 * @param {*} path 
 * @param {*} body 
 * @param {*} appInfo 
 * @param {*} basicMode 
 * @returns 
 */
exports.httpRequestObject = (method, path, body, appInfo, basicMode) => {
    appInfo = appInfo || {};
    const sessionData = session.get();
    // the app key is "appId" in the template; older/hand-written configs call it "apiKey" or "appKey"
    const appKey = env.config.appId || env.config.apiKey || env.config.appKey;
    const bearer = sessionData && sessionData.tokens && sessionData.tokens.bearer;
    const useBasic = basicMode || !bearer;
    if (useBasic && !appKey) {
        throw new Error(`No app key configured for environment "${env.env}" - set "appId" in ${require('./utils').getConfigPath('.env')} (or run "foctl config set --env.${env.env}.appId=<key>")`);
    }
    const accessToken = useBasic ? appKey : bearer;
    // the API rejects any request whose X-REQ-OPTS has no org/app ("incomplete or malformed")
    const organisation = (appInfo && appInfo.organisation) || env.config.organisation;
    const appNameForHeader = (appInfo && appInfo.appName) || env.config.appName;
    if (!organisation || !appNameForHeader) {
        throw new Error(`No platform organisation/app configured for environment "${env.env}" - run "foctl config set --env.${env.env}.organisation=<org> --env.${env.env}.appName=<app>"`);
    }
    const headers = ({
        'User-Agent': 'JELI-CLI Version 1.0.0',
        'Content-Type': 'application/json',
        'Authorization': `${useBasic ? 'Basic' : 'Bearer'} ${accessToken}`,
        'X-REQ-OPTS': btoa(`${organisation}:${appNameForHeader}:${appInfo.tableName || ''}:${Math.floor(+new Date / 1000) * 1000}:`),
        'origin': env.config.apiHost
    });

    const host = appInfo?.env ? `https://${appInfo?.env}/api` : env.config.apiHost; 
    const httpRequest = ({ method, url: `${host}${path}`, headers });
    if (method.toLowerCase() === 'get') {
        httpRequest.params = body;
    } else {
        httpRequest.data = body;
    }

    return httpRequest;
}

exports.setAuthorization = (httpRequest, token) => {
    token = token || (session.getKey('tokens') || {}).bearer;
    if (!token) throw new Error('Not signed in (or the session expired) - run "foctl login"');
    httpRequest.headers['Authorization'] = `Bearer ${token}`;
}

const httpErrorMessage = (status, statusText) => status === 413
    ? 'HTTP 413 Request Entity Too Large: the upload is bigger than the server or its proxy accepts (nginx client_max_body_size)'
    : `HTTP ${status}${statusText ? ' ' + statusText : ''}`;

exports.httpClient = httpRequest => new Promise((resolve, reject) => {
    let isUpload = false;
    if (httpRequest.data && httpRequest.data.formData){
        httpRequest.data = httpRequest.data.formData;
        const maxRate = 1 * 1024 * 1024;
        isUpload = true;
        Object.assign(httpRequest, {
            maxRate: [maxRate],
            onUploadProgress: ({ progress, rate }) => {
                log.progress(`Upload [${(progress * 100).toFixed(2)}%]: ${sizeConversion(rate || maxRate)}/s`);
            }
        });
       httpRequest.headers['Content-Type'] = 'multipart/form-data';
    }

    log.info(`Processing request ${httpRequest.url}...`);
    request(httpRequest).then(res => {
        if (isUpload) log.progressEnd();
        resolve(res?.data);
    }, err => {
        if (isUpload) log.progressEnd();
        if (err.response) {
            const { status, statusText, data } = err.response;
            // proxies (e.g. nginx 413) answer with HTML, not the API's JSON
            reject(data && typeof data === 'object' && data.message ? data : { ...(typeof data === 'object' ? data : {}), status, message: httpErrorMessage(status, statusText) });
        } else if (err.request) {
            reject({ message: `No response received from server, please check your connection and try again (${err.code || err.message})` });
        } else {
            reject({ message: err.message || 'Error performing request, please try again' });
        }
    });
});
