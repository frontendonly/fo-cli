# Scripting and CI

- **Any prompt can be answered by a flag** with the question's name (`--version=1.2.0`, `--organisation=ONE-FE`).
  `--yes` answers confirmations with yes and takes each question's default (`buckets init` treats its yes/no
  settings as settings: `--yes` keeps their defaults). The "Select Environment" question for an app with standalone
  deployments is answered by `--appEnv <name>` (`--appEnv default` for the platform), since `--env` picks the foctl
  environment. Inside a project, the target's `deployment` in `fo.project.json` answers it when `--appEnv` isn't given.
- **Without a terminal**, a question that still needs an answer fails straight away and names the flag to pass,
  instead of hanging.
- **`--json`** prints a machine-readable result on stdout (lists, deploy results, job lists, `doctor`); every
  human-readable line goes to stderr, so `foctl ... --json | jq` works.
- **Exit codes:** `0` on success, `1` on any failure (including a failed upload or CDN purge).
- **Login without prompts:** `FOCTL_EMAIL` and `FOCTL_PASSWORD`. A `--password` flag works but warns, since it ends
  up in shell history and the process list.
- Session and config files are written owner-only (`0600`); older ones are tightened the next time they're read.
