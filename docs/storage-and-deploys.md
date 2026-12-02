# Storage and frontend deploys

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
