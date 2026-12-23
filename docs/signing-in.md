# Signing in

```
foctl login
```

Signs in to the active environment (`--env <name>` on any command, else a project target's with `--to <target>`, else
`~/.foctl/.env` `default`; see [Targets](backend.md#targets-and-testing-locally)). It asks for your email and password unless it finds them:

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
