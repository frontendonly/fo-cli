// foctl new <app> --org <org> [--dir <path>] [--staging <app>] [--env <name>] [--empty] [--create]
// a project's fo.project.json and backend/ to start from (core/boilerplate.js); --create also creates the app on the platform
const path = require('path');
const env = require('../env');
const { log } = require('../ui');
const boilerplate = require('../boilerplate');

module.exports = async (appName) => {
    const args = env.args;
    const app = appName || args.app;
    const organisation = args.org || args.organisation || env.config.organisation;
    if (!app || !/^[A-Za-z0-9-]+$/.test(app)) throw new Error('Usage: foctl new <app> --org <org> (letters, digits and - only)');
    if (!organisation) throw new Error('Pass --org <organisation>');

    const dir = path.resolve(args.dir || '.');
    const written = boilerplate.create(dir, {
        organisation, app,
        staging: args.staging ? String(args.staging) : null,
        env: args.env ? String(args.env) : null,
        empty: !!args.empty
    });
    if (!written.length) log.warn(`Nothing written: ${dir} already has fo.project.json and backend/`);
    else log.success(`Wrote ${written.length} file(s) in ${dir}`), log.list(written);

    if (args.create) {
        // app new asks its questions by name; answer the ones we know
        Object.assign(args, { db_name: app, organisation });
        await require('./app').new();
    }

    log.plain();
    log.title('Next');
    log.list([
        args.create ? 'foctl backend push --to live     # create the example table, query and hook' : `foctl app new --db_name=${app} --organisation=${organisation}   # create the app on the platform (or run foctl new with --create)`,
        'foctl backend check                # local checks',
        'foctl backend staging create       # a structure-only copy to try changes on',
        'commit fo.project.json and backend/'
    ]);
};
