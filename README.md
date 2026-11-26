# fo-cli

CLI for managing **FrontendOnly (FO)** applications — a JeliJS-ecosystem
product covering org/app management, a remote NoSQL-style database
(tables/queries/hooks), static site deploys, and S3-style object storage
buckets. Talks to `https://api.frontendonly.com` via `axios`.

## Getting started

```
npm install -g @jeli/fo-cli
```

This installs the `foctl` command. To run it from a clone instead (every edit or `git pull` takes effect at once):

```
cd fo-cli && npm link        # same as npm link -g; undo with npm unlink -g @jeli/fo-cli
```

With nvm the link belongs to the active Node version; run `npm link` again after switching. Then check the setup with
`foctl doctor` and sign in with `foctl login`.

## Usage

```
foctl <command> <method> [...args]
```

## Commands

| Command | Method | What it does |
|---|---|---|
| `config` | `set` / `list` / `unset` | Merge `--env.<key>=<value>` into `~/.foctl/.env`; list flattened config; remove an env block |
| `org` | `new` / `rm` / `load` / `list` / `sync` | Org CRUD. `rm` cascade-deletes apps (ownership-checked). `load` pulls orgs you own/are a member of. `sync` refetches one org by name |
| `app` | `new` | Prompts for app details + storage tier, creates it server-side |
| | `rm` | Ownership-checked delete |
| | `info` / `conf` / `load` / `check_and_update` / `list` | Usage stats / token-TTL config / pull owned apps / schema-update trigger / local listing |
| | `export` / `import` / `promote` | Download an export zip / import one / promote the workspace (or another app) to an app - see [Promoting changes](#promoting-changes) |
| `api` | `create` / `rm` / `list` / `load` / `publish` | Route registration wizard; `load --checkDiff` also pushes local-only routes up. Route changes are drafts until `publish` |
| | `spec` | Writes the platform's route list to `.api/api.json` (`--out` to change) from the docs server's live spec (`<docs>/apis/spec.json`, the docs page's "Full version" download). `--check` writes nothing and exits 1 when the file is out of date; `--public` keeps unprotected routes only. The docs host is `--docs`, else `docsHost` in `.env`, else `docs.` + the API host's domain. Needs no sign-in |
| `controllers` | `push` / `push_all` / `load` | Upload/download PHP controller source per API |
| `db` | `load` | Runs schema refs → schema → queries → hooks, in order |
| | `schema.load_refs` / `load` / `sync` | Resource manifest / table schemas / create+push schema |
| | `table.list` / `add` / `edit` / `rename` / `drop` | Local table CRUD (`add`/`edit` open `$EDITOR`); `rename`/`drop` hit the server |
| | `query.list` / `add` / `edit` / `rename` / `rm` / `push` / `load` / `tryitout` | Local query CRUD + server push/pull; `tryitout` executes server-side with `--values` |
| | `hook.load` / `push` / `push_all` | Same pattern as controllers, for PHP hooks |
| `sites` | `deploy` / `new` / `rm` / `rename` / `list` / `load` / `push_config` / `drop_artefact` | Site CRUD; `deploy` optionally zips `dist/` before uploading |
| `buckets` | `connect` / `load` / `list` / `view` / `upload` / `deploy` / `init` | Provider-neutral storage (`/v2/storage`; S3/DO Spaces, GCS, Azure, local) using the app's own connection (Manager → Buckets → Connection). `load` caches the bucket list, `view` lists objects (`--prefix`), `upload` sends a folder, `deploy` builds a jeli project and uploads it to the path its production URL serves from, `init` writes a project's `fo.deploy.json` settings (see below) |
| `editor` | `load` | Mirrors the CMS file tree into `~/.foctl/<env>/<org>/<app>/` |
| | `createFolder` | Prompts for org/app + parent folder + name, creates a local folder |
| `logs` | `get` / `clear` | Read app logs (`--since 15m\|2h\|1d`, `--search <text>`, `--limit`, `--follow`/`-f` to keep polling) / clear them (asks first) |
| `vars` | `list` / `set` / `rm` / `pull` / `push` | App variables. `set KEY=value ...` (`--secret KEY` makes it write-only), `rm KEY`, `pull` to `~/.foctl/<env>/<org>/<app>/vars.env` (secrets never downloaded), `push` it back (`--prune` removes keys missing from the file). Secrets keep their stored value and stay secret |
| `jobs` | `list` / `run` / `enable` / `disable` / `log` | Scheduler jobs on a deployment (`--deployment <env>`; `log --date YYYYMMDD`) |
| `deployments` | `list` / `update` | An app's deployments; `update` pulls the latest platform code onto one and restarts it (Update Code) |
| `doctor` | | Checks Node, API host and reachability, session, file permissions, git-ignore, the data folder, jeli.json / fo.deploy.json; exits 1 if something is broken |
| `new` | `<app> --org <org>` | Starts a project: `fo.project.json` and a `backend/` with a worked example (`--empty` for none, `--create` also creates the app) - see below |
| `backend` | `pull` / `check` / `diff` / `pack` / `push` / `dev` / `staging create` | The app's tables, migrations, stored queries, hooks, routes, settings, cron jobs, event topics, Kafka and email kept in the repo's `backend/` - see below |
| `migrate` | | Moves a repo's old `.focli/` folder into `~/.foctl` (`--dry-run`, `--keep`); see [Local data files](#local-data-files) |
| `login` / `details` | | Sign in (see below) / show the environment and the signed-in user |
| `auth` | `set` / `show` / `rm` | The sign-in credentials files (`~/.foctl/auth[.<env>].env`), see [Signing in](#signing-in) |
| `serve` | `start [dirPath]` | Local static file server for previewing a build (`--port`, `--dir`, defaults `dist`:8080). Local only (`127.0.0.1`) unless `--host=0.0.0.0` |

Most commands prompt for an org/app selection automatically when needed.

## Signing in

```
foctl login
```

Signs in to the active environment (`~/.foctl/.env` `default`, or a project target's with `--to <target>`; see
[Targets](#targets-and-testing-locally)). It asks for your email and password unless it finds them:

1. `--email` / `--password` flags (`--password` warns: it ends up in shell history),
2. `FOCTL_EMAIL` / `FOCTL_PASSWORD` environment variables,
3. an auth file: `--auth <file>`, else `~/.foctl/auth.<env>.env`, else `~/.foctl/auth.env`:

```
FOCTL_EMAIL=you@example.com
FOCTL_PASSWORD="your password"
```

`foctl auth` manages those files, so there's no editor or `chmod` involved:

```
foctl auth set --env prod          # asks for the email and password (hidden); writes ~/.foctl/auth.prod.env, owner-only
foctl auth set --to live           # the same for a project target's environment
foctl auth set --shared            # ~/.foctl/auth.env, for every environment without its own file
foctl auth show                    # which file each environment signs in with, and its email (never the password)
foctl auth rm --env prod
```

`set` keeps whatever is already in the file (run it again to change just the password); `FOCTL_PASSWORD` and
`--email` answer it in scripts. The file must be readable only by you (`chmod 600`) and, if it's inside a git
repository, git-ignored - otherwise login refuses to use it. Any command that needs a session signs in the same way when the session has expired, so with
an auth file (and `--remember-device` for 2FA) commands run without prompts.

If your account has **two-step sign-in (2FA)** turned on, login then asks for the 6-digit code from your
authenticator app; a recovery code works too.

- `--code 123456` or `FOCTL_OTP` gives the code without a prompt (one attempt). Interactively you get 3 tries.
- `--remember-device` asks the server to trust this machine (when the app allows it): later logins skip the code
  until that trust expires. The device token is kept in `~/.foctl/session` (owner-only); if it's rejected, fo-cli
  forgets it and asks for a code.
- If the app requires 2FA and you haven't set it up yet, `foctl login` stops and tells you to add an authenticator
  app on the web first.

## Scripting and CI

- **Any prompt can be answered by a flag** with the question's name (`--version=1.2.0`, `--organisation=ONE-FE`).
  `--yes` answers confirmations with yes and takes each question's default (`buckets init` treats its yes/no
  settings as settings: `--yes` keeps their defaults).
- **Without a terminal**, a question that still needs an answer fails straight away and names the flag to pass,
  instead of hanging.
- **`--json`** prints a machine-readable result on stdout (lists, deploy results, job lists, `doctor`); every
  human-readable line goes to stderr, so `foctl ... --json | jq` works.
- **Exit codes:** `0` on success, `1` on any failure (including a failed upload or CDN purge).
- **Login without prompts:** `FOCTL_EMAIL` and `FOCTL_PASSWORD`. A `--password` flag works but warns, since it ends
  up in shell history and the process list.
- Session and config files are written owner-only (`0600`); older ones are tightened the next time they're read.

## Connecting storage

`deploy`/`upload` use the app's own storage connection. Register it once (needs the `admin` scope on that app):

```
foctl buckets connect JELIJS jFrontEndOnly --provider s3 \
  --endpoint https://<region>.digitaloceanspaces.com --region <region>
```

Secrets are asked with hidden input (a blank answer keeps the stored value), or read from same-named environment
variables for scripts: `S3_BUCKET_KEY`/`S3_BUCKET_SECRET` (s3), `AZURE_STORAGE_KEY` (azure); GCS takes
`--service-account <key.json>`. They're saved encrypted in the app's variables and never shown again. Other flags:
`--path-style` / `--no-path-style` and `--no-acl` (Garage/MinIO-style servers), `--account` (azure). The command
checks the connection and lists the buckets; a connection that doesn't work exits with code 1.

## Deploying a frontend build

From the root of a jeli project (where `jeli.json` lives):

```
foctl buckets deploy <org> <app> --project fo-site-builder
```

1. Reads the project's production `assetURL` (or `baseHref`) from `jeli.json`, e.g.
   `https://cdn.example.com/app/v2/dist/`; the URL path becomes the
   destination in the bucket (`app/v2/dist`). A project without an absolute URL
   needs `--prefix <path>`.
2. Runs `jeli build <project> --configuration=production`, which empties the output folder first,
   so only that project's files are uploaded. `--skip-build` uploads what's already there.
3. Uploads every file (dotfiles skipped) through signed URLs, 6 at a time: correct `Content-Type`,
   `Cache-Control: no-cache` for HTML and `public, max-age=3600` for everything else
   (`--cache-control` to change it), public by default (`--private`).
4. Fails with exit code 1 and lists any file that didn't upload.
5. Purges `<path>/*` from the CDN in front of the bucket, so the new files are served straight away. The
   endpoint whose custom domain (or CDN hostname) matches the URL's host is looked up once and remembered.
   A failed purge exits with code 1 (the files are already uploaded).

Existing objects with the same name are overwritten. Files that are no longer in the build stay in the
bucket unless you pass `--prune`.

The bucket behind a CDN host is asked once and remembered per app (`--bucket` to set it).

| Flag | Meaning |
|---|---|
| `--project` | jeli.json project (default: its `default`) |
| `--configuration` | build configuration to read the URL from and build with (default `production`) |
| `--bucket` | bucket to upload to |
| `--prefix` | destination path, overriding the one from the URL |
| `--skip-build` | upload the existing output folder |
| `--prune` | afterwards, delete objects under the destination path that aren't in this build (never a whole bucket) |
| `--exclude` | skip files/folders (repeat or comma-separate), gitignore-style: `*.map` or `.DS_Store` (that name in any folder), `assets/videos/` (a whole folder), `assets/img/raw-*.png` (from the top of the output folder); `*`, `?`, `**` wildcards. Excluded paths are never pruned |
| `--dry-run` | show what would be uploaded, skipped and pruned; change nothing |
| `--force` | upload every file (by default files whose bytes already match the bucket's copy are skipped - use this after changing cache or content-type rules) |
| `--gzip` | store text files (html, css, js, json, svg, ...) gzip-compressed with `Content-Encoding: gzip` (not for local storage) |
| `--cache` | `'<pattern>=<Cache-Control>'`, repeatable; first match wins (e.g. `--cache 'assets/**=public, max-age=31536000, immutable'`) |
| `--cache-control` | Cache-Control for everything else (default `public, max-age=3600`; HTML is `no-cache` unless a rule says otherwise) |
| `--json` | print the result as JSON |
| `--no-purge` | skip the CDN purge (it's also skipped when nothing changed) |
| `--cdn` | provider of the CDN in front of the bucket: `DO` (default), `AWS`, `GCP`, `AZURE` |
| `--yes` | no confirmation prompts (for scripts/CI) |
| `--concurrency` | parallel uploads (default 6) |
| `--config` | path to jeli.json (default `./jeli.json`) |

`foctl buckets upload <org> <app> --dir dist --bucket <name> --prefix <path>` does steps 3-4 for any folder.

### fo.deploy.json

Settings that belong to the project (no secrets - it's meant to be committed) can live in `fo.deploy.json` beside
`jeli.json`; flags override it. Create or update it before any deploy with `foctl buckets init [project]` (asks for
direct mode, bucket, gzip, prune, excludes and long caching for `assets/**`; each question also takes its flag, and
`--yes` keeps the defaults), or record the flags of a deploy with `--save`
(`foctl buckets deploy frontend-only --gzip --prune --save`). Both only change that project's entry.

```json
{
  "defaults": { "gzip": true, "exclude": ["*.map"] },
  "projects": {
    "frontend-only": {
      "bucket": "my-cdn-bucket",
      "prune": true,
      "cache": { "assets/**": "public, max-age=31536000, immutable" }
    }
  }
}
```

Keys: `bucket`, `exclude`, `cache`, `cacheControl`, `gzip`, `prune`, `purge`, `private`, `force`, `concurrency`, `direct`.
Credential keys (`S3_BUCKET_KEY`, `DIGITAL_OCEAN_TOKEN`, ...) are refused.

### Direct mode (platform deploys)

Passing an env file skips the org/app and the API entirely: fo-cli signs requests itself (AWS SigV4, no extra
dependencies), uploads straight to the S3-compatible bucket, then purges the DigitalOcean CDN with your own token.
Use it for apps you can't reach through the API, such as the core app's frontend.

```
foctl buckets deploy frontend-only --env ~/.foctl/secrets/jeli.frontendonly/deploy.env --yes
```

(`--env-file` works too.) Through `npm run`, keep the `--` so npm passes the flags on.

With `"direct": true` for the project in `fo.deploy.json`, no `--env` is needed: fo-cli reads
`~/.foctl/secrets/<repo>/deploy.<project>.env`, else `~/.foctl/secrets/<repo>/deploy.env` (`<repo>` is the folder
holding `jeli.json`; `foctl migrate` puts a repo's old `.focli/deploy.env` there). The file must be owner-only.
`--env` and environment variables still win. `--direct` without `--env`
reads the same keys from environment variables only (CI); environment variables also override the file.

```
S3_BUCKET_ENDPOINT=https://<region>.digitaloceanspaces.com   # or the bucket's own https://<bucket>.<region>...; blank for AWS
S3_BUCKET_REGION=<region>
S3_BUCKET_KEY=...                  # a Spaces key limited to this bucket
S3_BUCKET_SECRET=...
S3_BUCKET_NAME=my-cdn-bucket       # or --bucket
S3_BUCKET_PATH_STYLE=false         # true for MinIO/Garage
S3_BUCKET_NO_ACL=false             # true when the store has no object ACLs
DIGITAL_OCEAN_TOKEN=...            # optional: purges the CDN in front of the bucket
```

An env file inside a git repository must be git-ignored, or the deploy refuses to run; keeping it in
`~/.foctl/secrets/<repo>/` avoids the question (and is where a `"direct": true` project finds it without `--env`).
Objects are uploaded `public-read` unless `--private` or `S3_BUCKET_NO_ACL=true`. `foctl buckets deploy <org> <app>
[project]` (no `--env`) deploys through that app's storage instead.

## Promoting changes

For an app whose backend lives in its repo, use [`foctl backend`](#app-backend-in-the-repo) instead. `promote` works from
the fo-cli workspace (`~/.foctl/<env>/<org>/<app>/`): table schemas and queries in `fo.json`, plus `functions/hooks`,
`functions/controller` and `templates`, as `db load` / `controllers load` left them. It sends them to the app in one go:

```
foctl app promote <org> <app> --dry-run        # show the plan only
foctl app promote <org> <app> [--yes]
```

1. Table changes become a schema migration: the next version after the app's newest, with `create` steps for new
   tables and `alter` steps for new or changed columns, indexes and keys. Columns missing from the workspace are kept
   unless you pass `--allow-drop` (their values are deleted). Tell it about renames so values move instead:
   `--rename users.email=contactEmail`.
2. Hooks, controllers, templates and that migration go up as one import (`POST /application/import`), then the
   migration is applied.
3. Queries are saved over the server's set and published, and API routes the app doesn't have yet are added and published.

Rows are never touched. `--json` prints the plan as JSON.

Promote another app on the platform instead of the workspace (the target must be set up to replicate it, or the import
is refused):

```
foctl app promote <org> <app> --from-app <source-app> [--from-org <org>] [--database none|structure|data] [--include ...] [--skip ...]
```

It defaults to `--database structure --include dir,sites`: local variables and configuration stay out, and rows are
only replaced with `--database data` (it asks first).

`export` and `import` take the same options as the console's Export page:

| Option | Values | Default |
|---|---|---|
| `--database` | `none`, `structure` (schemas, keeps the target's rows), `data` (schemas and rows, replaces them) | `none` |
| `--include` | `dir`, `var`, `config`, `sites` | all |
| `--skip` (with `dir`) | `files`, `functions`, `schema`, `sessions`, `templates`, `www` | `schema,sessions,www` |

```
foctl app export <org> <app> --database structure --out shop.zip
foctl app import <org> <app> shop.zip [--yes]
```

## App backend in the repo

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
```

The `scheduler/`, `events/`, `kafka/` and `email/` files are optional: a part with no file is left alone on the
server.
- **Jobs:** only the app's own cron jobs (`svc` routes starting with `cron`). The platform's built-in jobs stay with
  the platform.
  - A job's `svc` must be a key in `api/routes.json` (e.g. `"cron/picks/daily"`): `check` refuses a job without one.
  - Push confirms the target has the route (after its routes are published) before creating jobs.
  - A job must not run against a route that isn't there.
- **Topics:** owned by the app (`app:<name>`), not the person who pushed, so any admin can push changes. Hooks publish
  to them with `$this->publishTopic($name, $data)`.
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
foctl backend check                 # local only: JSON, step types, query tables, extends loops, hook class names,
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
   its source app's key (`replicaOf`).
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

### Targets and testing locally

Each target names its environment (from `~/.foctl/.env`) and app; `--to` / `--from` picks one (default `live`):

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
must be `http(s)://`. Keys and sessions stay in `~/.foctl` (the environment's), never in `fo.project.json`.

A project without `targets` keeps working: `live` is the app and `staging` the `"staging"` key, both in `"env"`.

`foctl backend dev` watches `backend/` and pushes each saved change to `local` (`--to` another target with `--force`):
hook, controller, workflow and template files are uploaded on their own, a new migration is applied, queries and routes
are saved and published, a change in `scheduler/`, `events/`, `kafka/` or `email/` is pushed (skipped with a warning
when a secret or a job's route is missing), and a change in `tables/` is only reported (run `push` to turn it into a
migration). It checks first and skips a save with errors. Hooks load on an API server restart: give the target a `restart` command and
dev runs it after hook changes. It starts with a full push (`--no-initial` to skip).

`backend/` holds the live app's hook class names; a staging copy's hooks are renamed by the platform when they load,
and back again when pulled or compared, so the same files serve both.

## Local data files

Machine-wide, owner-only (`~/.foctl`, created `700`):

| File | Contents |
|---|---|
| `~/.foctl/.env` | Environments: API host, API key, org/app, auth server key; `default` picks one (a project target's `env` wins, and its `apiHost` wins over the environment's) |
| `~/.foctl/auth.env`, `auth.<env>.env` | Sign-in credentials found without `--auth` (owner-only) |
| `~/.foctl/session` | Bearer/refresh tokens per environment. Log in once with `foctl login`; every project's `assumeRole` calls reuse it |
| `~/.foctl/<env>/fo.json` | Mirror of your orgs → apps → sites/APIs/db/buckets, per environment |
| `~/.foctl/<env>/<org>/<app>/` | `snapshot.json` (what `backend pull` saw), `vars.env`, downloaded controllers/hooks, CMS mirror |
| `~/.foctl/secrets/<repo>/` | Per-repo credentials: `deploy.env` / `deploy.<project>.env` for direct deploys (where `foctl migrate` puts a repo's old ones), `backend.<target>.env` for Kafka and email secrets that `backend push` sends |

In each repo, only committed, secret-free files: `fo.project.json` (targets), `backend/`, `fo.deploy.json`.

A repo's old `.focli/` folder keeps working until `foctl migrate` moves it (`foctl doctor` points it out): `.env` is
merged into `~/.foctl/.env` (existing values win), the data goes under `~/.foctl/<env>/`, `auth.env` to `~/.foctl/`,
other `*.env` credentials to `~/.foctl/secrets/<repo>/`, and stale `.session` files are dropped.
`.focli-path` (absolute path, `~` allowed) still puts the config and data in a folder of your choice.

## Tests

```
npm test
```

Runs `node:test` (no extra dependencies): request signing against the AWS SigV4 example, endpoint forms, exclude
patterns, cache rules, deploy config (`buckets init`, `--save`, the default `deploy.env` lookup), path safety,
env-file parsing, the dispatcher, non-interactive prompts, sign-in (2FA, auth-file lookup), `vars` secret handling,
the `serve` hardening, export options, the schema diff, the promote archive, and `backend` (project targets and their
addresses, pull/check/diff, conflict detection, hook class names, routes, dev mode, `foctl new`, `migrate`), and the
backend's jobs, topics, Kafka and email (mapping, per-target files, secrets, job routes, push order). Tests run
with their own temporary home folder where they touch `~/.foctl`.
`test/routes.test.js` checks every API call against the platform's published route list
(`https://docs.frontendonly.com/apis/spec.json`, or `FOCTL_DOCS_URL`); it's skipped when the list can't be fetched.

## Contributing

Run `npm test` before opening a pull request, and add a test under `test/` for any behaviour you change.
