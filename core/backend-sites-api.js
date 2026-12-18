// the server side of core/backend-sites.js: sites are served by the platform, never a standalone deployment
const httpClient = require('./http');
const sites = require('./backend-sites');

const unwrap = response => (response && response.result !== undefined ? response.result : response);
const platformApp = app => ({ organisation: app.organisation, appName: app.appName });

/** { raw: { <site>: config.json }, server: { <site>: managed keys }, unavailable: { <site>: message } } */
const fetchSites = async (app, names) => {
    const raw = {};
    const server = {};
    const unavailable = {};
    await Promise.all(names.map(async name => {
        try {
            const list = unwrap(await httpClient('GET', '/sites/list', { siteName: name, configOnly: true }, platformApp(app)));
            const config = Array.isArray(list) ? list[0] : null;
            if (config) {
                raw[name] = config;
                server[name] = sites.fromServer(config);
            }
        } catch (e) {
            unavailable[name] = (e && (e.message || (e.result && e.result.message))) || String(e);
        }
    }));
    return { raw, server, unavailable };
};

// merged into the site's config.json and published; publishing rewrites its robots.txt and sitemap.xml
const pushSite = async (app, name, configMap) => {
    const response = unwrap(await httpClient('PUT', '/sites/update', { name, configMap, configOnly: true }, platformApp(app)));
    if (!response || !response.update) throw new Error(`${app.organisation}/${app.appName} did not save site ${name}'s config`);
    return response;
};

module.exports = { fetchSites, pushSite };
