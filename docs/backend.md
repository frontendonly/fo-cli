# App backend in the repo

An app's tables, migrations, stored queries and hooks can live in the app's own repository, reviewed and versioned
with its code, and be tried on a staging copy of the app before going live. No local platform is needed.

```
<repo>/
  fo.project.json          { "organisation", "app", "targets": { "local", "staging", "live" } }   committed, no secrets
  backend/
    database/
      ref.json             the tables the database registers ({ "tables": [...] })
      tables/<table>.json  each table as it should be
      migrations/<v>.json  steps that change tables (create, alter, rename, backfill, ...), applied in version order
      queries/<id>.json    stored queries; the signed-in member is %__authUser.userId%
      hooks/<table>.hook.php  server rules per table (also app, users); class <org>_<app>_<table>
    api/
      routes.json          API routes, "<method>/<path>": { controller, AUTH_TYPE, payload, ... } as mapping.json stores them
      controllers/         the routes' controllers
    workflows/             workflow executors
    templates/             email templates, documents
    app/
      settings.json        app settings for every target
      settings.<target>.json  per-environment values (whitelistedDomains, denyList, binPaths)
    scheduler/jobs.json    the app's cron jobs: { "<name>": { period, svc, maxTimeout, description, enabled } }
    events/topics.json     topics the app owns: { "<name>": { acl, mode } }; members go in topics.<target>.json
    kafka/                 connectors.json, subscriptions.json ("<connector>/<topic>"), config.json (limits)
    email/                 config.json (provider), routing.json (inbound forwarding)
    sites/<site>.json      a site's config.json values, any key the app uses except organisation, name and key (set by
                           the platform); pull keeps to the keys these files list; per target in <site>.<target>.json
```

The `scheduler/`, `events/`, `kafka/`, `email/` and `sites/` files are optional: a part with no file is left alone on the
server.
- **Jobs:** only the app's own cron jobs (`svc` routes starting with `cron`). The platform's built-in jobs stay with
  the platform.
  - A job's `svc` must be a key in `api/routes.json` (e.g. `"cron/picks/daily"`): `check` refuses a job without one.
  - Push confirms the target has the route (after its routes are published) before creating jobs.
  - A job must not run against a route that isn't there.
- **Topics:** owned by the app (`app:<name>`), not the person who pushed, so any admin can push changes. Hooks publish
  to them with `$this->publishTopic($name, $data)`.
- **Sites:** `<site>` must be a site in `fo.project.json`, already deployed (`foctl sites deploy`). Push merges the
  changed keys into the site's `config.json` and publishes it, which rewrites its `robots.txt` and `sitemap.xml`. Keep
  `"indexable": false` in the dev target's file so only the live site is indexed.
- **Per-environment values** (brokers, SMTP host, routing domain, topic members) go in `<file>.<target>.json`, like
  settings.
- **Secrets** (Kafka passwords and certificates, webhook header values, email passwords and API keys) never go in
  `backend/`:
  - `check` refuses them.
  - push reads them from `~/.foctl/secrets/<repo>/backend.<target>.env`, as `KAFKA_<CONNECTOR>_SASLPASSWORD`,
    `KAFKA_SUB_<CONNECTOR>_<TOPIC>_HEADER_<NAME>` or `EMAIL_PASSWORD`.
  - It stops and names any that a new item needs. A stored secret is kept when the file doesn't set it.

`foctl new`, `backend pull` and every push use this layout (`LAYOUT` in `core/backend.js`). `database/ref.json` is the
database's table registry (its resource manifest without the server's sync bookkeeping): `check` warns about a
registered table without a `tables/` file and the reverse, and `diff` reports tables the server registers that the
ref doesn't list. Tables are registered by migrations; the engine's settings and the app's keys stay on the server.

```
foctl new shop --org Acme --staging shop-staging   # or add fo.project.json to an existing repo
foctl backend pull                  # the live app -> backend/ (--from staging): everything push sends, see below
foctl backend check                 # local only: JSON, step types, query tables, extends loops, hook class names and tables,
                                    # php -l when PHP is installed, job routes, no secrets in backend/
foctl backend staging create        # replicate the live app, structure only (no rows, no variables)
foctl backend diff --to staging     # what a push would change
foctl backend push --to staging     # try it: point a local build at the staging app, run your tests
foctl backend push --to live
foctl backend pack --to live        # the same archive, written to a file instead of sent
```

`push` sends **one import archive** (`POST /application/import`, the same importer as the console's Import page and
replication) and the platform does the rest:

1. fo-cli checks `backend/`, compares it with the target (the plan; `--dry-run` stops here) and stops if something it
   would overwrite was changed on the server since your last `pull` (`--force` to overwrite).
2. The archive carries hooks, controllers, workflows and templates at their platform paths, every migration as
   `schema/<version>.json`, the stored queries (yours merged over the server's set; `--prune` drops the server's
   others), `routes.json`, and `schemaRequired` = your newest pending migration. A replica (staging) is signed with
   its source app's key (`replicaOf`: `"app"`, or `"org/app"` for an app created from another org's app).
3. The importer validates the PHP (restricted APIs), writes the files, saves and publishes the queries (`--draft` is
   not available here; use `db query push --draft`), merges and publishes the routes, and raises the app's
   `schemaVersion.required` (forward only, only when the file is there).
4. The **database engine** then migrates: the importer opens a fresh database client, which applies every version up
   to `required` in order under its own lock and stops at the first failure. The result comes back in the response
   (applied versions, or the failed one and why).

App settings go through `PUT /application/configuration` (the console's Configuration page, which refuses the app's
keys and validates the sign-in policy) after the import: only sections that differ from the target are sent, each
whole; `database` is sent as the target's section with `storedQueriesOnly` / `connectionPool` over it. Pushable:
token times, `maximumTokenPerUser`, `maximumLoginAttempt`, `maximumAccountLockTimeout`, `passwordExpiry`, `services`,
`policies`, `authentication`, `whitelistedDomains`, `denyList`, `binPaths`, `database.storedQueriesOnly` /
`connectionPool`. `check` refuses the app's own keys (`api_key`, `api_secret`, `nonce`, ...) and any other key.
`pull` writes the target's settings, its per-environment ones into `settings.<target>.json`.

The platform keeps `services` as they are while the app's plan is unpaid, and still answers the save with success.
So push reads the settings back and warns about any section left unchanged, instead of reporting it saved.

Cron jobs, event topics, Kafka and email are sent last, in that order:
- **Routes first:** a job's route has to be published before the job is created, so push confirms the target has
  each job's route and stops before any of these if one is missing.
- **Order:** jobs, topics, Kafka connectors, Kafka subscriptions, Kafka limits, email.
- **Only changes are sent:** each changed item is one request; `--prune` also removes those only on the server.

`pull` writes everything `push` sends:
- **Through the API:** tables, migrations, queries, hooks, routes, settings, and the cron jobs, topics, Kafka and email that are set up. Pull prints a scheduler line saying how many app jobs it pulled and how many platform jobs it left out.
- **Through one structure-only export** (no rows, variables or configuration): controllers, workflows and templates, as the server stores them.
- **Without export rights:** the export needs an admin. Without it, controllers are fetched one by one and workflows and templates aren't pulled; pull says so.
- **Snapshot:** what pull wrote is recorded as matching the server. Local files it didn't touch keep their last-push state, so unpushed edits are still sent.

`tables/` is never pushed: a difference between it and the server is reported - write a migration for it. A target
whose platform predates backend imports is detected (it ignores queries, routes and the schema target) and the push
stops with a message instead of half-applying. Hooks load on the next API server restart.

`foctl backend pack [--to <target>] [--out file.zip]` writes that archive without sending it (review it, keep it with a
CI run, or import it later with `foctl app import` or the console). With `--to` the queries are merged over that app's
set; without it the archive's queries replace the app's whole set when imported.

## Targets and testing locally

Each target names its environment (from `~/.foctl/.env`) and app; `--to` / `--from` picks one (default `live`), or
the target's name after the action: `foctl backend push dev` is `--to dev`. A word that isn't a target is refused, never
ignored. `foctl sites` takes the target the same way (`foctl sites deploy dev`). Any command run inside the project
without a target uses `live`'s environment and address.

```json
{
  "organisation": "Acme",
  "app": "shop",
  "targets": {
    "local":   { "env": "local", "apiHost": "http://api.shop.local", "restart": "pm2 restart api" },
    "staging": { "env": "prod", "app": "shop-staging" },
    "live":    { "env": "prod" }
  }
}
```

A target may also set `apiHost` (and `origin`) to its server's address, which then wins over its environment's; it
must be `http(s)://`. A target's `deployment` also answers foctl's "Select Environment" question (`--appEnv`), so
`foctl sites deploy dev` uploads to the deployment `dev` names without asking. A standalone deployment keeps its own copy
of each site, so `sites/` is read from and pushed to that deployment, not the platform's copy. Keys and sessions stay in `~/.foctl` (the environment's), never in `fo.project.json`.

A project without `targets` keeps working: `live` is the app and `staging` the `"staging"` key, both in `"env"`.

`foctl backend dev` watches `backend/` and pushes each saved change to `local` (`--to` another target with `--force`):
hook, controller, workflow and template files are uploaded on their own, a new migration is applied, queries and routes
are saved and published, a change in `scheduler/`, `events/`, `kafka/`, `email/` or `sites/` is pushed (skipped with a warning
when a secret or a job's route is missing), and a change in `tables/` is only reported (run `push` to turn it into a
migration). It checks first and skips a save with errors. Hooks load on an API server restart: give the target a `restart` command and
dev (and `push`) runs it after hook changes. It comes from the repo, so foctl shows it and asks first, once per run;
`--yes` runs it without asking, and without a terminal it is skipped. It starts with a full push (`--no-initial` to skip).

`backend/` holds the live app's hook class names; a staging copy's hooks are renamed by the platform when they load,
and back again when pulled or compared, so the same files serve both.
