# Local data files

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
