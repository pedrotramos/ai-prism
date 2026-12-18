# AI Prism 2.0.0

**English** · [Português (Brasil)](docs/pt-BR/RELEASE.md) · [Español](docs/es/RELEASE.md)

2.0.0 is the first major release since 1.4.0. The full list of changes is in [CHANGELOG.md](CHANGELOG.md); this page is the
short version: what is new, what to do when you upgrade, what is not there yet, and how spending is governed.

## Highlights

### Versioning of artifacts

- Decks, spreadsheets and documents keep a **version history**. Every write is a version of the same artifact, with one
  identity shared by the chat and the studio; the studios have a **Versions** button, and you can save a version and restore
  one (migration `0036`).
- A share can grant edit access, read access to **all versions** (the future ones too), or a frozen copy of **only the versions you pick**
  (1 to 20 saved versions), chosen in the share dialog.
- The older copies that came from editing in the chat are linked to the current one by an operator command, never merged or
  deleted: see [artifact-versions-backfill.md](docs/artifact-versions-backfill.md).

### Agents and A2A

- One **Agents** tab lists every agent a person can use, with a badge for its source: **Studio**, **A2A** or **Unity Gateway**.
  Any of them can be called from a chat (the `@` in the composer, or as a tool the model calls).
- **Agent Studio** is a graph editor for building agents. Every save is an immutable version; **Publish** pins the version
  people you shared it with will run; an approval node pauses a run until the person approves.
- **Sharing:** a Studio agent is private to its owner, shared with people or groups as an editor or as a user. A share to
  everyone in the workspace or the account only takes effect after an administrator approves it.
- **A2A agents** (external agents) are registered by an administrator with one of three credential strategies:
  `databricks-obo`, `oauth2-user` (each person signs in at the provider) and `app-credential` (the card shows
  **Runs as the app**). A Databricks token is never sent to an external host.
- **Scheduled agents** run unattended as the app's service principal, off by default (`AGENTS_ENABLED`), with an admin approval
  and a per-run cost cap. See [docs/agents.md](docs/agents.md).
- A turn now **keeps running when the tab is reloaded or closed**, and the answer is saved; the client re-attaches to it
  (`TurnRunner`, migration `0039`). **Stop** cancels it, and a turn is limited to 10 minutes (`TURN_MAX_MS`).
- **Smart routing:** a model choice of `auto` can pick the model tier and the reasoning effort with OpenJev. It ships in
  **shadow** mode (the decision is logged, never applied). The intent router now defaults to `race` (OpenJev and the Haiku
  classifier together).

### Slides and the visual review

- Slides are generated **live**: each slide streams and the studio shows the title and then the blocks as the model writes them.
- Slides carry the design system's own CSS, and decks can have **charts** (the model picks the type; the slide stores only the
  data) and **maps** (choropleth and point maps, with the geometry bundled offline; the `.pptx` gets a PNG of the map).
- The **render host** (`server/slideRender/`) measures each slide in a headless browser on the server and the slide checker
  (`shared/slideLint`) reports overflow, overlap, near-alignment, uneven spacing, contrast, fonts outside the design system,
  broken images and empty slides.
- The **visual review** is on by default (`DECK_VISUAL_REVIEW=full` in `app.yaml`). Each generated slide is rendered in the
  render host, checked and, when the checker finds something, fixed by the deck's own model; in `full` mode a vision pass looks
  at each slide once. The deck is never blocked: what cannot be fixed is delivered and reported. A fix is kept only if the score
  really improves, and it never removes or invents a number or touches a design system image. It runs on the three turn routes
  (chat, continue, regenerate), in `create_deck` and `update_deck`, and in the studio's AI edit (`/tweak`).
- **What you see.** Each slide on the rail carries a live chip (building, checking, fixing, then ok, fixed or "n alerts"), and
  the studio shows a banner ("Reviewing the deck visually: you can browse, editing is back when it finishes"). During the review
  the editor is off, but slide navigation, the rail and Present stay free. When it ends, the studio and the chat card show a
  summary (slides checked and adjusted) and list each alert left: slide, rule and the element's text snippet, up to 20. A review
  with alerts left, or slides not checked, is shown as a warning, never as success; a review that could not run says the deck was
  delivered without verification.
- **Outcomes.** Each version records `passed`, `fixed` or `incomplete`. Charts are drawn in the check render with the same
  renderer the client uses (offline) and reviewed like the rest of the slide; a slide whose chart cannot be drawn (for example a
  map without its geometry) is skipped with the reason `chart_unrendered`, so the deck is `incomplete` and never `passed`. The
  review's fixes do not create a new artifact version: they are written in the one version the turn makes, and that version records the outcome (migration `0053` adds `incomplete`).
- Artifacts have **thumbnails** (`ARTIFACT_THUMBNAILS`).

### Scheduled tasks and chat

- **Scheduled tasks run while you are offline, with your own credential.** Ask in chat, confirm the schedule card, and AI Prism
  asks the question again at the time you chose, as you, with your permissions. It goes through an account-level **public OAuth
  integration** that `./deploy.sh` (`deploy.ps1` on Windows) creates (`scripts/schedules-oauth.sh`): there is **no client secret** to rotate. The
  token keys are kept in **Unity Catalog secrets** by default, with a fallback to a secret scope owned by the app's service
  principal on metastores that use privilege model 1.0. It is **off by default** (`SCHEDULES_ENABLED`); an administrator sets the
  envelope in Settings: on or off, and the minimum frequency. Each schedule card shows the **last run** (its time and a green
  or red dot) and the **next run**. **Turn off** removes the stored authorization, and **Resume** asks for it again.
  See [docs/schedules.md](docs/schedules.md) and [docs/oauth-connection.md](docs/oauth-connection.md).
- **Answers keep running when you leave the chat.** Open another chat or start a new one and the answer carries on; an unread dot
  marks the chat when it ends (red if it failed); opening the chat clears it. A turn that ends while you watch it leaves no dot.
- **The streamed text is paced**, so it flows smoothly instead of arriving in bursts.
- **An unconfirmed Stop is said honestly:** if the server has not confirmed the stop after 30 s, the chat shows a notice.
- **The "Spent this month" dialog adds up:** its lines sum to the total, the deploy check's spend is labelled, the figures are
  rounded by largest remainder, and an item with no price, such as web search, says so. See
  [docs/cost-reconciliation.md](docs/cost-reconciliation.md).
- The **Powered by** credit links to the Unity Gateway page.

### Observability Center

- An admin-only page (`#/observability`) with four tabs: **Activity**, **Shares**, **Agent approvals** and **Audit**.
- **Metadata only:** admins see counts, kinds, e-mails and dates, never the title or content of a chat or an artifact. The
  reads go through fixed-column `SECURITY DEFINER` functions. Opening one user's activity is itself audited.
- An admin can **revoke a share** or **approve, reject or revoke an agent share**, always with a reason of 1 to 500 characters;
  the decision, the owner's notification and the audit row commit together.
- Details: [docs/operations.md §6.22](docs/operations.md#622-observability-center-200-what-admins-see-and-do).

### Cost governance

See [Cost governance in production](#cost-governance-in-production) below. In short: **the app-level monthly budgets are gone**;
limits and alerts are the workspace's native budgets; the per-call ledger, the cost meter and the cost dashboard stay.

### Security hardening

- **Egress CSP enforced by default:** the browser loads images, fonts, styles, media, fetches and frames only from the app
  itself (plus `data:` and `blob:`), so text a model writes cannot make the browser call an outside host. An admin allows a
  design system's remote origin in **Settings > Administrators > External asset origins**, with no redeploy.
- **Row-level security** enforced by the database for user data, and the admin reads of the audit trail and the usage ledger
  no longer depend on a per-transaction flag alone (migration `0046`).
- **CSRF** refusal of cross-site writes, per-route **body limits**, per-user **rate limits**, security headers, and a sanitizer
  for design-system thumbnails that now render in a sandboxed frame.
- **ZIP guard** for Office documents and skill packs, and **ZIP and folder attachments** read by an extractor in an isolated
  worker.
- **Keyed audit hash:** with `APP_AUDIT_HASH_KEY` the admin audit trail's actor is an HMAC of the e-mail, not a plain hash.
- A2A: the user's Databricks token never goes to an external host, PKCE (S256) with a sealed `state`, and remote-agent text is
  capped and treated as untrusted.

### CI

- Every pull request to the integration branch runs **sharded CI** (the node suite and the Playwright run each split in 4
  shards) and one required check, `CI gate`. A `Lakebase branch` workflow proves the migrations (up, down to 0, up again)
  and the isolation and RLS suites on a real Lakebase branch.
- Release notes live in `CHANGELOG.md` under `## [Unreleased]`; the `Changelog (G-cl)` job requires every PR to edit it (or carry `skip-changelog`).

## Upgrading from 1.4.0

### Before you deploy

1. **Node 22.18 or newer** for development, tests, QA and `npm run dev*` (`engines` in `package.json`). The app runs on the
   Databricks Apps runtime as before.
2. Deploy with a **Databricks CLI at 1.20 or newer**: `deploy.sh` and `deploy.ps1` fail fast on an older one.
3. Read the **Deploy notes** of the [2.0.0 changelog section](CHANGELOG.md): the notes there are the complete list.

### Database

- **Migrations run at boot and up to `0060`.** A fresh database has 55 migrations; the numbers `0004`, `0013`, `0022`, `0023`
  and `0041` do not exist. The migrations since 1.4.0 are `0031` to `0060` (shares that never expire, message cost, user
  preferences, tour, artifact versions, model routing, turn runs, OAuth connection, studio agents and agent sharing, the agent
  catalog, admin read hardening, observability, the A2A OAuth `state` ledger, the deck review outcome, scheduled tasks and their token keys, the cost reconciliation and answers that keep running in the background, among others).
- Every migration has a `down`. After the deploy, as the table owner, run `node scripts/migrate.mjs grants` (or the full
  `prepare`/`up --role` sequence): see [docs/operations.md §6.4](docs/operations.md#64-database-migrations).
- `0047` builds five indexes that block writes for a few seconds: apply it in a quiet window.
- `0053` only replaces the function of the trigger `aipv_head_after` (so a version can record `incomplete`): idempotent DDL, no
  row is touched, and its `down` restores the function from `0036`.
- `0054` to `0057` create the tables of scheduled tasks, the offline grants (the refresh token as an AES-256-GCM envelope) and the
  metadata of the token key ring (where each key is stored). `0058` and `0059` add `usage_ledger.turn_id`, `context` and
  `session_ref` (and a trigger that fills `session_ref`) so every cost figure adds up. They are additive; each has a `down`.
- `0060` adds two nullable timestamps to `turn_runs`, `backgrounded_at` and `opened_at`, and a partial index (`turn_runs_unread`). They
  record that you left a chat while its answer ran and when you opened it again, which is what the unread dot reads. No content is
  stored. Idempotent DDL; its `down` drops them.
- `0048` lets `project_files.name` carry a `/` (up to 512 characters). Its `down` fails if ZIP members with a `/` exist.
- The tables `app_budget_settings`, `app_budget_rules` and `user_budget_snapshot` are no longer used and are **not** dropped at
  boot. To clean up, as the schema owner: `DROP TABLE IF EXISTS user_budget_snapshot, app_budget_rules, app_budget_settings;`.
- Artifacts that already exist have no version history. The operator backfill command in
  [docs/artifact-versions-backfill.md](docs/artifact-versions-backfill.md) gives each one a v1 and links the older copies made
  by chat edits; read it before you run it.

### New secrets and settings

| Name | Where | Needed for |
|---|---|---|
| `A2A_TOKEN_ENC_KEY` | a secret resource (`bundle/optional/a2a-token-key-secret.yml.example`), `valueFrom: 'a2a-token-enc-key'` in `app.yaml`; 32 random bytes in base64 | A2A agents on `oauth2-user` (it seals each person's tokens). Use the same value on every replica. Never a literal in `app.yaml`. |
| `A2A_OAUTH_REDIRECT_BASE` | `app.yaml` (an https origin) | Only to override the redirect base, which is `DATABRICKS_APP_URL` by default. |
| `APP_AUDIT_HASH_KEY` | a secret resource (`bundle/optional/audit-hash-key-secret.yml.example`), `valueFrom: 'audit-hash-key'` | The keyed hash of the admin audit trail. Without it the app falls back to the old unsalted hash and logs one boot warning (`APP_AUDIT_HASH_KEY is not set`). Keep the same key across deploys: a new key changes every new hash. |
| `USAGE_TIMEZONE` | `app.yaml` | The time zone of the cost meter's month. If you had set a zone in the old budgets, set it here. |
| `AGENTS_ENABLED` | `app.yaml` (`'1'`) | Scheduled agents. Off unless set; an admin must also turn the feature on in Settings. |
| `SCHEDULES_ENABLED` | `app.yaml` (`'1'`) | Scheduled tasks that run as the user. Off unless set; an admin must also turn the envelope on in Settings. Run `./deploy.sh --account-profile <ACCOUNT_PROFILE> <PROFILE>` once (an account administrator): see [docs/schedules.md](docs/schedules.md). |
| `OAUTH_CONNECTION_CLIENT_ID`, `SCHEDULES_KEY_STORE`, `SCHEDULES_KEY_SCHEMA`, `SCHEDULES_KEY_SCOPE`, `SCHEDULES_KEY_STORE_REASON` | `app.yaml`, written by the deploy | The integration's client id and where the app keeps its token keys (`uc` by default). Plain values, none is a secret. |

### Defaults that changed or are new

| Setting | Default in 2.0.0 | Notes |
|---|---|---|
| Egress CSP | **enforced** | Emergency switch: `CSP_EGRESS=report` (that exact value) and redeploy the same build. A design system that lost a remote font or image: allow its origin in the admin card instead. [operations.md §6.17](docs/operations.md#617-egress-csp-200-allow-an-origin-emergency-switch-reading-the-logs) |
| `INTENT_ROUTER` | `race` | OpenJev (`system.ai.openjev-qwen35-4b`) and Haiku start together. Revert with `INTENT_ROUTER=haiku`. A workspace without the endpoint uses Haiku. |
| `MODEL_ROUTER` / routing mode | `shadow` | Decisions are logged, never applied. `MODEL_ROUTER=off` turns it off. `on` needs the three tiers set by an admin. |
| `TURN_RUNNER` | on | `TURN_RUNNER=0` restores the previous attached behaviour with no schema change. `TURN_MAX_MS` (600000) and `TURN_MAX_ACTIVE_PER_USER` (3) bound a turn. |
| `DECK_VISUAL_REVIEW` | `full` | Set in `app.yaml`; the server code treats an unset variable as `off`. `check` keeps the geometry and contrast checks and drops the vision pass; `off` turns the review off. Redeploy after a change. Cost and bounds: see [Cost governance](#cost-governance-in-production). |
| `GENIE_FULL_EXPORT` | off | The "download full result (CSV)" for Genie One answers is not offered until you set `GENIE_FULL_EXPORT=on`. |
| `ARTIFACT_THUMBNAILS` | on | `off` turns the thumbnails off, or `deck:off`, `spreadsheet:off`, `document:off` for one kind. |
| `AGENTS_ENABLED` | off | See above. |
| `SCHEDULES_ENABLED` | off | See above. |
| `SCHEDULES_OWNED_SCHEMA_RUNG` | off | Read by the deploy, not by the app (`scripts/schedules-oauth.sh`). Set to `1` to let the deploy try an app-owned schema (`<catalog>.ai_prism_keys`) when a metastore on privilege model 1.0 refuses `CREATE SECRET`; otherwise that case falls back to a secret scope. Leave it off until your platform team has proven it live ([docs/schedules.md](docs/schedules.md)). |

### What breaks behaviour

- **Monthly budgets are removed** (the Budgets tab, the per-user and per-group rules, the blocking of turns and the meter's ring).
  `/api/admin/budgets*` is gone and `/api/usage/summary` no longer returns `budget` or `display`.
- **The settings button left the header and the theme button left the sidebar**; both are in the account menu at the bottom of
  the sidebar and in Settings.
- **`DELETE /api/admin/shares/:id` is gone** (404). Use `POST /api/admin/shares/:id/revoke` with a `reason`.
- **`ensureSpGrants` is gone:** the grants are made by `migrate.mjs grants`.
- **The server build** now writes about 30 files to `server-dist/` (about 21 MB, from one file of about 8.6 MB), including
  `archive-worker.mjs`. The boot has a rollback: see the Deploy notes (`APPKIT_BOOT`).
- **The deck visual review is on after the upgrade.** A deploy that takes `app.yaml` as it is runs the headless browser and
  makes the review's model calls (ledgered as `deck_review`) for every generated deck. To keep the 1.4.0 behaviour, set
  `DECK_VISUAL_REVIEW` to `off` in the `env` of `app.yaml`.
- **New runtime dependencies:** among others `echarts`, `d3-geo`, `sanitize-html`, `yauzl`, `@xyflow/react`, `playwright-core`
  and `@sparticuz/chromium` (about 190 MB unpacked into `/tmp` on first use, which now happens by default because the slide review is on). The notices
  are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Known limits and what comes in 2.x

- **Schedules in the Observability Center are not in 2.0.0** (decision D66). There is no **Schedules** tab: the view of every
  schedule with its average cost per run, frequency, last access and an admin **pause** comes in 2.x. Until then, owners manage
  their own schedules at `#/schedules`, and admins approve, reject or revoke a scheduled agent and set the cost cap through the
  admin agents routes ([operations.md §6.22](docs/operations.md#622-observability-center-200-what-admins-see-and-do) and §6.15).
- **Concurrent first deploys** of the same app can create two OAuth integrations. Running the deploy again is safe. This is a
  known race that was already there, and it is waived for 2.0.0.
- **Background answers:** one chat at a time streams live in a tab; the others finish on the server and show the unread dot, which the app looks for every few seconds while a left answer runs. An
  unconfirmed Stop after 30 s may still let the answer appear when you reload.
- **Scheduled-run results are not live.** The **unread dot** refreshes when you open the app, change page or come back to the
  tab. The **schedule card** (last and next run) refreshes when you open the schedules page, and a schedule's **run history** when
  you expand it; none of them refreshes while the tab sits open on another page. A push channel comes in 2.0.1. Background chat
  answers are different: while a left answer runs, the app checks for its end every few seconds.
- **Web search through an MCP provider has no price** unless an administrator sets `WEB_SEARCH_PRICE_PER_1K_USD` or a price
  override ([docs/web-search.md](docs/web-search.md)); until then the dialog says it has no price. Brave, Tavily and SearXNG have
  built-in prices.
- **WebRTC from sandboxed frames:** inline script in a design-system card or a slide can still open a WebRTC connection; closing it
  needs those frames on their own origin and policy (planned for 2.x).
- A request limit is not a spending cap: rate limits are per user and per process, so several instances multiply the ceiling.
- **The slide review has measured limits.** Measured on 60 generated decks (10 prompts, 2 design systems, 3 runs):
  - Overflow reaches zero in 97% (control design system) to 100% (reference design system) of decks, but **contrast** reaches
    zero in only 13% (reference) and 50% (control), against a 95% target. 46 of the 60 decks end `incomplete`: a finding is left
    and reported, never hidden.
  - Tokens per deck rise by 66% (control) to 96% (reference).
  - The first visible element takes about **16 to 18 s** (median, 12 decks of the last run): that is the model's latency before its first slide token, not the review. The 3 s target is not met in 2.0.0; latency work moves to 2.0.x.
  - The **`.pptx` raster comparison was not run** in this measurement: the test host has no LibreOffice.
  - The checker misses some visible defects: a light logo on a light background (nearly invisible on 27 of the 30 reference
    covers; no rule fires and the vision pass does not fix it), an invisible dark-on-dark cover title (1 deck), text clipped
    under a panel (1 deck), a Portuguese footer inside English decks (2 decks) and a footnote touching the card grid (3 decks).
  - `/tweak` (the studio's AI edit) takes its language from the browser's `Accept-Language`, not from the in-app language
    setting, so a manual language choice can differ from the language of the review's chart labels there (default `pt`).

## Cost governance in production

- **Budgets and alerts are the workspace's native budgets** (account console, *Usage > Budgets*, and serverless budget
  policies). AI Prism 2.0.0 no longer enforces budgets of its own. Set a budget per user or group in the Unity AI Gateway
  before you open the app to many people.
- **The per-call ledger** (`usage_ledger` in Lakebase) records one row per model call with its cost (`NUMERIC(14,6)`), and
  feeds the cost meter, the per-chat cost and the admin Costs page. Fixed-cost calls such as web search and the OpenJev
  intent call have their own rows. The ledger is an estimate: the billed total comes from `system.billing.usage`, and the split
  by user is an allocation ([docs/fleet-governance.md §5](docs/fleet-governance.md#5-cost-attribution),
  [docs/cost-reconciliation.md](docs/cost-reconciliation.md)). Do not add the ledger to the billed total.
- **Tags** put the app's cost in your own reports (`AI_PRISM_RESOURCE_TAGS`, [docs/tags.md](docs/tags.md)).
- **Caps that exist:** a scheduled agent run stops at the next model call when it reaches `agents_max_run_cost_usd`
  (default 1.00, range 0.05 to 50) and keeps the answer so far with a notice; a run is also bound by `AGENT_RUN_TIMEOUT_MS`
  and `AGENTS_MAX_CONCURRENT_RUNS`; a chat turn by `TURN_MAX_MS` and `TURN_MAX_ACTIVE_PER_USER`; and the per-user turn and
  request rate limits (`RATE_LIMIT_TURNS_PER_MIN`, `RATE_LIMIT_API_PER_MIN`).
- **Deck review budgets.** The review's model calls are ledgered as kind `deck_review`, count toward budgets, and show in the
  Cost dialog as "Deck visual review". Each bound has a default and a ceiling and is set in the `env` of `app.yaml`:
  `DECK_REVIEW_LINT_FIXES` (2 per slide, max 4), `DECK_REVIEW_VISION_FIXES` (1 per slide, max 2), `DECK_REVIEW_FIX_CALLS` (24 per
  deck, max 100), `DECK_REVIEW_TAIL_MS` (90000 ms after the last slide, max 600000) and `DECK_REVIEW_MAX_TOKENS` (400000 tokens
  per deck, max 5000000). They are enforced before every call: a call reserves its tokens first (a conservative estimate of its
  input with a 25% margin, plus a capped output sent as `max_tokens`), concurrent slides can never admit more than is left, and
  once the cap is reached no call is admitted.
- **The honest bound.** The token cap is not absolute, because the provider counts the input itself: the overshoot is at most the
  sum of the input-estimate errors of the calls in flight at that moment (up to 4 slide workers at once). The real usage is always
  recorded, and a reply with missing or partial usage is charged its whole reservation.
- **What the review costs.** About US$ 0.29 per deck with the review against US$ 0.15 without it (60 decks), with `deck_review`
  about half of that, and +66% to +96% tokens per deck. The Cost dialog shows the `deck_review` line.
- **Turning it off.** An administrator sets `DECK_VISUAL_REVIEW` to `off` in the `env` of `app.yaml` (or to `check` for the
  geometry and contrast checks only, with no vision pass) and redeploys. With `off` nothing is launched and no review call is made
  ([operations.md §6.21](docs/operations.md#621-slide-render-host-deck_visual_review-and-the-headless-browser)).
