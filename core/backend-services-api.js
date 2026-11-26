// the server side of core/backend-services.js: read each part, send a planned push
const httpClient = require('./http');
const services = require('./backend-services');

const unwrap = response => (response && response.result !== undefined ? response.result : response);
const get = async (app, path, data = null) => unwrap(await httpClient('GET', path, data, app));

// only the parts backend/ manages are read; one the app can't serve (feature off, no access) is reported, not fatal
const READERS = {
    jobs: app => get(app, '/v2/schedulers'),
    topics: app => get(app, '/v2/events/declared-topics'),
    kafkaConnectors: app => get(app, '/v2/kafka/connectors'),
    kafkaSubscriptions: app => get(app, '/v2/kafka/subscriptions'),
    kafkaConfig: app => get(app, '/v2/kafka/config'),
    email: app => get(app, '/v2/email/config'),
    emailRouting: app => get(app, '/v2/email-routing/config')
};

/** { raw, server, ids, unavailable: { <part>: message } } for the given part keys. */
const fetchServices = async (app, keys) => {
    const wanted = keys.includes('kafkaSubscriptions') && !keys.includes('kafkaConnectors') ? keys.concat('kafkaConnectors') : keys;
    const raw = {};
    const unavailable = {};
    await Promise.all(wanted.map(async key => {
        try {
            raw[key] = await READERS[key](app);
        } catch (e) {
            unavailable[key] = (e && (e.message || (e.result && e.result.message))) || String(e);
        }
    }));
    const server = services.fromServer(raw);
    if (!keys.includes('kafkaConnectors')) delete server.kafkaConnectors;
    const list = value => (Array.isArray(value) ? value : []);
    const ids = {
        connectors: Object.fromEntries(list(raw.kafkaConnectors).map(c => [c.name, c.id])),
        subscriptions: Object.fromEntries(list(raw.kafkaSubscriptions).map(sub => {
            const connector = list(raw.kafkaConnectors).find(c => c.id === sub.connectorId);
            return connector ? [services.subscriptionKey(connector.name, sub.topic), sub.id] : null;
        }).filter(Boolean))
    };
    return { raw, server, ids, unavailable };
};

/** Sends the requests in order; a subscription gets its connector's id, looked up again once new connectors exist. */
const sendPlan = async (app, requests, ids, onSent = () => {}) => {
    const connectors = Object.assign({}, ids.connectors);
    let refreshed = false;
    for (const request of requests) {
        const body = request.body ? Object.assign({}, request.body) : null;
        if (request.needsConnector) {
            if (!connectors[request.needsConnector] && !refreshed) {
                (await get(app, '/v2/kafka/connectors') || []).forEach(c => { connectors[c.name] = c.id; });
                refreshed = true;
            }
            if (!connectors[request.needsConnector]) throw new Error(`${request.label}: connector ${request.needsConnector} doesn't exist on the target`);
            body.connectorId = connectors[request.needsConnector];
        }
        const response = unwrap(await httpClient(request.method, request.path, body, app));
        if (request.path === '/v2/kafka/connectors' && request.method === 'POST' && response && response.id) connectors[body.name] = response.id;
        onSent(request);
    }
};

module.exports = { fetchServices, sendPlan };
