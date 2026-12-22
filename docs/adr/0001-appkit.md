# ADR 0001: Databricks AppKit as the default boot, adopted incrementally

- **Status:** Accepted (2026-11-18; proposed 2026-11-17 after the spike)
- **Date:** 2026-11-18
- **Scope:** server bootstrap, packaging, Lakebase, telemetry, AppKit plugins
- **Tested with:** `@databricks/appkit@0.76.1` (exact pin in `devDependencies`), Node 22.22.3 (local), Node from `.nvmrc` (CI)

## Context

AI Prism runs an Express app written in JS (`server/index.ts` plus `server/routes/*`), bundled
by esbuild and served as a Databricks App through `app.yaml` → `node server-dist/appkit.mjs` (2.1.0; it was `index.cjs`, see the amendment).
The deploy has no `node_modules` (the repo's `.npmrc` sets `omit=dev` and the bundle is
pre-built), so **all runtime code must be inside the bundle**.

The plan asks for an incremental (strangler) adoption of `@databricks/appkit`: AppKit's
`server()` plugin owns the listener, `/health` and request telemetry; the existing routes are
mounted inside it, not rewritten. Before this ADR the AppKit boot existed only as an opt-in
spike (`APPKIT_BOOT=1`, separate `build:server:appkit` script), and flipping it on in
production would have needed a different `command` and a rebuild.

## Evidence

Spike (`feat/appkit-spike`, temporary artifacts not versioned) and this change
(`tests/appkit-boot.test.mjs`).

| # | Check | Method | Result |
|---|---|---|---|
| E1 | AppKit is ESM-only and needs Node ≥ 22 | `node_modules/@databricks/appkit/package.json` (`"type": "module"`, `exports` with `import` only, `engines`) | confirmed |
| E2 | An ESM bundle without stubs fails | `esbuild … --bundle --format=esm --target=node22` | fails on `@babel/preset-typescript/package.json` (via `@babel/core`) and `fsevents.node` (no loader) |
| E3 | The ESM bundle needs `require` for CJS dependencies | run without a banner | `Dynamic require of "node:http" is not supported` (sdk-experimental) → fixed with a `createRequire(import.meta.url)` banner |
| E4 | `vite` and `@ast-grep/napi` are imported statically | reading the bundle | without stubs: `Cannot find package 'vite'` outside `node_modules` |
| E5 | The stubbed bundle runs outside `node_modules` | `scripts/build-appkit.mjs` → `server-dist/appkit.mjs`, copied to a folder without `node_modules` | `/health` → `{"status":"ok"}`; SPA at `/`; `/api/me` without a token → 401; with `x-forwarded-access-token` → 200 |
| E6 | Boot requirements | env variations | without `DATABRICKS_HOST`/auth: `Databricks authentication failed`. With `lakebase()` in the plugin list and outside `NODE_ENV=development`: `Missing required resources: postgres [lakebase]` without `PGPORT`/`PGSSLMODE`, and `PGUSER` or `DATABRICKS_CLIENT_ID` required |
| E7 | HTTP calls during boot | mock workspace on 127.0.0.1 recording requests | `GET /api/2.0/preview/scim/v2/Me`, whose response must carry `x-databricks-org-id` (otherwise `resourceNotFound("Workspace ID")`). **Boot does not connect to Postgres** (`pg.Pool` is lazy) |
| E8 | AppKit's body parser runs before ours | `plugins/server/index.ts` (`express.json({ limit: bodyLimit ?? "1mb" })`) | the 1 mb default would reject bodies our `express.json({ limit: '40mb' })` accepts → **`server({ bodyLimit })` is mandatory** (`APPKIT_BODY_LIMIT`, decision 5) |
| E9 | Seam without rewriting routes | `server/index.ts` exports `app` and only listens when `APPKIT_BOOT !== '1'`; `server/appkit.ts` does `appkit.server.extend(app => app.use(legacyApp))` | `/health` comes from AppKit (registered before extensions); every other route from our app |
| E10 | The legacy bundle has no `/health` | CJS bundle, `GET /health` | 200 **only because the SPA catch-all answers** with HTML |
| E11 | Without the flag the legacy app also listens | AppKit bundle without `APPKIT_BOOT=1` | two listeners. The "do not listen" flag must be set before `index.js` is evaluated on every AppKit path |
| E12 | AppKit as CJS | `--format=cjs` with the top-level `await` wrapped | builds and runs; the only blocker is the top-level `await` in `server/appkit.ts` |
| E13 | Dev without a bundle | `node server/appkit.ts` (with `node_modules`) | `/health` 200, `/` 200 (static, because `client/dist` exists) |
| E14 | `tsc --noEmit` | `npm run typecheck` (`allowJs`, `checkJs: false`) | exit 0 |
| E15 | Lockfile | `npm install --save-dev --include=dev --save-exact @databricks/appkit@0.76.1 …` | 305 packages added (AppKit tree, including `@opentelemetry/*`); URLs point at `registry.npmjs.org` |
| E16 | Default boot through the launcher (G-boot) | `tests/appkit-boot.test.mjs`: build into a temp folder (or `APPKIT_BOOT_DIST=server-dist` after `npm run bundle`), copy away from `node_modules`, clean env, mock workspace | default: `/health` JSON `{"status":"ok"}`, SPA, `/api/me` 401, 2 MB JSON POST to `/api/deck-templates` → 401 (not 413), SCIM `/Me` called, with `legacy.cjs` **absent**; `APPKIT_BOOT=0`: SPA, 401, 2 MB POST → 401, no `/health` JSON and no workspace call, with `appkit.mjs` **absent**; no `PG*` variables needed. Also: an unknown `/api` path returns our JSON 404 under AppKit (the Express chunk resolved `client/dist`), the launcher logs its path, every `server-dist/` file ≤ 9.5 MB, `app.yaml` never sets `APPKIT_BOOT: '1'` |
| E17 | Artifact sizes | `npm run build:server` | first cut, one ESM file: `appkit.mjs` 12.49 MB, **over the 10 MB per-file limit of Databricks Apps** ("App files can't exceed 10 MB. If any file in the app directory exceeds this limit, deployment fails", [Develop Databricks apps](https://docs.databricks.com/aws/en/dev-tools/databricks-apps/app-development)). Split ESM: `appkit.mjs` 3.06 MB + 27 `appkit-*.mjs` chunks (largest, the Express app, 7.84 MB); `legacy.cjs` 8.78 MB (largest file); `index.cjs` ≈ 1.4 KB; ≈ 21.2 MB total |

Not verified here (see "Live validation"): a boot inside the Apps runtime, a real Lakebase
connection under the AppKit boot, OTLP export from the Apps runtime.

## Decision

1. **AppKit is the default boot, in strangler mode.** `server()` owns the listener and
   `/health`; the existing Express app is mounted as a sub-app via `appkit.server.extend`. No
   route is rewritten.
2. **Launcher (option A).** `app.yaml` keeps `command: node server-dist/appkit.mjs` (2.1.0; it was `index.cjs`, see the amendment).
   `server-dist/index.cjs` is `boot.cjs` (removed in 2.1.0), copied unbundled: `APPKIT_BOOT=0` →
   `require('./legacy.cjs')`; anything else → `import('./appkit.mjs')`. Each branch loads only
   its own artifact, so a broken AppKit bundle cannot break the rollback. The launcher logs
   the path it chose (`[boot] APPKIT_BOOT=…`), so a typo such as `false` is visible.
   - **`app.yaml` does not set `APPKIT_BOOT`**; it documents the knob in a comment with the
     `'0'` rollback lines commented out. Unset means AppKit in the launcher. It must never be
     `'1'`: that value is the internal "embedded, do not listen" signal of
     `server/index.ts`, and until a release PR rebuilds `server-dist/`, the committed
     `server-dist/index.cjs` is the pre-launcher legacy bundle, which would then never
     listen. Unset keeps every commit deployable with either artifact (G-boot asserts it).
   - Rejected, option B (`command: node server-dist/appkit.mjs`): simpler, but a rollback
     would need a different `command` and the legacy artifact would no longer ship.
3. **Packaging.** `npm run build:server` (`scripts/build-appkit.mjs`, also part of
   `npm run bundle`) emits the launcher, `legacy.cjs`, and the AppKit side as split ESM:
   `appkit.mjs` plus content-hashed `appkit-*.mjs` chunks (esbuild `splitting`; the dynamic
   `import('./index.js')` in `server/appkit.ts` puts our Express app in its own chunk). The
   chunks sit flat in `server-dist/` because the bundled `index.js` and `db/migrate.js` resolve
   `client/dist` and the migrations from their own file. The AppKit side is esbuild ESM
   `--target=node22` with throwing stubs for `vite`, `@ast-grep/napi`, `@babel/core`, `fsevents`
   (`scripts/appkit/stubs/`) and a `createRequire` banner. `legacy.cjs` keeps the build the app
   always had (CJS, `node18`), so the rollback path does not depend on the AppKit bundling.
   - Size rule: **every file under `server-dist/` ≤ 10 MB**, the Databricks Apps per-file
     limit (E17). G-boot asserts it on the real build output and fails at 9.5 MB to leave
     headroom. There is no total budget: the platform limits files, not the directory.
   - The legacy bundle repeats the Express app (≈ 8.8 MB) because the two outputs cannot
     share code across ESM/CJS. Making `legacy.cjs` a shim over the same ESM chunks would cut
     the total but make the rollback depend on the AppKit bundling, so it was not chosen. The
     duplication ends when the legacy path is removed (follow-up below).
   - Forward risk: `legacy.cjs` (8.78 MB) and the Express chunk (7.84 MB) grow with every
     server feature. The 9.5 MB gate fails CI first; the fix then is more split points
     (dynamic imports) on the AppKit side and, for `legacy.cjs`, removing the legacy path.
   - `server-dist/**` is rebuilt and committed by release PRs only, like `client/dist` (the
     CI dist drift check). Feature PRs do not commit it.
4. **`server/appkit.ts` sets the internal `APPKIT_BOOT=1` before importing `index.js`** (a
   dynamic import, since static imports are hoisted), so `node server/appkit.ts` and the
   bundle never open a second listener (E11). AppKit listens on the same interface rule as the
   legacy listener (`listenHost()`: loopback while the dev identity fallback is on).
5. **`bodyLimit`** on `server()` (E8): the shared constant `APPKIT_BODY_LIMIT` (`server/middleware/security.ts`), 64 MB since W1-4, so it admits the largest per-route body-limit class; asserted by G-boot on both boot paths and by `server/middleware/security.test.ts`.
6. **The `lakebase()` plugin is not adopted.** `server/db.ts` stays the owner of the Postgres
   pool; see "Lakebase" below.
7. **AppKit internal telemetry stays off** (`disableInternalTelemetry: true`; equivalent to
   `DISABLE_APPKIT_INTERNAL_TELEMETRY=true` or `DO_NOT_TRACK=1`). It sends `APP_STARTUP`,
   `HEARTBEAT` (every 5 min) and `REQUEST_METRICS` (per minute, per route) to Databricks with
   `app_id` = `DATABRICKS_CLIENT_ID`: metadata leaving the deploying organization's workspace, which conflicts
   with how the product is positioned. Turning it on is a product-owner decision.
8. **Dependencies stay in `devDependencies`** (`@databricks/appkit`, `typescript`, `@types/*`,
   and `@opentelemetry/api@1.9.0`, pinned exactly for the app's own spans). The bundle is
   self-contained, so the deploy still runs no `npm install`.
9. **G-boot in CI.** The unit step runs `tests/appkit-boot.test.mjs` against a fresh build;
   after `npm run bundle` a dedicated step runs it against the real `server-dist/`. An AppKit
   upgrade that breaks the ESM bundle (stubs, banner, boot calls) fails CI, not production.

## Lakebase: AppKit `lakebase()` vs `server/db.ts`

From `@databricks/lakebase@0.6.0` and `appkit/dist/plugins/lakebase/lakebase.js`:

| Aspect | `server/db.ts` | `lakebase()` (AppKit 0.76.1) | Impact |
|---|---|---|---|
| Endpoint variable | `PG_ENDPOINT` (`valueFrom: lakebase`), host resolved via REST | `LAKEBASE_ENDPOINT`; `PGHOST` from the resource | rename in `app.yaml`; whether `valueFrom: lakebase` injects `LAKEBASE_ENDPOINT` is **not verified** |
| SP identity | own `client_credentials`, cached token, `password` as a per-connection function | SDK (`DATABRICKS_CLIENT_ID/SECRET`), refresh every hour with a 2 min buffer | functionally equivalent; not tested live |
| Per-user fallback | OBO token as password, role = user e-mail | `asUser(req)` creates **one pool per user** with the user's OAuth | **incompatible with the model**: both need a PG role per user. AI Prism uses one role (the SP) and isolates rows per user in SQL. **Never adopt `asUser`** |
| `PGPASSWORD` (dev) | per-user pool with a fixed password | `lakebase({ pool: { password } })` for the SP pool | covers local dev |
| SSL | `rejectUnauthorized: false` | `PGSSLMODE=require` → `rejectUnauthorized: true` | **stricter**; may fail if the chain is not trusted by the runtime's Node. Not tested live |
| Limits | `max 8`, idle 5 min (now 2 min, `PG_POOL_IDLE_TIMEOUT_MS`), `maxLifetime` 30 min, `query_timeout` 60 s | `max 10`, idle 30 s, no `maxLifetime`, optional `statement_timeout` | would lose `maxLifetime` and `query_timeout` |
| Boot | lazy, no I/O until the first query | username lookup + resource validation; needs `PGUSER`/`CLIENT_ID`, `PGPORT`, `PGSSLMODE`, `LAKEBASE_ENDPOINT` in production | adds boot requirements (E6) |
| Telemetry | none | `lakebase.query` spans and `lakebase.*` metrics, **only with OTLP configured** | a real gain, obtainable with our own spans |
| Scope | Autoscaling (`/api/2.0/postgres/...`) | Autoscaling only (`docs/faq.md`) | same |

Decision: keep `server/db.ts`. The planned row-level security with a per-transaction identity needs
`SET LOCAL` on a pool the app controls, and `asUser` would reintroduce per-user Postgres roles.
AppKit's pool is a `pg.Pool`, so adopting the plugin later stays possible and reversible.

**Lakebase Provisioned** is out of scope: the bundle and `db.js` only implement Autoscaling
(`postgres_projects`/`postgres_endpoints`), as does AppKit. Provisioned support would be a new
feature with its own ADR.

## Telemetry (OpenTelemetry)

How AppKit behaves (`dist/telemetry/telemetry-manager.js`, `docs/configuration.md`):

- Without `OTEL_EXPORTER_OTLP_ENDPOINT` **nothing is exported**: no meter or logger is
  created, and the tracer only starts if a plugin registers a processor.
- With the endpoint it exports traces, metrics and logs over OTLP/HTTP-proto; `service.name`
  comes from `OTEL_SERVICE_NAME` or `DATABRICKS_APP_NAME`. `server()` registers http/express
  auto-instrumentation (span names `METHOD /route`).
- `@opentelemetry/api` is in the bundle, so app code can call `trace.getTracer(...)`; without
  a global provider the spans are no-ops.
- How the Databricks Apps runtime hands an OTLP endpoint to the process is **open** until
  verified live.

Manual spans and attributes are specified in the operations work (follow-up below). Rule kept
from the spike: span attributes never carry an e-mail address, prompt text or raw SQL.

## Plugins

| Plugin | Fit | Why |
|---|---|---|
| `server()` | **yes** | owns the listener, `/health`, error handling; mounts our app without rewriting routes |
| `lakebase()` | **no** (see Lakebase) | only adds boot requirements; `asUser` conflicts with the single-role model |
| `files()` | candidate | named volumes could cover `imageStore`, but the current flow uses specific SP/OBO identities |
| `analytics()` | new screens only | needs named SQL in `config/queries/` with typegen; does not replace dynamic warehouse calls or UC Functions |
| `genie()` | does not replace | covers AI/BI spaces; AI Prism uses Genie One over MCP |
| `serving()` | does not replace `llm.js` | invoke/stream proxy; our loop needs tool calls, the cost ledger, routing and the gateway's OpenAI-compatible API |
| `jobs()`, `database()` (beta), `agents()` (beta) | out | no use case today / beta |
| Chat SSE loop, studios, artifacts, multi-model catalog | **stay in Express** | no plugin covers them |

## Consequences

- **Positive:** a standard boot with a JSON liveness endpoint (`/health`), request telemetry
  available once a collector exists, a base for `@databricks/appkit-ui` in new screens, and a
  rollback that is an `app.yaml` value, not a rebuild.
- **Negative:** `server-dist` grows from one 8.6 MB file to ≈ 21.2 MB in 30 files while both
  paths ship; the chunk file names change with their content. If AppKit
  starts calling `vite` or `@ast-grep/napi` in production, the stubs throw an explicit error
  (G-boot catches it at upgrade time). One more exact-pinned 0.x dependency.
- **Risks:** a forgotten `bodyLimit` (413 on large uploads; asserted on both paths); internal
  telemetry turned on by default upstream (kept off explicitly); `asUser` used by mistake
  (reintroduces per-user roles).

## Rollback

- **AppKit misbehaves in production:** uncomment the `APPKIT_BOOT: '0'` lines in `app.yaml`
  and redeploy the **same** build (no rebuild): the launcher boots `legacy.cjs`. Commenting
  them out again brings AppKit back (never set `'1'`, see decision 2). Whether the Apps runtime also lets an operator change the variable without a
  redeploy is checked during live validation.
- **The launcher itself:** a code rollback (revert this change and rebuild) restores the
  single legacy bundle.
- AppKit changes no schema or data, so no rollback depends on a database migration.

## Live validation (pending)

Before this boot is considered proven in production, a test workspace deploy must show:
`/health`, one real chat turn, a Lakebase connection under the AppKit boot, one Genie One
on-behalf-of-user call, and the runtime's `process.version`, replica count and any `OTEL_*`
variables it injects.

## Follow-ups

- ~~`docs/operations.md` §6.2 (rollback) documents `APPKIT_BOOT=0`~~ and ~~remove the legacy boot
  path after one release~~: both done in the amendment below (2.1.0).
- Manual spans (`chat.turn`, `llm.call`, `tool.call`, `db.query`) on `@opentelemetry/api`.

## References

- Package docs: `node_modules/@databricks/appkit/docs/` (v0.76.1): `plugins/server.md`,
  `plugins/lakebase.md`, `configuration.md`, `faq.md`, `privacy.md`, `architecture.md`;
  `node_modules/@databricks/lakebase/README.md`.
- Code: `server/appkit.ts`, `server/app.ts` (seam),
  `scripts/build-appkit.mjs`, `scripts/appkit/stubs/`, `tests/appkit-boot.test.mjs`,
  `app.yaml`, `.github/workflows/ci.yml` (G-boot).

## Amendment (2.1.0): AppKit is the only boot path

**Status:** Accepted (2026-12-21). Supersedes the launcher (decision 2) and the `APPKIT_BOOT=0`
rollback of this ADR.

The follow-up recorded above is done. The release 2.1.0 deletes:

- `boot.cjs` (the `server-dist/index.cjs` launcher) and the `APPKIT_BOOT` switch, in code,
  `app.yaml`, tests, CI and docs;
- the legacy bundle `server-dist/legacy.cjs` and `legacy-vendor-*.cjs`, and their build steps in
  `scripts/build-appkit.mjs` (with the legacy-only `chartRaster` stub);
- the `listen` branch and the plain-boot SIGTERM handler of the Express entry.

What remains:

- `server/index.ts` is now `server/app.ts` and exports `buildApp()`: it builds the Express app
  (middleware, routes, static frontend, final error handler) and never listens. `server/appkit.ts`
  mounts `buildApp()` through `appkit.server.extend`. Tests call `buildApp()` directly.
- `app.yaml` runs `command: ['node', 'server-dist/appkit.mjs']` (and `databricks.yml` pins the same).
  `npm start` and the `dev` scripts run the same entry (`node --watch server/appkit.ts`; the local
  identity fallback `LOCAL_DEV_MODE` is unchanged).
- RS-7: the `aiPrism()` plugin of `server/lifecycle.ts` owns setup and shutdown, and is the only SIGTERM owner (it replaces
  the old `turnDrain` plugin). `setup()` starts the agent scheduler, notes a leftover `SCHEDULES_IDENTITY`, wires and starts
  the scheduled-task engine (`SCHEDULES_ENABLED=1`, behind the engine guard) and arms the F5 event hub; under `NODE_TEST_CONTEXT`
  the schedulers stay off. `shutdown()` runs `Promise.allSettled` over `drainTurns(7500)` (live turns committed with
  keep-the-partial), `eventHub.close('shutdown')` (`bye` to every `/api/events` stream) and the scheduler stops, inside AppKit's
  10 s plugin budget (one hard deadline of 9.2 s: a step still pending then, such as a scheduler stop waiting for in-flight runs, is logged and abandoned); it is idempotent. `buildApp()` starts nothing.
- Rollback is a redeploy of the previous release (the 2.0.x tag or zip); see `docs/operations.md` §6.2.

**Live validation (A1b, `ai-prism-ws3`, AppKit boot, no `APPKIT_BOOT` set).** Round 1 on
`integration-w1 @b8393f79` and round 2 on `dev @6ac6bacb` (QA evidence `a1-evidence.md`): `/health`
200 with `x-request-id`; an unknown `/api` path answers the JSON 404, not the SPA; a streamed chat
turn (13 token frames, TTFT 7.1 s) persisted in Lakebase; a detached run replayed 3,553 sequenced
frames without gaps; a Genie One on-behalf-of call audited to the QA identity; Lakebase over TLS
with certificate verification on; Deck Studio accepted a 39 MB save and refused 50 MB with a JSON
413; one active instance; a redeploy mid-turn committed one assistant row and shut down inside
AppKit's budget, and `/api/events` reconnected (round 2, step 9); the SSE hold passed with one drop
resumed by `Last-Event-ID`. Not testable and deferred (non-blocking): scheduled-task event latency
(the schedules feature is off on ws3).

**Size.** `server-dist` loses `legacy.cjs` and the two vendor files (about 8.8 MB, measured in the
PR); every file stays under the 9.5 MB gate of `tests/appkit-boot.test.mjs`.
