const authenticate = require('./apis/authenticator');
const httpRequestClient = require('./http.request');
const { log } = require('./ui');

// Every app-scoped request needs its own assumeRole token (POST /oauth/assume/role),
// not just the first one in the process. connect()/assumeRole() already cache
// internally (session lookups, expiry checks), so running them on every call is
// cheap once cached — no extra network round-trip.
module.exports = (httpRequest, appInfo) => {
    return new Promise((resolve, reject) => {
        const handleError = err => {
            log.error(err);
            log.error(`Unable to complete request due to authentication error, please try again`);
            reject(err);
        };

        authenticate.connect(false, appInfo)
            .then(force => authenticate.assumeRole(appInfo, force))
            .then(token => {
                httpRequestClient.setAuthorization(httpRequest, token);
                return httpRequestClient.httpClient(httpRequest).then(resolve, reject);
            })
            .catch(handleError);
    });
}