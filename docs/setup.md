# Setup: from a clean clone to a running app

**English** · [Português (Brasil)](pt-BR/setup.md) · [Español](es/setup.md)

This is the one setup path for AI Prism. It takes you from a machine with nothing
but a terminal to an app that answers in your own Databricks workspace. The
repository carries no build output: the deploy script builds the app on your machine
and ships it, so you always deploy exactly the code you cloned.

Reference pages for what happens after the first deploy: [onboarding and deployment
details](onboarding-deployment.md), [operations](operations.md), [resource
tags](tags.md).

## 1. What you need

- **A Databricks workspace** (AWS, Azure or GCP) with Unity Catalog, AI Gateway /
  Foundation Model APIs and **Lakebase Autoscaling** available in its region.
- **Node.js 22.18 or newer** and **npm** on the machine that deploys. The build runs
  there; the workspace never builds anything.
- **Databricks CLI 1.20 or newer** (the bundle is verified on 1.28 and 1.30).
  `databricks --version` shows yours.
- **Python 3** (the deploy script uses it for small edits).
- **Network access to the npm registry** (`registry.npmjs.org`) from that machine.
- **Permissions** in the workspace: create a Databricks App, a SQL Warehouse, a
  Lakebase project and a Job (the bundle creates all four), and use a Unity Catalog
  catalog (see step 4).
- **`git`** to clone the repository.

## 2. Clone and authenticate

```bash
git clone https://github.com/pedrotramos/ai-prism.git
cd ai-prism
databricks auth login --host https://<your-workspace-host> --profile <PROFILE>
databricks current-user me -p <PROFILE>
```

The last command must print your e-mail. No host is written anywhere in the
repository: the workspace is always the one of the profile you pass with `-p` (or
as the first argument of `./deploy.sh`).

## 3. Lakebase: Autoscaling is the default

You do not create the database by hand. `./deploy.sh` runs `databricks bundle deploy`,
which creates a **Lakebase Autoscaling** project named `ai-prism` (a `production`
branch and a `primary` read-write endpoint, 0.5 to 16 CU, scale to zero after 10
minutes idle by default). Two things to check before the first deploy:

```bash
databricks postgres list-projects -p <PROFILE>
```

- The command must succeed (an empty list is fine). An error means Lakebase
  Autoscaling is not available to your profile or region; ask your workspace admin.
- If an earlier `bundle destroy` left an `ai-prism` project soft-deleted, the deploy
  stops before changing anything and prints the two commands to restore or purge it.
  It never purges by itself.

**Provisioned instances** (`database_instances`) are not created by this bundle, and
the app reads its connection from the Autoscaling endpoint the `lakebase` app resource
injects. Treat Autoscaling as the supported path.

To change the idle time, pass `--lakebase-suspend-minutes N` to the deploy script.

## 4. Catalog and schema

The app keeps a Python UDF and a Volume for generated images in Unity Catalog. By
default it uses a catalog named `ai_prism` and a schema named `default`.

- **You can create catalogs** (`CREATE CATALOG` on the metastore): do nothing, the
  default works.
- **You cannot** (a shared metastore, most enterprise accounts): pick a catalog that
  already exists and where you have `USE CATALOG` and `CREATE SCHEMA`, and pass it as
  the second argument in step 6. The app creates its schema and Volume inside it.

```bash
databricks catalogs list -p <PROFILE>
```

## 5. Audit hash key (recommended)

Without a key, the admin audit trail stores unsalted hashes of e-mails, and the app logs
`APP_AUDIT_HASH_KEY is not set` at boot. With a key the hashes are keyed and cannot be
reversed with a dictionary of e-mails. Set it once, before the first deploy:

```bash
databricks secrets create-scope ai-prism-audit -p <PROFILE>
printf %s "$(openssl rand -base64 48)" | databricks secrets put-secret ai-prism-audit audit-hash-key -p <PROFILE>
cp bundle/optional/audit-hash-key-secret.yml.example bundle/optional/audit-hash-key-secret.yml
export BUNDLE_VAR_audit_hash_key_scope=ai-prism-audit BUNDLE_VAR_audit_hash_key_name=audit-hash-key
```

Then uncomment the `APP_AUDIT_HASH_KEY` entry (`valueFrom: 'audit-hash-key'`) in
`app.yaml`, and deploy in the next step from this same shell (the exported variables
must be present). Doing it now means the very first audit event, the one that makes you
admin, is already keyed. Keep the same key on every later deploy: a new key changes
every new hash, and hashes written earlier are never re-keyed. Never pass the value with `--string-value`; it would show in your shell
history.

## 6. Deploy

```bash
./deploy.sh <PROFILE> [CATALOG]
```

On Windows: `.\deploy.ps1 <PROFILE> [CATALOG]`. The script checks Node 22 and npm
first and stops before touching anything if they are missing or too old. Then, in
order, it:

1. checks the Lakebase project is not soft-deleted;
2. runs `npm ci --include=dev` and `npm run bundle` (client and server build; the
   devDependencies are asked for explicitly because `.npmrc` omits them);
3. runs `databricks bundle deploy` (Lakebase, SQL Warehouse, the app, the cost and
   operations dashboards, the auto-config job) and starts the app;
4. runs the auto-config job, which creates the app service principal's Postgres role,
   the UDF and the Volume, and makes **you** the first admin;
5. publishes the code and runs the smoke test against the app URL;
6. applies the least-privilege database grants.

It is safe to run again. The first run takes 10 to 20 minutes (dependencies, build, Lakebase, app start, smoke). Options (tags, usage
policy, classic cluster, `--skip-smoke`) are in `./deploy.sh --help` and in
[onboarding and deployment details](onboarding-deployment.md).

With horizontal scaling (more than one app instance), leave `EVENTS_POLL_MS` at its default: it is what lets a tab on one instance learn that a
scheduled run finished on another ([operations §6.23](operations.md#623-realtime-events-210-events_push-events_poll_ms)).

If you prefer the manual commands, see Option B in that page; the build step there is
the same two commands.

## 7. Grants for the app's service principal

The deploy already gives the service principal what it needs in Lakebase (role,
least-privilege grants, row-level security) and in Unity Catalog (the catalog, schema
and Volume it uses). Keep it that way: **the service principal should hold no more than
that minimum.** Scheduled agents currently run with it, so any extra table you grant
it is readable through a schedule.

Users reach the app, not the data, through the app permission: give your team
**CAN_USE** on the app (workspace, Compute, Apps, `ai-prism`, Permissions). Their data
access still follows their own Unity Catalog permissions.

## 8. First login and the first admin

Open the app URL (`databricks apps get ai-prism -p <PROFILE>` prints it) and sign in
with the same account that ran the deploy. The auto-config job already added that
account to the admin list (`app_admins`), so *Settings* shows the admin tabs. To make
someone else an admin, use *Settings, Administrators*. If the admin tabs are missing,
run `databricks bundle run ai_prism_auto_config -p <PROFILE>` again.

Then, as admin: enable the models your team should see (*Settings, Models*) and
publish the "AI Prism, Operations" dashboard in the workspace if you want it.

## 9. Verify

- [ ] `./deploy.sh` ended with `Done: <app URL>` and exit code 0 (the smoke table says `All 8 checks passed`).
- [ ] The app URL opens after the workspace sign-in and shows the chat.
- [ ] `/api/health` answers `200` with `"db":"ok"` (see [operations](operations.md), section 1).
- [ ] *Settings* shows the admin tabs for the account that deployed.
- [ ] A model is enabled and a one-line question gets an answer.
- [ ] `databricks apps get ai-prism -p <PROFILE>` shows `app_status` `RUNNING` and `compute_status` `ACTIVE`.

## 10. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Node ... is too old` or `npm not found` | the build needs Node 22 or newer on this machine | install Node 22 (nodejs.org) and run again; nothing was deployed |
| `npm ci failed`, `ETIMEDOUT`, `ENOTFOUND` | the machine cannot reach the npm registry, or a proxy rewrites it | check `npm config get registry` is `https://registry.npmjs.org/`; behind a proxy, set `npm config set proxy` / `https-proxy`; do not edit `package-lock.json` |
| `External authorization failed` in the chat or in the app log | the app's service principal cannot log in to Lakebase (its role was not created), or the user OAuth scopes were not deployed | run `databricks bundle run ai_prism_auto_config -p <PROFILE>`; deploy with the bundle (the scopes live in `databricks.yml` under `user_api_scopes`, not in `app.yaml`) |
| `Unable to determine workspace context` | the workspace or the profile points to a workspace that no longer exists, or the profile has no valid host | `databricks auth login --host <url> --profile <PROFILE>` again; confirm the workspace still exists |
| `workspace_id ... does not match the connected workspace` | stale `workspace_id` in `~/.databrickscfg` | correct or remove that line of the profile and rerun |
| The Lakebase project is soft-deleted | an earlier `bundle destroy` | the script prints the restore and purge commands; it never purges by itself |
| `CREATE CATALOG` denied | no permission on this metastore | pass an existing catalog as the second argument (step 4) |
| The app opens but a code change has no effect | the old build is still deployed | run `./deploy.sh <PROFILE>` again; it rebuilds every time |
| The page loads but the API returns 404 | the build folders were not shipped | confirm `databricks.yml` still has `sync.include` for `client/dist/**` and `server-dist/**`, then redeploy |

More symptoms, with the exact commands, are in the troubleshooting table of
[onboarding and deployment details](onboarding-deployment.md).
