# fo-cli

CLI for managing **FrontendOnly (FO)** applications — a JeliJS-ecosystem
product covering org/app management, a remote NoSQL-style database
(tables/queries/hooks), static site deploys, and S3-style object storage
buckets. Talks to `https://api.frontendonly.com` via `axios`.

## Getting started

```
npm install -g @frontendonly/cli
```

This installs the `foctl` command. To run it from a clone instead (every edit or `git pull` takes effect at once):

```
cd fo-cli && npm link        # same as npm link -g; undo with npm unlink -g @frontendonly/cli
```

With nvm the link belongs to the active Node version; run `npm link` again after switching. Then check the setup with
`foctl doctor` and sign in with `foctl login`.

## Usage

```
foctl <command> <method> [...args]
```

## Guides

- [Signing in](docs/signing-in.md) - credentials, 2FA, environments
- [Scripting and CI](docs/scripting.md) - non-interactive flags and exit codes
- [Storage and frontend deploys](docs/storage-and-deploys.md) - connecting storage, `buckets deploy`, `fo.deploy.json`, direct mode
- [Deployments](docs/deployments.md) - managing an app's servers
- [Promoting changes](docs/promoting.md) - export, import and promote between apps
- [App backend in the repo](docs/backend.md) - `foctl new` and `foctl backend`, targets and local testing
- [Local data files](docs/local-data.md) - what lives in `~/.foctl`

## Commands

| Command | Method | What it does |
|---|---|---|
| `config` | `init` / `set` / `list` / `unset` | `init` writes the platform defaults to `~/.foctl/.env` if it is missing (without it foctl uses them anyway); merge `--env.<key>=<value>` into `~/.foctl/.env`; list flattened config; remove an env block |
| `org` | `new` / `rm` / `load` / `list` / `sync` | Org CRUD. `rm` cascade-deletes apps (ownership-checked). `load` pulls orgs you own/are a member of. `sync` refetches one org by name |
| `app` | `new` | Prompts for app details + storage tier, creates it server-side |
| | `rm` | Ownership-checked delete |
| | `info` / `conf` / `load` / `check_and_update` / `list` | Usage stats / token-TTL config / pull owned apps / schema-update trigger / local listing |
| | `export` / `import` / `promote` | Download an export zip / import one / promote the workspace (or another app) to an app - see [Promoting changes](docs/promoting.md) |
| `api` | `create` / `rm` / `list` / `load` / `publish` | Route registration wizard; `load --checkDiff` also pushes local-only routes up. Route changes are drafts until `publish` |
| | `spec` | Writes the platform's route list to `.api/api.json` (`--out` to change) from the docs server's live spec (`<docs>/apis/spec.json`, the docs page's "Full version" download). `--check` writes nothing and exits 1 when the file is out of date; `--public` keeps unprotected routes only. `--client[=file]` also writes the copy an app bundles: routing fields only (`URL`, `METHOD`, `AUTH_TYPE`, `regex`, `tbl`, `CACHE`) plus the project's `backend/api/routes.json` routes, or without that file the routes the `--to` target has published (that one needs sign-in). Defaults can live in `fo.project.json` as `"apiSpec": { "out", "client", "docs", "to" }` (paths relative to the project; `"client": true` means `.api/api.client.json`; `to` is the target the fallback reads); flags win. The docs host is `--docs`, else `apiSpec.docs`, else `docsHost` in `.env`, else `docs.` + the API host's domain. Needs no sign-in otherwise. Apps that bundle the copy open the DB with `loadFunctions: false` |
| `controllers` | `push` / `push_all` / `load` | Upload/download PHP controller source per API |
| `db` | `load` | Runs schema refs → schema → queries → hooks, in order |
| | `schema.load_refs` / `load` / `sync` | Resource manifest / table schemas / create+push schema |
| | `table.list` / `add` / `edit` / `rename` / `drop` | Local table CRUD (`add`/`edit` open `$EDITOR`); `rename`/`drop` hit the server |
| | `query.list` / `add` / `edit` / `rename` / `rm` / `push` / `load` / `tryitout` | Local query CRUD + server push/pull; `tryitout` executes server-side with `--values` |
| | `hook.load` / `push` / `push_all` | Same pattern as controllers, for PHP hooks |
| `sites` | `deploy` / `new` / `rm` / `rename` / `list` / `load` / `push_config` / `drop_artefact` | Site CRUD; `deploy` optionally zips `dist/` before uploading |
| `mobile` | `release` / `status` / `cancel` / `list` / `record` / `store-status` / `discard-drafts` | Capacitor app releases. `store-status` reads what Google Play (tracks, releases, uploaded version codes) and App Store Connect (builds, versions) hold, changing nothing; `--android` / `--ios` pick one store, `--androidId` / `--iosId` override the Capacitor appId. `release` builds and signs here and the platform publishes to Google Play; `--instant` uploads to Play or TestFlight from this machine (local store credentials) and records the result; `--cloud` sends the project to the platform's build queue. The R8 `mapping.txt` goes to Play with the bundle when minify is on. `--ios`, `--track`, `--build`, `--skip-web`, `--dry-run`. `record --retry` resends results the platform did not receive. `cancel <build id>` ends a build that has not finished (a stuck local reservation included). `discard-drafts --track=<track>` removes draft releases from a Play track |
| `buckets` | `connect` / `load` / `list` / `view` / `upload` / `deploy` / `init` | Provider-neutral storage (`/v2/storage`; S3/DO Spaces, GCS, Azure, local) using the app's own connection (Manager → Buckets → Connection). `load` caches the bucket list, `view` lists objects (`--prefix`), `upload` sends a folder, `deploy` builds a jeli project and uploads it to the path its production URL serves from, `init` writes a project's `fo.deploy.json` settings (see [Storage and frontend deploys](docs/storage-and-deploys.md)) |
| `editor` | `load` | Mirrors the CMS file tree into `~/.foctl/<env>/<org>/<app>/` |
| | `createFolder` | Prompts for org/app + parent folder + name, creates a local folder |
| `logs` | `get` / `clear` / `core` | Read app logs (`--since 15m\|2h\|1d`, `--search <text>`, `--limit`, `--follow`/`-f` to keep polling) / clear them (asks first). `core [log]` reads the core's own logs for console admins (signed in with `node login`): `--list` shows the logs (`core`, `<service>/server\|audit\|stats`, extra files), then `--since`, `--search`, `--errors` or `--level WARN,ERROR`, `--limit` (max 500), `--all`, `--follow`, `--json` |
| `vars` | `list` / `set` / `rm` / `pull` / `push` | App variables. `set KEY=value ...` (`--secret KEY` makes it write-only), `rm KEY`, `pull` to `~/.foctl/<env>/<org>/<app>/vars.env` (secrets never downloaded), `push` it back (`--prune` removes keys missing from the file). Secrets keep their stored value and stay secret |
| `store` | `status` / `setup` / `off` | Store purchase notifications (renewals, cancellations, refunds) for the server of the `--to` target. `status` shows, per channel (`live`, and `test`: Google Play licence testers / App Store sandbox), whether each store sends to that server, plus the Google Play topics to enter once in Play Console. `setup --channel live\|test` wires it: Google Play gets a Pub/Sub topic, publish rights for Google and a push subscription with a generated webhook token (an app variable, never shown); the App Store gets the app's production or sandbox notification URL. `off --channel` undoes it (asks first). `--store googleplay\|appstore` picks one store, `--json` |
| `jobs` | `list` / `run` / `enable` / `disable` / `log` | Scheduler jobs on a deployment (`--deployment <env>`; `log --date YYYYMMDD`) |
| `deployments` | `list` / `update` / `deploy` / `switchover` / `addon` / `remove` / `sync` / `domain` / `resize` / `power` / `standby` / `promote` / `uptime` / `ssh` / `dedupe` / `previews` / `diff` | An app's servers: deploy, replace, switch over with no downtime, remove, resize, domains, power, standbys, health, SSH, compare with live - see [Deployments](docs/deployments.md) |
| `node` | `login` / `logout` / `list` / `status` / `containers` / `register` / `rotate_secret` / `tunnel` / `rm` / `cordon` / `uncordon` / `move` / `drain` / `recover` / `container` / `logs` / `jobs` / `agent keygen\|release\|releases\|policy` | Self-hosted deployment nodes, for console admins (`manage:core`). Sign in once with `node login` (the IdP in your browser; set `--env.<env>.idpIssuer` and `idpClientId` first) - the core refuses the `foctl login` session for these. A node is its id or unique name. `move <node> <container>` / `drain <node>` switch deployments over to other nodes through their app (you need access to it); `recover <node>` rebuilds a node's stateless deployments elsewhere once it has been down 10 minutes (stateful ones are listed to restore by hand); `container <node> <name> start\|stop\|restart\|drop` (`drop` only for orphans); `logs <node> <name> cloud-init\|nginx\|services`; `jobs --watch`; `rm --force` for a machine gone for good; `agent release <agent.py>` bumps `VERSION` past the newest release (written back to the file), signs with `~/.foctl/secrets/node-release.key` (`--key`) and uploads |
| `kbs` | `status` / `resources` / `set` / `rm` / `policy` / `sync` | The platform Key Broker Service, for console admins (`manage:core`, signed in with `node login`). `set <repository/type/tag>` asks for the value hidden (or `--file <path>` for binary keys); values are never printed or listed. `rm` deletes it in the core, but the KBS serves it until it restarts. `policy resource\|attestation <file.rego>`; `sync` pushes everything again |
| `doctor` | | Checks Node, API host and reachability, session, file permissions, git-ignore, the data folder, jeli.json / fo.deploy.json; exits 1 if something is broken |
| `new` | `<app> --org <org>` | Starts a project: `fo.project.json` and a `backend/` with a worked example (`--empty` for none, `--create` also creates the app) - see [App backend in the repo](docs/backend.md) |
| `backend` | `pull` / `check` / `diff` / `pack` / `push` / `dev` / `staging create` | The app's tables, migrations, stored queries, hooks, routes, settings, cron jobs, event topics, Kafka and email kept in the repo's `backend/` - see [App backend in the repo](docs/backend.md) |
| `migrate` | | Moves a repo's old `.focli/` folder into `~/.foctl` (`--dry-run`, `--keep`); see [Local data files](docs/local-data.md) |
| `login` / `details` | | Sign in (see [Signing in](docs/signing-in.md)) / show the environment and the signed-in user |
| `auth` | `set` / `show` / `rm` | The sign-in credentials files (`~/.foctl/auth[.<env>].env`), see [Signing in](docs/signing-in.md) |
| `serve` | `start [dirPath]` | Local static file server for previewing a build (`--port`, `--dir`, defaults `dist`:8080). Local only (`127.0.0.1`) unless `--host=0.0.0.0` |

Most commands prompt for an org/app selection automatically when needed.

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