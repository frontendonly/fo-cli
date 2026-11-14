# fo-cli

CLI for managing **FrontendOnly (FO)** applications — a JeliJS-ecosystem
product covering org/app management, a remote NoSQL-style database
(tables/queries/hooks), static site deploys, and S3-style object storage
buckets. Talks to `https://api.frontendonly.com` via `axios`.

## Getting started

```
npm install -g @jeli/fo-cli
```

This installs the `foctl` command.

## Usage

```
foctl <command> <method> [...args]
```

## Commands

| Command | Method | What it does |
|---|---|---|
| `config` | `set` / `list` / `unset` | Merge `--env.<key>=<value>` into `.env`; list flattened config; remove an env block |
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
| `buckets` | `connect` / `load` / `list` / `view` / `upload` / `deploy` | Provider-neutral storage (`/v2/storage`; S3/DO Spaces, GCS, Azure, local) using the app's own connection (Manager → Buckets → Connection). `load` caches the bucket list, `view` lists objects (`--prefix`), `upload` sends a folder, `deploy` builds a jeli project and uploads it to the path its production URL serves from (see below) |
| `editor` | `load` | Mirrors the CMS file tree into `.focli/<org>/<app>/` |
| | `createFolder` | Prompts for org/app + parent folder + name, creates a local folder |
| `logs` | `get` / `clear` | Read app logs (`--since 15m\|2h\|1d`, `--search <text>`, `--limit`, `--follow`/`-f` to keep polling) / clear them (asks first) |
| `vars` | `list` / `set` / `rm` / `pull` / `push` | App variables. `set KEY=value ...` (`--secret KEY` makes it write-only), `rm KEY`, `pull` to `.focli/<org>/<app>/vars.env` (secrets never downloaded), `push` it back (`--prune` removes keys missing from the file). Secrets keep their stored value and stay secret |
| `jobs` | `list` / `run` / `enable` / `disable` / `log` | Scheduler jobs on a deployment (`--deployment <env>`; `log --date YYYYMMDD`) |
| `deployments` | `list` / `update` | An app's deployments; `update` pulls the latest platform code onto one and restarts it (Update Code) |
| `doctor` | | Checks Node, API host and reachability, session, file permissions, git-ignore, local data, jeli.json / fo.deploy.json; exits 1 if something is broken |
| `serve` | `start [dirPath]` | Local static file server for previewing a build (`--port`, `--dir`, defaults `dist`:8080). Local only (`127.0.0.1`) unless `--host=0.0.0.0` |

Most commands prompt for an org/app selection automatically when needed.

## Signing in

```
foctl login
```

Asks for your email and password. Without prompts: `FOCTL_EMAIL` / `FOCTL_PASSWORD`, or an auth file:

```
foctl login --auth ~/.foctl/auth.env
```
```
FOCTL_EMAIL=you@example.com
FOCTL_PASSWORD="your password"
```

The file must be readable only by you (`chmod 600`) and, if it's inside a git repository, git-ignored - otherwise
login refuses to use it. Flags (`--email`) win over environment variables, which win over the file.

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
  `--yes` answers confirmations with yes and takes each question's default.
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
`jeli.json`; flags override it:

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

Keys: `bucket`, `exclude`, `cache`, `cacheControl`, `gzip`, `prune`, `purge`, `private`, `force`, `concurrency`.
Credential keys (`S3_BUCKET_KEY`, `DIGITAL_OCEAN_TOKEN`, ...) are refused.

### Direct mode (platform deploys)

Passing an env file skips the org/app and the API entirely: fo-cli signs requests itself (AWS SigV4, no extra
dependencies), uploads straight to the S3-compatible bucket, then purges the DigitalOcean CDN with your own token.
Use it for apps you can't reach through the API, such as the core app's frontend.

```
npm run foctl -- buckets deploy frontend-only --env .focli/deploy.env --yes
```

(`--env-file` works too.) Through `npm run`, keep the `--` so npm passes the flags on. `--direct` without `--env`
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

An env file inside a git repository must be git-ignored (`.focli/` already is), or the deploy refuses to run.
Objects are uploaded `public-read` unless `--private` or `S3_BUCKET_NO_ACL=true`. `foctl buckets deploy <org> <app>
[project]` (no `--env`) deploys through that app's storage instead.

## Promoting changes

Your workspace (`.focli/<org>/<app>/`) holds what you pulled and edited: table schemas and queries in `fo.json`, plus
`functions/hooks`, `functions/controller` and `templates`. `promote` sends it to the app in one go:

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
3. Queries are saved, and API routes the app doesn't have yet are added and published.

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

## Local data files

Project-local (created by `foctl init`, git-ignored):

| File | Contents |
|---|---|
| `.focli-path` | Project root. Points at your local data folder below (`.focli/` by default; set via `foctl init <pathName>`) |
| `.focli/.env` | Environment config: API host, API key, org/app, auth server key |
| `.focli/fo.json` | Local mirror of your orgs → apps → sites/APIs/db/buckets |
| `.focli/<org>/<app>/...` | Downloaded PHP controller/hook source, CMS directory mirror |

Machine-wide (in your home directory, shared across every fo-cli project):

| File | Contents |
|---|---|
| `~/.foctl/session` | Bearer/refresh tokens per environment. Log in once with `foctl login`; every project's `assumeRole` calls reuse it |

## Tests

```
npm test
```

Runs `node:test` (no extra dependencies): request signing against the AWS SigV4 example, endpoint forms, exclude
patterns, cache rules, deploy config, path safety, env-file parsing, the dispatcher, non-interactive prompts,
`vars` secret handling, the `serve` hardening, export options, the schema diff and the promote archive.
`test/routes.test.js` checks every API call against the platform's published route list
(`https://docs.frontendonly.com/apis/spec.json`, or `FOCTL_DOCS_URL`); it's skipped when the list can't be fetched.

## Contributing

Run `npm test` before opening a pull request, and add a test under `test/` for any behaviour you change.
