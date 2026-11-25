// foctl new: a project's fo.project.json and backend/ to start from, with one worked example (a member's own notes).
const fs = require('fs');
const path = require('path');
const project = require('./project');
const { classPrefix, LAYOUT } = require('./backend');

const column = (type, extra = {}) => Object.assign({ type, defaultValue: null, NOT_NULL: false, PRIMARY_KEY: false, AUTO_INCREMENT: false }, extra);

const notesTable = () => ({
    TBL_NAME: 'notes',
    columns: [{
        uid: column('VARCHAR', { NOT_NULL: true }),
        title: column('VARCHAR', { NOT_NULL: true }),
        body: column('TEXT'),
        date: column('TIMESTAMP', { defaultValue: 'CURRENT_TIMESTAMP', NOT_NULL: true })
    }],
    primaryKey: null,
    index: { uid: { unique: false } },
    allowedMode: { readwrite: 1, readonly: 1 }
});

// reads only the signed-in member's rows: %__authUser.userId% comes from their token, never from request values
const myNotesQuery = () => ({
    tableName: 'notes',
    fields: '*',
    where: [{ uid: '%__authUser.userId%' }],
    orderBy: 'date:DESC',
    limit: '%limit%'
});

const hookCode = (organisation, app) => `<?php
/**
* created by foctl new - notes: members write only their own notes
**/

class ${classPrefix(organisation, app)}notes extends \\jeli\\services\\HookService
{
	public function onEventListener($eventName, $data){
	}

	public function preEvent($transactionModel, $userDetails = []){
		// server-side writes (other hooks, jobs) carry no user and are trusted
		if (empty($userDetails)) return;

		if ($transactionModel->isSet('insert')) {
			$transactionModel->foreach('insert', function(&$record) use ($userDetails) {
				$this->validateUserRequest($record['uid'] ?? null, $userDetails);
			});
		}

		if ($transactionModel->isSet('update') || $transactionModel->isSet('delete')) {
			throw new Exception('notes can only be added');
		}
	}

	public function postEvent($transactionModel, $userDetails = []){
	}

	private function validateUserRequest($userId, $userDetails) {
		if (!$userId || $userId !== ($userDetails['userId'] ?? null)) {
			throw new Exception('unable to authorize request');
		}
	}
}
`;

const readme = (organisation, app) => `# ${app} backend

What this app keeps on the platform (${organisation}/${app}), versioned with the code. \`foctl\` reads and writes this layout.

\`\`\`
backend/
  database/
    ref.json              the tables the database registers
    tables/<table>.json   each table as it should be
    migrations/<v>.json   steps that change tables (create, alter, rename, backfill ...), applied in version order
    queries/<id>.json     stored queries; the signed-in member is %__authUser.userId%
    hooks/<table>.hook.php  server rules per table (plus app, users); class ${classPrefix(organisation, app)}<table>
  api/
    routes.json           API routes: "<method>/<path>": { controller, AUTH_TYPE, payload ... }
    controllers/          the routes' controllers
  workflows/              workflow executors
  templates/              email templates and documents
\`\`\`

\`\`\`
foctl backend check                 # local checks, no server
foctl backend diff --to local       # what a push would change
foctl backend dev                   # push each saved change to the local platform
foctl backend push --to live
\`\`\`

Hooks load on the next API server restart. Variables and app settings are not kept here (\`foctl vars\`, the console).
`;

/**
 * Writes fo.project.json and backend/ into dir. Existing files are never overwritten.
 * Returns the list of files written.
 */
const create = (dir, { organisation, app, staging, env, empty = false }) => {
    const config = project.validate(Object.assign({ organisation, app, backend: 'backend' }, staging ? { staging } : {}, env ? { env } : {}));
    const written = [];
    const put = (rel, content) => {
        const file = path.join(dir, rel);
        if (fs.existsSync(file)) return;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
        written.push(rel);
    };

    if (!fs.existsSync(path.join(dir, project.FILE))) {
        project.write(dir, config);
        written.push(project.FILE);
    }
    const L = LAYOUT;
    put('backend/README.md', readme(organisation, app));
    if (empty) {
        put(`backend/${L.ref}`, { tables: [] });
        put(`backend/${L.routes}`, {});
        [L.tables, L.migrations, L.queries, L.hooks, L.controllers, L.workflows, L.templates].forEach(folder => put(`backend/${folder}/.gitkeep`, ''));
        return written;
    }
    const table = notesTable();
    put(`backend/${L.ref}`, { tables: ['notes'] });
    put(`backend/${L.tables}/notes.json`, table);
    put(`backend/${L.migrations}/1.0.0.json`, [{ type: 'create', config: { schema: table } }]);
    put(`backend/${L.queries}/myNotes.json`, myNotesQuery());
    put(`backend/${L.hooks}/notes.hook.php`, hookCode(organisation, app));
    put(`backend/${L.routes}`, {});
    [L.controllers, L.workflows, L.templates].forEach(folder => put(`backend/${folder}/.gitkeep`, ''));
    return written;
};

module.exports = { create, notesTable, myNotesQuery, hookCode };
