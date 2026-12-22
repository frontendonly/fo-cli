# Deployments

`foctl deployments` manages an app's servers, the same ones listed on the dashboard's Deployments page.

```
foctl deployments <method> <org> <app> [options]
```

Pick a deployment with `--deployment <env>`. When an env has several deployments (for example `prod` with FULL and
REDIS), add `--type <type>`. With only one deployment, it's used without asking. Every command that changes
something asks first; `--yes` answers yes.

Inside a project, a target from `fo.project.json` can stand in for `<org> <app>`: `foctl deployments ssh live` uses
the target's app and picks the deployment its `"deployment"` names (an env name or host). With no target word the
`live` target is used. `--deployment` still wins, and naming another org and app ignores the target.

## Commands

| Method | What it does |
|---|---|
| `list` | Running deployments. `--all` also shows entries that aren't deployed yet; `--json` for scripts |
| `update` | Pulls the latest platform code onto the server and restarts it (the dashboard's Update Code) |
| `deploy` | Creates the server for an entry that isn't deployed yet. `--param KEY=value` (repeatable) gives the configuration the type asks for. `--all` deploys every pending entry, data stores first |
| `deploy --replace` | Replaces a live server: removes it, then creates it again under the same env name. See [Replacing a live server](#replacing-a-live-server) |
| `switchover` | Replaces a live server with no downtime. `--canary` holds the new server until `switchover promote`; `status`, `promote`, `cancel`; `--no-wait` returns after starting. See [Switching over](#switching-over-without-downtime) |
| `addon add` / `addon remove` | The Database add-on on a live FULL server. `add --copy none\|structure\|data` (default `structure`) copies from the app's platform database; `remove` backs the server's database up to the platform (kept in the app's snapshots, and copied into its platform database when it has one) before the engine stops |
| `remove` | Deletes the server and keeps the entry, so it can be deployed again. `--full` deletes the entry too |
| `sync` | Records a changed IP address or new domains from the cloud provider, and repoints DNS to the new IP |
| `domain attach <domain>` | Points a domain at the server (`--proxied` to proxy it through Cloudflare) |
| `domain status <domain>` | The domain's edge certificate status |
| `resize --size <slug>` | Moves the server to a bigger size. Growing the disk can't be reversed |
| `power <action>` | `reboot`, `power_cycle`, `shutdown`, `power_off` or `power_on` |
| `standby` | Adds a standby entry for a DB or REDIS primary, named `<env>-replica`. It's placed with the primary unless you pass `--provider`, `--region` and `--dataCenter`. Deploy it with `deploy --deployment <env>-replica` |
| `promote` | Makes a DB standby the primary. The old primary isn't demoted, and anything pointing at it isn't changed |
| `uptime` | The deployment's recent health samples (latency, error rate, CPU, memory, disk) |
| `diff` | The deployment's build and runtime next to live, and what to do. See [Comparing with live](#comparing-with-live) |
| `ssh` | An interactive shell through the platform's SSH proxy. Needs Node 22 or newer; connects to `ssh.<platform domain>`; `--ssh-host <host>` to override |
| `dedupe` | Removes duplicate entries for the same env and type, keeping the live one (or the oldest) |
| `previews [list\|rm]` | Lists preview environments, or deletes all of them |

## Comparing with live

`diff` asks the deployment's own server for its build, and the platform for the live build, and shows them side
by side: version, commit, deploy time, PHP and OS, the build the server was created from, its last update, and how
much data is kept on the server. It ends with a state:

| State | Meaning | What to do |
|---|---|---|
| current | Same commit as live | Nothing |
| behind | An older build the server can run | `update` |
| incompatible | The server's PHP or extensions can't run the live build | `deploy --replace` |
| legacy | The server is too old to report its build | `deploy --replace` |

```
foctl deployments diff ONE-FE shop --deployment prod
foctl deployments diff ONE-FE shop --host 3c3be193....frontendonly.com   # a server the app's list doesn't show
```

"Data on server" is the whole storage folder on servers that report it, and only the app's files (functions,
files, templates, site files, logs, snapshots) on older ones. That's not the database, so check it separately before
replacing an older server.

## Replacing a live server

`deploy` refuses a live deployment unless you pass `--replace`. The server is removed and a new one is created under
the same env name, so its hostname, certificate and deploy key stay the same. The deployment is unavailable while
the new server installs, usually several minutes.

Types that keep data on the server (DB, REDIS, POSTGRES and other data stores) lose that data when replaced, so they
also need `--wipe`:

```
foctl deployments deploy ONE-FE shop --deployment prod --replace
foctl deployments deploy ONE-FE shop --deployment cache --replace --wipe
```

Before replacing a FULL or APIS server, check that nothing is stored only on that server, and take a backup if the
app has the `db.backup` job.

For no downtime, use `switchover` instead.

## Switching over without downtime

`switchover` asks the core to build a second server for a live deployment under the same name, so the hostname,
certificate and deploy key match. Once it answers its health check, its certificates are copied over, traffic moves
to it, and the old server keeps serving cached DNS for a few minutes before it's removed. foctl follows each step and,
when it's done, records the new server on the deployment.

```
foctl deployments switchover ONE-FE shop --deployment prod
foctl deployments switchover ONE-FE shop --deployment prod --canary     # stops when the new server is ready
foctl deployments switchover ONE-FE shop promote --deployment prod      # moves traffic to the canary
foctl deployments switchover ONE-FE shop cancel --deployment prod       # removes the new server, before traffic moves
foctl deployments switchover ONE-FE shop status --deployment prod       # follow one started with --no-wait
```

- Providers: DigitalOcean, self-hosted nodes, AWS, GCP and Azure. An Azure production server keeps SSH closed; the
  core opens it to its own address only while it copies the certificate.
- Types: stateless ones only (FULL, APIS, WS, CONSOLE, SOCKET-ADMIN, AI, IDP, CUSTOM_APP). A FULL server with the
  Database add-on keeps its data on the server and can only be replaced.
- If anything fails before traffic moves, the new server is removed and the old one keeps running.

## Examples

```
foctl deployments list ONE-FE shop --all
foctl deployments deploy ONE-FE shop --deployment staging --param JWT_SECRET=...
foctl deployments update ONE-FE shop --deployment prod --yes
foctl deployments domain ONE-FE shop attach shop.example.com --deployment prod
foctl deployments resize ONE-FE shop --deployment prod --size s-2vcpu-4gb
foctl deployments uptime ONE-FE shop --deployment prod
```

Scheduler jobs on a deployment are under [`foctl jobs`](../README.md#commands).
