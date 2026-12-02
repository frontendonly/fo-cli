# Promoting changes

For an app whose backend lives in its repo, use [`foctl backend`](backend.md) instead. `promote` works from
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
