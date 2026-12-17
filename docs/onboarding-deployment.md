# Onboarding: your own "ChatGPT" on Databricks in about 20 minutes

**English** · [Português (Brasil)](pt-BR/onboarding-deployment.md) · [Español](es/onboarding-deployment.md)

> **Notice.** AI Prism is not an official Databricks product and has no SLA. It
> is an open-source accelerator that **you deploy in your own workspace** and
> customize as you like. Your data stays in your Databricks account and is not
> used to train third-party models.

This guide takes you from "empty workspace" to "app running for the team" with
**a single command**. All the infrastructure (Lakebase, SQL Warehouse, App,
dashboards, UDF) is provisioned by a **Databricks Asset Bundle**. You don't create
resources by hand.

---

## Flow overview

<!-- i18n: code-translated en=c3ac5f296afc -->
```mermaid
flowchart LR
    A["1· Prerequisites<br/>workspace + CLI"] --> B["2· npm run bundle<br/>build artifacts"]
    B --> C["3· deploy + apps deploy<br/>+ run auto-config"]
    C --> D["4· First access<br/>admin + models"]
    D --> E["5· Customize<br/>brand · templates · tools"]
    E --> F["6· Invite the team<br/>App permissions"]
```

Step 3 is three commands (detailed below). **`bundle deploy`** provisions the
infrastructure: **serverless Lakebase** (*Autoscaling* product: 0.5–16 CU,
auto-stop after 30 min), a **Serverless SQL Warehouse**, the **App** (with
Lakebase and the Warehouse attached as resources, which inject `PGHOST` and
`SQL_WAREHOUSE_ID` into the runtime), and the **cost and operations dashboards**. **`apps deploy`**
publishes the code. **`bundle run ai_prism_auto_config`** creates the Postgres
role for the service principal, provisions the Python UDF and the images Volume,
and seeds the person who deployed as the **bootstrap admin**.

---

## 1. Prerequisites (5 min)

- A **Databricks workspace** (AWS, Azure, or GCP) with Unity Catalog enabled.
- **AI Gateway / Foundation Model APIs** available in your region (endpoints
  `databricks-claude-*`, `databricks-gpt-*`, and so on).
- A **Databricks CLI ≥ 1.20** (required; `./deploy.sh` stops on an older one), authenticated to a profile
  for the workspace. Old CLIs (for example, 0.29x) fail to download the internal
  Terraform with `openpgp: key expired` during `bundle deploy`. CLI ≥ 1.20 stores
  the credential in the OS keyring. If an old cached token gets in the way, run
  `databricks auth login` again or export `DATABRICKS_AUTH_STORAGE=plaintext`.
  **Supported range:** the **minimum is 1.20** (`./deploy.sh` and `deploy.ps1` refuse anything
  older and nothing else pins a version). The bundle is verified (`bundle validate` and
  `bundle plan`) on CLI **v1.28.0** (recommended), and a complete fresh deploy also worked on
  **v1.30.0**; other 1.x versions should work. All of them use the **direct** engine. The Terraform engine exists only in CLI
  **1.19 and older** (removed in 1.20.0): on a newer CLI, leave
  `DATABRICKS_BUNDLE_ENGINE` unset or set it to `direct`; `terraform` is an error there.
  `bundle validate` alone does not prove a deploy will work (it does not resolve every
  reference), so run `databricks bundle plan -p <PROFILE>` before the first deploy.
  ```bash
  # Azure: use your workspace host (adb-<id>.<n>.azuredatabricks.net)
  databricks auth login --host https://<seu-workspace> -p <PROFILE>
  ```
- Permission to create a **Databricks App**, a **SQL Warehouse**, **Lakebase**,
  and **Jobs** (the bundle creates all of them). For the Python UDF and the images
  Volume, you must be able to create the `ai_prism` catalog (or already have it).
  **On a shared metastore, or in a workspace where you have no `CREATE CATALOG`, the
  default fails: pass an existing catalog you can use as the second argument,
  `./deploy.sh <PROFILE> <CATALOG>`** (with the manual commands,
  `--var tools_catalog=<cat> --var image_volume_catalog=<cat>`). You need `USE CATALOG` and
  `CREATE SCHEMA` on it.
- **Scheduled tasks (only if you turn `SCHEDULES_ENABLED` on; [docs/schedules.md](schedules.md))**: users with `CAN_USE` on the
  app; and, **once**, an **account admin** to create the public OAuth app integration:
  `./deploy.sh --account-profile <ACCOUNT_PROFILE> <PROFILE>`. The same step decides where the app keeps its token keys (the
  key-store ladder): **Unity Catalog secrets** by default, which needs the deployer to own the app's schema (or a schema
  owner to grant the app's service principal `USE CATALOG`, `USE SCHEMA` and `CREATE SECRET` once); on a metastore on
  privilege model 1.0, where `CREATE SECRET` does not exist, a **workspace secret scope** that the app creates itself (the
  deploy grants nothing; the scope's ACL must be exactly the app's service principal with `MANAGE`); any other grant failure
  leaves schedules disabled, with the reason. Read the line `key store: <backend> (<ref>), reason: <reason>` the step prints.
  There is no client secret and no key to rotate afterwards: the app rotates its own key ring. The first key is created by itself after the first request, with no restart; as a sanity check after the first deploy, look for `key rotation: created k1` in the app log. No job, notebook or serverless network
  access is needed.
- **Node.js 22.18+** and **npm** (`package.json` `engines`; the end-to-end tests need 22.19+), with
  `npm ci --include=dev` done: `deploy.sh` / `deploy.ps1` build the artifacts before the deploy
  and run the smoke after it (see step 3).

**Check:** `databricks current-user me -p <PROFILE>` returns your e-mail.

> **Note (cloud-agnostic):** `databricks.yml` does **not** pin a workspace host.
> The deploy target comes entirely from the profile in `-p <PROFILE>`. The same
> bundle deploys to AWS, Azure, or GCP without editing any file. If your CLI ≥ 1.20
> complains about a credential cached by an older version, export
> `DATABRICKS_AUTH_STORAGE=plaintext` or run `databricks auth login` again.

---

## 2. Build the artifacts (2 min)

The App runs pre-built artifacts (`client/dist` + `server-dist/index.cjs`), not
the source code. Feature pull requests do not commit those artifacts, so the copy
on disk can be older than the code. `deploy.sh` / `deploy.ps1` (Option A below) run
`npm run bundle` on their own before the deploy and stop if the build fails. With
the manual commands (Option B), **always** rebuild before you deploy:

```bash
npm ci --include=dev   # first time only (see the devDeps note below)
npm run bundle         # client/dist + server-dist/index.cjs
```

> **Note (devDeps):** in this project, a bare `npm install <pkg>` can prune the
> devDependencies the build needs. Use `npm ci --include=dev` or
> `npm install --include=dev`.

---

## 3. Deploy the full stack (5 min)

### Option A: one command (recommended)

`deploy.sh` (Linux/macOS) and `deploy.ps1` (Windows) do everything below in the
right order. They take the CLI profile as an argument (no host is pinned), and
they are idempotent:

```bash
./deploy.sh <PROFILE> [CATALOGO]                 # default for CATALOGO: ai_prism
./deploy.sh <PROFILE> <EXISTING-CATALOG>        # no CREATE CATALOG (shared metastore): an existing catalog
./deploy.sh --tag cost_center=1234 --tag area=Finanças <PROFILE>
./deploy.sh --lakebase-suspend-minutes 30 --usage-policy-id <id> <PROFILE>
./deploy.sh --skip-build --skip-smoke <PROFILE>   # artifacts as on disk, no smoke
```

```powershell
.\deploy.ps1 <PERFIL> [CATALOGO] -Tag 'cost_center=1234','area=Finanças' -LakebaseSuspendMinutes 30 -UsagePolicyId <id>
.\deploy.ps1 <PERFIL> -SkipBuild -SkipSmoke
```

Options: `--tag key=value` (repeatable, up to 24; see [docs/tags.md](tags.md)),
`--lakebase-suspend-minutes N` (minutes without use before Lakebase sleeps, 1 to
10080), `--usage-policy-id ID` (a serverless usage policy that an admin already
created in the account), and `--classic-cluster-id ID` (for a workspace without
serverless: the ID of a classic Dedicated or Single user cluster. The warehouse
becomes classic Pro, and the auto-config runs on that cluster), `--skip-build`
(does not run `npm run bundle`: deploys `client/dist` + `server-dist` as they are on
disk, for example from a release zip or on a machine without Node), and
`--skip-smoke` (does not run the smoke at the end). In PowerShell they are
`-SkipBuild` and `-SkipSmoke`. Each option has an equivalent environment variable
(`TAGS`, `LAKEBASE_SUSPEND_MINUTES`, `SERVERLESS_USAGE_POLICY_ID`,
`CLASSIC_CLUSTER_ID`, `AI_PRISM_SKIP_BUILD=1`, `AI_PRISM_SKIP_SMOKE=1`). See
`./deploy.sh --help`. The scripts print their messages in English.

The script runs these steps, in this order:

1. It checks whether the Lakebase project `ai-prism` was left **soft-deleted** by
   a previous `bundle destroy` (see *Troubleshooting common problems*). If it
   was, the script stops before changing anything and shows the commands to
   restore or purge it. It never purges on its own.
2. It runs `npm run bundle` (`client/dist` + `server-dist`). If the build fails, it
   stops before deploying anything.
3. It writes the catalog and tags to `app.yaml` (`AI_PRISM_RESOURCE_TAGS`) and to
   `.databricks/bundle/<alvo>/variable-overrides.json`.
4. It runs `bundle deploy` and starts the app.
5. It runs the auto-config job (SP role, your app tables to the owner role in
   Lakebase, UDF, volume, tags, and bootstrap admin). See [About Lakebase roles and grants](#about-lakebase-roles-and-grants).
6. It opens the owner hand-off for the app's SP (`node scripts/migrate.mjs prepare`)
   and publishes the code (`apps deploy`).
7. It runs `npm run smoke` against the app URL with your OAuth token
   (`databricks auth token -p <PROFILE>`; the token only goes to the smoke's
   environment and is never printed). The smoke opens the SPA, checks the identity,
   runs one chat turn, reads it back, generates a document, and deletes the test chat.
8. As you (the database owner), it runs `node scripts/migrate.mjs up --role <app SP>`:
   pending migrations, then the least-privilege grants of the app's service
   principal, which also closes the owner hand-off. The database credential is
   minted with the CLI and never printed. Once the hand-off is open this step runs
   on every exit path (a failed publish or smoke included), and the script only
   succeeds when the hand-off is closed. Without `node` on the PATH the hand-off is
   never opened: the app keeps running on `public` and the script fails at the end.

**Scheduling activation folder.** The same job gives the `users` group `CAN_RUN` on `bundle/schedules` in the bundle files (the page a user opens once to turn scheduling on) and then checks that the app service principal has **no** permission there: not its own, not through a group (groups of groups included), and nothing above exactly `CAN_RUN` for `users`. Anyone who can write that folder can run code as every user who activates scheduling. The step fails the job, and so the deploy, instead of warning, when:

- it cannot find the folder or read its access list (get-status or ACL read failure);
- the app service principal holds any permission there, or SCIM cannot resolve its groups or does not know it;
- the access list is empty or not in the documented shape.

Fix the cause the log names and deploy again. A bare `databricks bundle deploy` that skips the job leaves the folder deployer-only, which fails closed: users cannot open the activation page and stay not activated, and the app still has no write access.

The script exits non-zero if any step fails, the smoke included. A failed smoke
does **not** roll the deploy back: the new version is already live, so read the
smoke table before you give users access. Without `npm` on the PATH, the script
stops at the start and points to `--skip-build --skip-smoke`.

The notebook **`Install AI Prism.py`** (in the project root, generated by
`scripts/build-installer-notebook.py`) does the same from inside the workspace,
without a terminal. Its fields mirror the options above (catalog, serverless,
Lakebase minutes, usage policy, and tags). Start with `action = check`, which
creates nothing. The notebook UI is in English; the widgets are `catalog`, `action`
(`check` or `install`), `source`, `cli_zip`, `serverless` (`yes` or `no`),
`lakebase_minutes_until_sleep`, `usage_policy_id`, and `tags`. It runs the same `deploy.sh` on a cluster, which usually has no
Node: there the deploy uses the pre-built artifacts from the release zip and needs
`AI_PRISM_SKIP_BUILD=1` and `AI_PRISM_SKIP_SMOKE=1` (run the smoke afterwards from a
machine with Node, as in Option B).

> **Catalog default.** Without the second argument the deploy uses `ai_prism` and the
> auto-config job tries to create it. That needs `CREATE CATALOG` on the metastore. On a
> shared metastore (FEVM workspaces, most enterprise accounts) you usually do not have it:
> pass an existing catalog (`./deploy.sh <PROFILE> main`, for example), and the app creates
> its `default` schema and images Volume inside it.

**Optional secrets (`APP_AUDIT_HASH_KEY`, the A2A token key, keyed web search).** The
`bundle/optional/*.yml.example` files take their secret scope and key names as bundle
variables, and `./deploy.sh` has no option for them. It does not need one: it runs
`bundle deploy`, and the Databricks CLI reads **`BUNDLE_VAR_<variable>`** from the
environment, so export the variables before the script. For the audit hash key:

```bash
databricks secrets create-scope ai-prism-audit -p <PROFILE>
# generated in-process and read from stdin: never echoed, never in the process list
printf %s "$(openssl rand -base64 48)" | databricks secrets put-secret ai-prism-audit audit-hash-key -p <PROFILE>
cp bundle/optional/audit-hash-key-secret.yml.example bundle/optional/audit-hash-key-secret.yml
export BUNDLE_VAR_audit_hash_key_scope=ai-prism-audit BUNDLE_VAR_audit_hash_key_name=audit-hash-key
./deploy.sh <PROFILE> [CATALOG]
```

Do not use `--string-value` for the secret: the value would show up in the process list and
in your shell history. `databricks secrets put-secret <scope> <key>` reads the value from
stdin (or prompts for it when run in a terminal), so pipe it in as above, or type it with
`printf 'Value: ' >&2; stty -echo; IFS= read -r K; stty echo; printf '\n' >&2; [ -n "$K" ] && printf %s "$K" | databricks secrets put-secret ...; unset K` (works in Bash and zsh; an empty value stops the step).
Keep the same value across deploys. The variable names for each feature are in the header
of its `bundle/optional/*.yml.example` file. With Option B, use `--var name=value` on
`bundle deploy` instead of the environment variables.

**Optional: `APP_AUDIT_HASH_KEY`.** It is not required to deploy. When you wire it from a secret resource (see the commented example in `app.yaml`), the admin audit trail stores *keyed* hashes of identifiers, which a dictionary of e-mails cannot reverse. Without it the app uses the legacy unkeyed digest and only logs the boot warning `APP_AUDIT_HASH_KEY is not set`; nothing else changes. Keep the same key across deploys: a new key changes every new hash.

### Option B: manual commands

Three commands provision the infrastructure, publish the App code, and configure
the App:

```bash
# validate the bundle configuration (creates nothing)
databricks bundle validate -p <PROFILE> -t dev

# 0) build the artifacts the App runs (client/dist + server-dist)
npm run bundle

# 1) provision Lakebase + Warehouse + App + dashboards + job
databricks bundle deploy -p <PROFILE> -t dev

# 2) run the auto-config job: creates the SP's PG role and the owner hand-off,
#    provisions the Python UDF and the images Volume (ai_prism catalog), and seeds
#    the bootstrap admin. Run it BEFORE publishing the code.
databricks bundle run ai_prism_auto_config -p <PROFILE> -t dev

# 2b) as the database owner: open the owner hand-off for the app SP (closed by step 5;
#     PGHOST/PGUSER/PGPASSWORD: see "About Lakebase roles and grants")
node scripts/migrate.mjs prepare --role <app SP client id>

# 3) publish the App's CODE (bundle deploy alone does NOT republish the running process).
#    <SRC> is the path printed by the deploy / bundle summary,
#    typically /Workspace/Users/<você>/.bundle/ai-prism/dev/files
databricks apps deploy ai-prism --source-code-path <SRC> -p <PROFILE>

# 4) post-deploy smoke against the app URL (exits non-zero if something is broken)
DATABRICKS_TOKEN="$(databricks auth token -p <PROFILE> -o json | python3 -c "import sys,json; print(json.load(sys.stdin)['access_token'])")" \
  APP_URL=<URL-do-app> npm run smoke

# 5) as the database owner: pending migrations + the app SP's least-privilege grants
#    (PGHOST/PGUSER/PGPASSWORD: see "About Lakebase roles and grants")
node scripts/migrate.mjs up --role <app SP client id>
```

The bundle (`databricks.yml`) manages these resources:

| Resource | Configuration |
|---|---|
| **Lakebase** (`postgres_projects` + `postgres_endpoints`) | serverless, autoscaling **0.5–16 CU**, **auto-stop 30 min** |
| **SQL Warehouse** (`sql_warehouses`) | Serverless, 2X-Small, Photon, auto-stop 10 min |
| **App** (`apps`) | Lakebase and SQL Warehouse attached as **App resources** (the runtime injects `PGHOST` / `SQL_WAREHOUSE_ID`); static env in `app.yaml` |
| **Dashboards** (`dashboards`) | two Lakeview dashboards over system tables: AI costs per user (published by the auto-config job) and operations (calls, users, tokens, latency; stays a draft until someone publishes it). See [`dashboards/README.md`](../dashboards/README.md) |
| **Auto-config job** (`jobs`) | creates the **Postgres role of the app's SP** in Lakebase (`databricks_create_role`) and the **owner hand-off** (`ai_prism_owner`), the UDF `ai_prism_python_exec`, and the images Volume (all in the `ai_prism` catalog), and **seeds the bootstrap admin** (the person who deployed) in the `app_admins` table |

> **Resource tags and advanced options** (`--tag`, usage policy, Lakebase
> minutes) exist only in `deploy.sh`, `deploy.ps1`, and the notebook. With the
> manual commands, tags apply to the bundle's resources. The app uses them in AI
> Gateway and SQL only after `AI_PRISM_RESOURCE_TAGS` in `app.yaml` is updated.
> See [docs/tags.md](tags.md), "Caminho nativo do bundle".
>
> **Targets:** `dev` (default; it prefixes resource names with your user name,
> which is good for testing) and `prod` (clean names, for the official deploy).
> Replace `-t dev` with `-t prod` when you go live. Neither target pins a host.
> The workspace comes from `-p <PROFILE>`, so you don't need to edit
> `databricks.yml`.

> **About the Lakebase connection:** the App runtime injects `PGHOST`
> automatically from the `lakebase` resource. It is not hardcoded anywhere, which
> is why the same bundle works on any cloud. The app connects as **its own
> service principal** (the job creates that SP's Postgres role). User isolation
> is app-level (`WHERE user_email`). The SP's database privileges are described in
> [About Lakebase roles and grants](#about-lakebase-roles-and-grants).

When it finishes, `databricks bundle summary -p <PROFILE> -t dev` shows the App's
public URL (behind workspace OAuth).

### Check the deployed app (health)

`GET /api/health` lives on the **app URL**, not on the workspace host, so
`databricks api get /api/health` answers *Not Found* (it calls the workspace host). Call the
app URL with `curl` and an OAuth bearer token from the CLI. The token goes straight into the
request header and is never printed:

```bash
APP_URL=$(databricks apps get ai-prism -p <PROFILE> -o json | python3 -c "import sys,json; print(json.load(sys.stdin)['url'])")
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H @<(printf 'Authorization: Bearer %s' "$(databricks auth token -p <PROFILE> -o json | python3 -c "import sys,json; print(json.load(sys.stdin)['access_token'])")") \
  "$APP_URL/api/health"      # 200 = process and database answer
```

(`bash` or `zsh`; the `@<(...)` process substitution keeps the token off the command line.)
Drop `-o /dev/null -w ...` to read the body, `{"status":"ok","db":"ok",...}`; see
[docs/operations.md](operations.md), section 1, for the responses. A `302` or an HTML
login page means the token was not accepted: run `databricks auth login -p <PROFILE>` again.

### About the Python UDF (`execute_python`)

AI Prism ships its own UDF (`ai_prism_python_exec`) instead of using
`system.ai.python_exec`. Ours honors a `result` variable, captures `stdout`
**and** handles exceptions by returning `"ERROR: ..."` without failing the query.
The platform function fails the whole statement on any error. The definition
lives in `shared/pythonUdf.js` (the single source of truth). The deploy job uses
the version generated in `bundle/python_udf_ddl.py` (via
`node scripts/gen-python-udf-ddl.mjs`), and the app provisions it at runtime too.
The two are identical, byte for byte.

`TOOLS_CATALOG` and `TOOLS_SCHEMA` define **only where this UDF is created**.
They do not limit which UC Functions a user can attach as a tool. UC Function
discovery scans every catalog and schema the user can see (through
`system.information_schema.routines`, except `system`). It is always scoped by
the user's real Unity Catalog permissions.

### About the generated images Volume

Images generated or edited in the chat are real binary files, so they go to a
**dedicated UC Volume**. It is kept separate from the tools catalog so the files
don't mix with other assets. You can configure the path with
`IMAGE_VOLUME_CATALOG` / `IMAGE_VOLUME_SCHEMA` / `IMAGE_VOLUME_NAME` (default
`ai_prism.default.ai_prism_images`). The auto-config job creates the catalog,
schema, and volume, and grants `READ/WRITE VOLUME` to the **app's service
principal**. The app reads and writes images as the SP, not with the user's
OAuth token. This avoids depending on the `files` scope being re-consented in the
browser. User isolation stays **app-level** (`WHERE user_email` in
`chat_images`), like every artifact. The **default image model is Nano Banana 2**.

### About Lakebase roles and grants

The app's tables live in a dedicated Postgres schema, **`ai_prism`** (migration
0002), not in `public`. The `vector` extension stays in `public`. The app connects
with `search_path = ai_prism, public`, set once per connection. Three roles are
involved:

| Role | Who | What it can do |
|---|---|---|
| **Database owner** | the identity that deploys (it creates the Lakebase project) | runs `prepare`, `up` and `grants` from the deploy; member of the owner role |
| **`ai_prism_owner`** | a `NOLOGIN` role that the auto-config job creates | owns every app table and the `ai_prism` schema |
| **App service principal** | the role that `databricks_create_role('<client id>', 'SERVICE_PRINCIPAL')` creates for the app's SP | `USAGE` on `ai_prism`; `SELECT/INSERT/UPDATE/DELETE` on the app tables, **filtered by row-level security**; `USAGE/SELECT` on their sequences; `SELECT` on `schema_migrations`. It owns no table, has no `BYPASSRLS` and no explicit grant on `public` |

**Row-level security** (migration 0003). Every app table has `FORCE ROW LEVEL
SECURITY`, which binds the owner too: the app SP sees and writes only the rows of
the signed-in user it is acting for (see the security FAQ, question 2). A data fix
that must read every user's rows runs as the database owner and turns `FORCE` off
and on again inside its own transaction. The one that ships is
`node scripts/migrate.mjs backfill-usage`: a one-time copy of the cost history
recorded before the ledger existed. Run it once after upgrading an install older
than 1.4 (it is idempotent and prints how many rows it copied). It locks the chat
and ledger tables until the copy commits, so run it off-hours.

A deploy moves through three steps. `deploy.sh` and `deploy.ps1` run all three:

1. **Hand-off** (before the code is published). The auto-config job gives the app
   tables you own to `ai_prism_owner`. Then the deploy script
   (`migrate.mjs prepare`) lets the SP act as that role until step 3. Older deployments have mixed ownership (the SP created most
   tables, the deploy created `app_admins`), and neither identity can give its
   tables to the other. The neutral role is what makes the move possible.
2. **Migration** (the app's first request, as the SP). Migration 0002 gives the
   SP's tables to `ai_prism_owner` and moves every table into `ai_prism`. If the
   hand-off is missing, 0002 is **deferred**: the app keeps working on `public`,
   logs `migrations: 0002 schema_ai_prism deferred`, and tries again a minute later.
3. **Grants** (after the smoke, as you): `node scripts/migrate.mjs up --role <SP>`
   applies the SP's least-privilege grants and removes its membership in
   `ai_prism_owner`. It is idempotent: running it twice leaves the same state. If
   0002 is still deferred, it only removes the membership (exit 3) and the deploy fails.

To run steps 1 and 3 by hand, connect as the database owner with a database
credential:

```bash
EP=projects/ai-prism/branches/production/endpoints/primary
export PGHOST=$(databricks postgres get-endpoint $EP -p <PROFILE> -o json | python3 -c "import sys,json; print(json.load(sys.stdin)['status']['hosts']['host'])")
export PGPASSWORD=$(databricks postgres generate-database-credential $EP -p <PROFILE> -o json | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])")
export PGUSER=<your e-mail> PGDATABASE=databricks_postgres PGSSLMODE=require
node scripts/migrate.mjs prepare --role <app SP client id>   # step 1
node scripts/migrate.mjs up --role <app SP client id>        # step 3 (and pending migrations)
node scripts/migrate.mjs backfill-usage                       # once, installs older than 1.4
```

The SP's client id is `service_principal_client_id` in
`databricks apps get ai-prism -p <PROFILE> -o json`. Never paste the credential
into a file or a chat; it expires within an hour.

**TLS.** The connection is always encrypted. The server chain is verified only
with `PG_SSL_VERIFY=1` (Node's trust store) or `PG_SSL_CA` (a pinned CA, which
turns verification on). `PG_SSL_VERIFY=0` turns it off for diagnostics.
`PG_SSL_REJECT_UNAUTHORIZED` still works as the old name of `PG_SSL_VERIFY`.

---

## 4. First access and model setup (5 min)

1. Open the App URL and sign in with your workspace account.
2. As the deployer, the auto-config job has already seeded you as an **admin**
   (in the `app_admins` table). So you'll see the admin tabs in *Settings*.
3. **Models (LLM)**: enable the serving endpoints your team should use, and set
   their labels and order. Only enabled models appear to regular users.
4. **Costs and operations**: the audit lives in two **AI/BI dashboards** that the
   bundle provisions, not in an app tab. The auto-config job already publishes the
   cost dashboard; the operations one ("AI Prism — Operations") stays a draft: open
   it in the workspace and **publish** it for the other admins. Details are in
   [`dashboards/README.md`](../dashboards/README.md).
5. **Spending limits (optional)**: set budgets and alerts with the native
   Databricks features for the workspace (see
   [costs-and-positioning.md](costs-and-positioning.md)). Each user tracks their
   own usage on the cost meter in the header. For the monthly reset in your local
   time zone, set `USAGE_TIMEZONE` (for example, `America/Sao_Paulo`; the default
   is UTC).

---

## 5. Customization (optional)

- **Brand / design system**: in *Settings → Design system*, import your company's
  design system (colors, fonts, logo, icons), from a brand `.pptx` or from a
  bundle. Decks and spreadsheets then come out in your visual identity.
- **Tools**: connect **Genie Agents**, **UC Functions**, and **Vector Search** as
  chat tools. Add **external MCP connections** if you need them.
- **UI and features**: the code is yours. Change texts, theme, and behavior, then
  redeploy with `./deploy.sh <PROFILE>` (it builds, deploys, and runs the smoke; see
  section 3).

---

## 6. Invite the team (2 min)

- Give the App the **CAN_USE** permission for the users or groups who should
  access it (through the App permissions UI or the API).
- To add other **administrators**, use *Settings → Administrators* inside the
  app. Autocomplete suggests people who already have access.
- Each user then works with **their own identity**. Conversations, data
  permissions, and cost are attributed to that user.

---

## Troubleshooting common problems

| Symptom | Likely cause | Action |
|---|---|---|
| `bundle deploy` fails on Lakebase / endpoint | serverless Postgres resource unavailable in the region or account | confirm Lakebase serverless availability; adjust `databricks.yml` |
| Deploy stops with "The Lakebase project ... is soft-deleted" (or the API error mentions `delete ... purge`) | a previous `databricks bundle destroy` deleted the `ai-prism` project **reversibly**, and it still holds the name | `deploy.sh`, `deploy.ps1`, and the notebook show both commands. To **recover the data**: `databricks postgres undelete-project projects/ai-prism -p <PROFILE>`. To **delete it for good** (destructive, data lost): `databricks postgres delete-project projects/ai-prism -p <PROFILE> --purge`. No script purges on its own |
| Re-install over an earlier install: deploy fails because a SQL warehouse with the same name already exists (in `dev` mode the name is `[dev <user>] ai-prism`) | the earlier install left the warehouse behind, and the new bundle state does not own it | **keep it:** `databricks warehouses list -p <PROFILE>` to get its id, then `databricks bundle deployment bind ai_prism_wh <WAREHOUSE_ID> -p <PROFILE>` and deploy again. **Or delete it** (anything using it stops working): `databricks warehouses delete <WAREHOUSE_ID> -p <PROFILE>`, then deploy again. For a soft-deleted Lakebase project from the same re-install, use the row above (purge) |
| Deploy stops at "npm run bundle failed" (or "npm not found") | broken build, `npm ci` not done, or a machine without Node | run `npm ci --include=dev` and `npm run bundle` to see the error; to deploy the artifacts already on disk, use `--skip-build` (`-SkipBuild`) |
| Deploy ends with "smoke FAILED" | the new version is live, but a user path is broken (identity, models, chat, Lakebase, or artifact) | read the smoke table (the **FAIL** row names the step and the error) and the app logs; "could not get an OAuth token" asks for `databricks auth login -p <PROFILE>`. `--skip-smoke` deploys without this check |
| Deploy stops at `bundle summary` with "workspace_id … does not match the connected workspace" (Databricks CLI 1.28) | the profile in `~/.databrickscfg` has a stale `workspace_id` (for example the profile was copied from another workspace) | the script prints the fix (and the connected workspace's ID when the error names it): edit `~/.databrickscfg`, correct or remove the `workspace_id` line of that profile, then rerun `./deploy.sh`. `databricks auth login` does **not** rewrite a stale `workspace_id` |
| Deploy stops with "The app's deployment is still in progress after …s" | `apps start` triggers a deployment and `apps deploy` is rejected while it runs; the script waits up to 600 s (`AI_PRISM_DEPLOY_WAIT_SECS`, polling every `AI_PRISM_DEPLOY_POLL_SECS`, default 5) | check `databricks apps get ai-prism -p <PROFILE>`, wait for the deployment to finish and rerun `./deploy.sh` |
| Cost without the tag you passed | the tag did not reach the app runtime, or it was rejected | check the auto-config log (`AVISO`) and [docs/tags.md](tags.md). Check `AI_PRISM_RESOURCE_TAGS` in `app.yaml`, then run `apps deploy` again |
| `migrations: 0002 schema_ai_prism deferred … ownership not normalized` in the app log | the owner hand-off did not run before the new code was published (manual deploy, or an older `deploy.sh`) | run the auto-config job (or `node scripts/migrate.mjs prepare --role <SP>` as the database owner); the app retries within a minute; then `node scripts/migrate.mjs grants --role <SP>`. See [About Lakebase roles and grants](#about-lakebase-roles-and-grants) |
| Chat fails with **"External authorization failed"** / 0 tables in Lakebase | the SP's login to Lakebase was rejected (SQLSTATE 28000): the SP's role was not created, or `PGHOST` points to the wrong Lakebase (never hardcode the host in `app.yaml`!) | run `databricks bundle run ai_prism_auto_config` (creates the SP's role). Confirm that the `lakebase` resource is attached to the App |
| `execute_python` tool is missing | UDF not provisioned | run `databricks bundle run ai_prism_auto_config` (or the app creates it on first use) |
| Models don't appear | no endpoint enabled in the catalog | Admin → *Models (LLM)* → enable |
| Admin tabs are missing | bootstrap admin not seeded | run `databricks bundle run ai_prism_auto_config` (seeds the deployer in `app_admins`) |
| Code change has no effect | `bundle deploy` does not republish the App code, or the artifacts on disk are stale | run `./deploy.sh <PROFILE>` (builds and publishes); with the manual commands, `npm run bundle`, then `databricks apps deploy ai-prism --source-code-path <SRC>` |

---

*Flow designed for the company that deploys and operates AI Prism in its own
workspace. The host is **never** edited in `databricks.yml`. It comes from
`-p <PROFILE>`, so the same bundle runs on AWS, Azure, or GCP. Adjust only the
targets and resource names if you want to.*
