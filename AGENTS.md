# AGENTS.md

bookmarks-sync: two-way sync between GitHub and the soma `bookmarks`
table. Stars are GitHub-tagged bookmarks and GitHub list membership mirrors the
other tags, via a three-way merge against the last agreed state (semantics in
README "Sync semantics"). Cloudflare Worker (cf-site template) with a minimal
status page; sync runs on a CF cron trigger + manual endpoint.

## Project decisions

- **CF Worker, not modal-service**: wrangler.jsonc IS the IaC — no terraform.
- **Sync state = the `SyncState` Durable Object** (SQLite backed, one
  instance named `github`, declared with its migration in wrangler.jsonc). It
  stores only the base `{repos: {nodeId: {key, lists}}}`; the bookmarks
  themselves live in soma. Losing it is safe: the next run is a union
  (stars + bookmarks), which can re-star repos unstarred since the last run. Retained bookmark
  tombstones still prevent recreating intentionally deleted bookmarks; a
  live replacement row for the same URL takes precedence.
- **Pure planner, thin I/O**: `plan.ts` decides everything from fetched
  inputs and is where merge behavior changes and gets tested; `run.ts` applies
  a plan and advances the base only for repos whose every write landed.
- **Vocabulary**: every `bookmarks.tags` option except Github is a GitHub
  list name. The Worker's hub token cannot change the catalog, so a new GitHub
  list needs its tag option added by an agent (`soma column set
bookmarks.tags --options ...`, then `soma doc` for the soma-map) before it
  syncs; until then the run flags affected bookmarks in `needs_review`. Soma
  catalog descriptions control matching GitHub list descriptions. Empty
  catalog descriptions leave existing text alone; trailing periods are stripped.
- **Owned infrastructure:** the `bookmarks-sync` Worker and its cron, the
  Bookmarks Sync vault, and its CI service account. The deployment token is
  minted by `scripts/provision.py` as an account token with Individual
  Workers Editor on `bookmarks-sync` alone. CI has no DNS, R2, D1, or Access administration permissions.
- Runtime settings: `GITHUB_TOKEN`, `GITHUB_PUBLIC_TOKEN`, `SOMA_HUB_TOKEN`, `SOMA_HUB_URL`,
  `SYNC_TOKEN`, and `BOOKMARKS_SYNC_HEALTHCHECK_URL` live in the owning project's
  ENV item (see `.env.tpl`; vault `Bookmarks Sync`). CI delivers them as Worker
  secrets.
- **GitHub access:** both PATs are independently minted for this project.
  `GITHUB_TOKEN` is fine-grained: Starring read/write and Metadata read on
  owned repositories, for complete reads (including private stars) and
  private star/unstar writes. `GITHUB_PUBLIC_TOKEN` is classic with exactly
  `public_repo,user`, for public stars and all supported list writes. Never
  substitute the public-only reader for complete reads or grant classic
  `repo` scope implicitly. Private list writes are reported as unsupported,
  excluded from the write budget, and keep that repo's base unsettled.
  Preserve the common 50-write budget across both credentials. Renew each
  before its recorded expiration, store it in this project's ENV item, and
  verify complete reads and routed writes. Never deploy an agent credential.
- **soma access:** `SOMA_HUB_TOKEN` is this project's own hub token,
  enrolled with the Soma profile `bookmarks-sync-writer-v1`, granting exactly
  `tables:read:bookmarks` and `tables:write:bookmarks` (no other table, no
  file, admin or catalog-write grant). The Worker reads the `bookmarks`
  table's GitHub-repository rows including tombstones (`POST /v1/rows/pull`
  as one `{batch:[...]}` pull of up to 5,000 rows, following `next_cursor`) and the tag vocabulary
  (`GET /v1/catalog/options?table=bookmarks&column=tags`), and
  pushes catalog-valid rows grouped by column set (`POST /v1/rows/push`: new
  bookmarks, sparse tag and `needs_review` updates, soft deletes with
  `deleted_at = updated_at`, `updated_at` ISO-8601 UTC ms). The catalog
  enforces the one-bookmark-per-url and Github-tag rules; a rejected row is
  reported in the run summary and its repo is re-planned next run. Never deploy
  the agent's hub token. The hub is reached by public fetch to configured
  `SOMA_HUB_URL`, authenticated by this project's scoped token. The
  `global_fetch_strictly_public` compatibility flag supports same-account
  workers.dev requests without a cross-project service binding.
- **Cron**: hourly via `triggers.crons` in wrangler.jsonc; each run spends at
  most `MAX_GITHUB_WRITES` GitHub writes and refuses to remove more than
  `MAX_REMOVALS` repos (`run.ts`). Manual runs via `POST /api/sync` with
  `Authorization: Bearer $SYNC_TOKEN` (`?dry_run=true`,
  `?allow_removals=true`); the shared secret is a stopgap until CF Access
  fronts the Worker.
- **Heartbeat**: the Bookmarks Sync project's `hourly-bookmark-sync` check
  follows the Worker's hourly UTC cron, with 75 minutes of grace and project
  email alerts. One missed hourly run can recover before an alert. The cron pings only after both sides have been read, all
  planned writes have landed, and the Durable Object base has committed.
  A verified no-change run also qualifies. Manual and dry runs never ping.
  Errors or deferred writes leave the check waiting so missing-run alerting
  covers incomplete runs. A list GitHub refuses to create is the exception: the
  run still pings, the repo is retried hourly, and the reason is in the log.
  Workers Logs retain the scheduled time, failure stage, outcome counts and the
  first 20 error messages (`errorDetails`). Heartbeat delivery failures have their own event. The
  sync API supplies detailed results to authorized callers.
- **Custom Worker entry** (deviation from the template): the CF adapter
  can't emit `scheduled()`, so it reads `wrangler.build.jsonc`
  (set in vite.config.ts) while the real `wrangler.jsonc` `main` is
  `src/worker.ts`, which wraps the build output and adds the cron handler.
  The adapter also points wrangler at its own output
  through `.wrangler/deploy/config.json`, which would deploy without the cron and Durable Object;
  `bun run build` removes that file, so always build with it, not bare `vite build`.
  Keep the two configs' `name`/`compatibility_date` in sync. Consequences:
  `checkJs` is off in tsconfig.json (svelte-check would otherwise type-check
  the generated bundle via the worker-configuration.d.ts `mainModule` import),
  and `bun run build` must precede any wrangler deploy/dry-run.

## Architecture rules

- **Backend logic that exists to serve this site lives HERE** as SvelteKit
  server routes (`+page.server.ts`, `src/routes/api/*/+server.ts`) — it all
  compiles into the one Worker. Do not create a separate backend for form
  handling, D1 reads, or thin API glue.
- **Bindings and `waitUntil` come from `cloudflare:workers`**, re-exported by
  `src/lib/server/bindings.ts` so specs can mock that module (`vi.mock` cannot
  intercept `cloudflare:workers` itself). `event.platform` does not exist.
- **SvelteKit 3 with `@sveltejs/adapter-cloudflare` 9. Don't raise the adapter
  to 10**: it replaces `wrangler.jsonc` with `cloudflare.config.ts`.
- Heavier Python work (AI pipelines, scraping, long jobs) does NOT belong
  here — that's Modal or the mac mini (see the `infra` skill).
- Bindings (D1, R2, KV, cron triggers) are declared in `wrangler.jsonc` —
  that file IS the IaC. They are typed in
  `worker-configuration.d.ts`; regenerate with `bun run gen`.
- Scheduled work attached to this site → [`triggers.crons`](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
  in wrangler.jsonc (free) — though Modal cron is the house default for
  standalone jobs.
- Private site? Put Cloudflare Access in front (Google SSO for browsers,
  Service Tokens for machine callers). Never roll custom auth for
  personal-only apps.

## Stack

Bun (never npm) · SvelteKit + Svelte 5 runes · Tailwind v4 · vitest ·
prettier. Config note: there is no `svelte.config.js` — adapter and compiler
options live in `vite.config.ts` inside the `sveltekit()` plugin.

## UI conventions

- The project favicon is a violet bookmark with opposing sync arrows, using
  explicit SVG fills and strokes for light and dark tab backgrounds.

- ALL design tokens (colors, fonts, spacing, radii) go in the `@theme` block
  in `src/routes/layout.css`. Components consume tokens, never raw values.
- Icons: heroicons.com ONLY — never emojis or generic unicode.

## Commands

Standard verb set (see global AGENTS.md) — the justfile is the interface,
not a script catalog; one-offs go in `scripts/` and run directly.

| Command                   | Purpose                                             |
| ------------------------- | --------------------------------------------------- |
| `just dev`                | Dev server (secrets injected via op)                |
| `just test`               | vitest                                              |
| `just check` / `just fmt` | wrangler types + svelte-check + prettier / auto-fix |
| `just build`              | Production build                                    |
| `just logs`               | `wrangler tail` on the deployed Worker              |
| `just sync-secrets`       | Push `.env.tpl` → Worker secrets                    |
| `just deploy`             | test + build + `wrangler deploy`                    |

## TDD

Write the test first (`*.spec.ts` next to the code, or `src/**/*.svelte.spec.ts`
for components), then the code. Tests mock all HTTP — CI
(`.github/workflows/ci.yml`: `just check` + `just test` on push/PR) needs no
secrets. `.github/workflows/deploy.yml` checks types and Svelte diagnostics, tests, builds, deploys, and syncs
runtime secrets on pushes to main using the project's own deployment token.
