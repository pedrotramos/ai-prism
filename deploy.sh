#!/usr/bin/env bash
# AI Prism — full deploy to any Databricks workspace (AWS/Azure/GCP).
#
#   ./deploy.sh [options] <PROFILE> [CATALOG]
#
#   PROFILE   profile in ~/.databrickscfg (databricks auth login --host <url> --profile <name>).
#             No host is hard-coded here: the workspace is the profile's.
#   CATALOG   Unity Catalog catalog that holds AI Prism's `default` schema (Python UDF +
#             image volume). Default: ai_prism (created if you have CREATE CATALOG;
#             otherwise point it at an existing catalog you can use).
#
# Options (all optional; each one has an equivalent environment variable):
#
#   --tag key=value              resource tag, repeatable (up to 24). Same as TAGS="a=1,b=2".
#                                Applied to every resource the bundle creates and, through
#                                usage_context/query_tags, to what the app consumes. The
#                                built-in tag ai_prism_app=ai-prism is always added and
#                                cannot be overridden. Key/value: only letters, digits,
#                                space and + - = . : / @ (up to 255 characters), the same
#                                rules as server/resourceTags.js. See docs/tags.md.
#   --lakebase-suspend-minutes N minutes idle before Lakebase scales to zero (1..10080; bundle
#                                default otherwise). Same as LAKEBASE_SUSPEND_MINUTES=N.
#   --usage-policy-id ID         existing serverless usage policy (the account creates it; the
#                                bundle never does). Attributes the serverless usage of the App
#                                and the auto-config job. Same as SERVERLESS_USAGE_POLICY_ID=ID.
#   --classic-cluster-id ID      workspace WITHOUT serverless: id of a Dedicated / Single user
#                                classic cluster. The SQL Warehouse becomes classic Pro and the
#                                auto-config runs on that cluster. Same as CLASSIC_CLUSTER_ID=ID.
#   --account-profile P          profile of an ACCOUNT ADMIN (databricks auth login --host <accounts host>
#                                --account-id <id> --profile P). Turns on scheduled runs as the user while they
#                                are offline: after the auto-config (it needs the schema) it runs scripts/schedules-oauth.sh, which
#                                finds or creates the PUBLIC OAuth app integration (no client secret, nothing to
#                                rotate), gives the app's service principal the one-time UC grants to own its key
#                                ring in Unity Catalog secrets, and sets the client id in app.yaml. Idempotent.
#                                Same as AI_PRISM_ACCOUNT_PROFILE=P. If the grant cannot be made (no UC secrets)
#                                the deploy still succeeds and the schedules stay disabled, with the reason.
#                                Without it the deploy completes, schedules stay `not_configured`, and it prints
#                                the command an account admin runs later.
#   --schedules-oauth-only       run only that account step plus the publish (builds first; no auto-config, database or
#                                smoke). Needs --account-profile. Add --recreate-integration only for an incident
#                                (the integration was deleted): every user then authorizes again.
#   --key-store uc|secret_scope  where the app keeps its token keys (needs --account-profile). Normally you pass nothing: the
#                                deploy tries Unity Catalog secrets on the app schema and, only when the metastore is on
#                                privilege model 1.0 (CREATE SECRET does not exist), falls back to a workspace secret scope
#                                the app creates itself; any other grant failure leaves schedules disabled, with the reason.
#                                The flag skips that detection (operator override, shown on the admin card). An owned-schema
#                                rung (<catalog>.ai_prism_keys) exists behind SCHEDULES_OWNED_SCHEMA_RUNG=1, off for now.
#                                The script never moves uc to secret_scope by itself: that move is this flag, an incident tool.
#   --skip-smoke                 do not run `npm run smoke` against the deployed app at the end.
#                                Same as AI_PRISM_SKIP_SMOKE=1.
#
# Examples:
#   ./deploy.sh DEV
#   ./deploy.sh --tag cost_center=1234 --tag area=Finance DEV ai_prism
#   ./deploy.sh --lakebase-suspend-minutes 30 --usage-policy-id <id> DEV
#   ./deploy.sh --skip-smoke DEV
#
# Lakebase (soft delete): an earlier `databricks bundle destroy` leaves the Lakebase
# project deleted in a reversible way, and it still holds the name. Before anything
# else the deploy checks for that and prints both commands (restore or purge). It
# NEVER purges by itself; see docs/onboarding-deployment.md, troubleshooting.
#
# What it does: npm ci --include=dev + npm run bundle (client/dist + server-dist, always: the
# repository does not commit them) → bundle deploy (Lakebase,
# SQL Warehouse, cost and operations dashboards, job, app) → start the app → run the
# auto-config (SP role, your app tables to the owner role, UDF, volume, tags, admin) →
# `node scripts/migrate.mjs prepare` (opens the owner hand-off for the app SP) →
# publish the code (apps deploy) → npm run smoke against the app URL with your OAuth
# token → `node scripts/migrate.mjs up --role <app SP>` as you, the database owner
# (least-privilege grants; closes the hand-off). Once the hand-off is open, every exit
# path closes it, and the run only succeeds when it is closed. Without node the
# hand-off is never opened and the run fails at the end. Any failing step makes the
# script exit non-zero. Safe to re-run (idempotent).
#
# Requires: a recent Databricks CLI (with the `bundle` and `postgres` groups), python3,
# an authenticated profile, and Node 22 + npm (the build runs here, on your machine).
# `bundle deploy` alone does not republish the App code; this script does.
# From zero to a running app: docs/setup.md.
set -euo pipefail

APP=ai-prism
TARGET="${AI_PRISM_TARGET:-dev}"
JOB=ai_prism_auto_config

# --help prints the comment block above (every line from 2 up to the first non-comment line)
usage() { awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; }

# --- arguments: options with a value (separate or with =) mixed with the positionals ---
TAG_ARGS=()
POSITIONAL=()
SKIP_SMOKE="${AI_PRISM_SKIP_SMOKE:-0}"
ACCOUNT_PROFILE="${AI_PRISM_ACCOUNT_PROFILE:-}"
OAUTH_ONLY=0
RECREATE=0
KEY_STORE=
while [ $# -gt 0 ]; do
  case "$1" in
    --tag)                    TAG_ARGS+=("${2:?--tag needs a key=value}"); shift 2 ;;
    --tag=*)                  TAG_ARGS+=("${1#--tag=}"); shift ;;
    --lakebase-suspend-minutes) LAKEBASE_SUSPEND_MINUTES="${2:?--lakebase-suspend-minutes needs a number}"; shift 2 ;;
    --lakebase-suspend-minutes=*) LAKEBASE_SUSPEND_MINUTES="${1#*=}"; shift ;;
    --usage-policy-id)        SERVERLESS_USAGE_POLICY_ID="${2:?--usage-policy-id needs an id}"; shift 2 ;;
    --usage-policy-id=*)      SERVERLESS_USAGE_POLICY_ID="${1#*=}"; shift ;;
    --classic-cluster-id)     CLASSIC_CLUSTER_ID="${2:?--classic-cluster-id needs an id}"; shift 2 ;;
    --classic-cluster-id=*)   CLASSIC_CLUSTER_ID="${1#*=}"; shift ;;
    --account-profile)        ACCOUNT_PROFILE="${2:?--account-profile needs a profile name}"; shift 2 ;;
    --account-profile=*)      ACCOUNT_PROFILE="${1#*=}"; shift ;;
    --schedules-oauth-only)   OAUTH_ONLY=1; shift ;;
    --recreate-integration)   RECREATE=1; shift ;;
    --key-store)              KEY_STORE="${2:?--key-store needs uc or secret_scope}"; shift 2 ;;
    --key-store=*)            KEY_STORE="${1#*=}"; shift ;;
    --skip-smoke)             SKIP_SMOKE=1; shift ;;
    -h|--help)                usage; exit 0 ;;
    --)                       shift; while [ $# -gt 0 ]; do POSITIONAL+=("$1"); shift; done ;;
    -*)                       echo "unknown option: $1 (see ./deploy.sh --help)" >&2; exit 2 ;;
    *)                        POSITIONAL+=("$1"); shift ;;
  esac
done
set -- "${POSITIONAL[@]+"${POSITIONAL[@]}"}"

PROFILE="${1:?usage: ./deploy.sh [options] <PROFILE> [CATALOG]  (see ./deploy.sh --help)}"
CATALOG="${2:-ai_prism}"
cd "$(dirname "$0")"
# --- source guard: only tracked files are published ---
# databricks.yml sets the app source to `./`, so `bundle deploy` uploads the WORKING TREE: an untracked file that
# .gitignore does not cover (a local notes file, a log) would land in the workspace and in the app. In a git checkout
# the deploy stops, before any CLI call and before the build, and lists them. Modified tracked files (app.yaml edited
# locally) still deploy. AI_PRISM_ALLOW_UNTRACKED=1 is the explicit override. A copy without git metadata is skipped.
check_untracked_source() {
  command -v git >/dev/null 2>&1 || return 0
  local top untracked sub
  top="$(git rev-parse --show-toplevel 2>/dev/null)" || return 0
  [ "$(cd "$top" && pwd -P)" = "$(pwd -P)" ] || return 0
  # Names stay git-quoted (one per line; a newline shows as \n), so an odd name cannot forge extra lines.
  # Untracked files inside submodules (git does not list them from the parent) are added with their path prefix.
  untracked="$(git ls-files --others --exclude-standard 2>/dev/null)" || return 0
  sub="$(git submodule foreach --recursive --quiet 'git ls-files --others --exclude-standard | sed "s|^|$displaypath/|"' 2>/dev/null || true)"
  [ -z "$sub" ] || untracked="${untracked:+$untracked$'\n'}$sub"
  [ -n "$untracked" ] || return 0
  if [ "${AI_PRISM_ALLOW_UNTRACKED:-}" = 1 ]; then
    echo "AI_PRISM_ALLOW_UNTRACKED=1: these untracked files will be published with the app:" >&2
    printf '%s\n' "$untracked" | head -20 | sed 's/^/  /' >&2
    return 0
  fi
  {
    echo "Untracked files (not in .gitignore) would be published to the workspace and into the app:"
    printf '%s\n' "$untracked" | head -20 | sed 's/^/  /'
    [ "$(printf '%s\n' "$untracked" | grep -c .)" -le 20 ] || echo "  ... and more (git ls-files --others --exclude-standard)"
    echo "Nothing was deployed. Move them out of this folder, add them to .gitignore (or .git/info/exclude), or commit them;"
    echo "to publish them on purpose, run again with AI_PRISM_ALLOW_UNTRACKED=1."
  } >&2
  exit 1
}
check_untracked_source

if [ "$OAUTH_ONLY" = 1 ] && [ -z "$ACCOUNT_PROFILE" ]; then
  echo "--schedules-oauth-only needs --account-profile <account admin profile> (see ./deploy.sh --help)" >&2
  exit 2
fi
if [ "$RECREATE" = 1 ] && [ -z "$ACCOUNT_PROFILE" ]; then
  echo "--recreate-integration needs --account-profile <account admin profile>" >&2
  exit 2
fi
case "$KEY_STORE" in
  ''|uc|secret_scope) ;;
  *) echo "--key-store must be uc or secret_scope (got: $KEY_STORE)" >&2; exit 2 ;;
esac
if [ -n "$KEY_STORE" ] && [ -z "$ACCOUNT_PROFILE" ]; then
  echo "--key-store needs --account-profile <account admin profile>" >&2
  exit 2
fi

# --- cheap checks, before touching any resource ---
if [ -n "${LAKEBASE_SUSPEND_MINUTES:-}" ]; then
  [[ "$LAKEBASE_SUSPEND_MINUTES" =~ ^[0-9]+$ ]] && [ "$((10#$LAKEBASE_SUSPEND_MINUTES))" -ge 1 ] && [ "$((10#$LAKEBASE_SUSPEND_MINUTES))" -le 10080 ] \
    || { echo "--lakebase-suspend-minutes must be a number from 1 to 10080 (minutes)" >&2; exit 1; }
fi
[ "$SKIP_SMOKE" = 1 ] || [ "$SKIP_SMOKE" = true ] && SKIP_SMOKE=1 || SKIP_SMOKE=0
# Databricks CLI >= 1.20: from there the only bundle engine is the direct one (no Terraform), and
# this bundle's configuration is planned for it. Older CLIs fail later with obscure errors.
CLI_VERSION="$(databricks --version 2>/dev/null | grep -Eo '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -1 || true)"
if [ -z "$CLI_VERSION" ]; then
  echo "databricks CLI not found (or its version could not be read): install Databricks CLI >= 1.20." >&2
  exit 1
fi
CLI_MAJOR="${CLI_VERSION%%.*}"; CLI_REST="${CLI_VERSION#*.}"; CLI_MINOR="${CLI_REST%%.*}"
if [ "$CLI_MAJOR" -lt 1 ] || { [ "$CLI_MAJOR" -eq 1 ] && [ "$CLI_MINOR" -lt 20 ]; }; then
  echo "Databricks CLI $CLI_VERSION is too old: this release needs >= 1.20. Upgrade it (https://docs.databricks.com/dev-tools/cli/install) and run again; nothing was deployed." >&2
  exit 1
fi
# The build always runs here (client/dist and server-dist are not committed) and needs Node 22 + npm.
# Fail now, not after the deploy.
{
  if ! command -v npm >/dev/null 2>&1; then
    echo "npm not found: install Node 22 (https://nodejs.org) so the deploy can build the app." >&2
    echo "Step by step, from zero to a running app: docs/setup.md" >&2
    exit 1
  fi
  NODE_VERSION="$(node --version 2>/dev/null | head -1 || true)"
  NODE_MAJOR="$(printf '%s' "$NODE_VERSION" | sed -n 's/^v\{0,1\}\([0-9][0-9]*\)\..*/\1/p')"
  if [ -z "$NODE_MAJOR" ]; then
    echo "node not found (or its version could not be read): install Node 22 (https://nodejs.org) so the deploy can build the app." >&2
    echo "Step by step, from zero to a running app: docs/setup.md" >&2
    exit 1
  fi
  if [ "$NODE_MAJOR" -lt 22 ]; then
    echo "Node $NODE_VERSION is too old: the build needs Node 22 or newer. Install Node 22 (https://nodejs.org) and run again; nothing was deployed." >&2
    echo "Step by step, from zero to a running app: docs/setup.md" >&2
    exit 1
  fi
}

# --- Lakebase: project soft-deleted by an earlier destroy? ---
# get-project + list-projects without --show-deleted (get-project has no such flag).
# Does not block when it cannot tell: lets bundle deploy try.
check_lakebase_project() { # <project_id>
  python3 - "$1" "$PROFILE" <<'PY'
import json, subprocess, sys

project_id, profile = sys.argv[1], sys.argv[2]

def cli(*args):
    r = subprocess.run(['databricks', 'postgres', *args, '-p', profile, '-o', 'json'],
                        capture_output=True, text=True)
    return r.returncode, r.stdout

rc, out = cli('get-project', f'projects/{project_id}')
if rc != 0:
    sys.exit(0)  # no such project (fresh install) or API unavailable: do not block
try:
    proj = json.loads(out) if out.strip() else {}
except Exception:
    proj = {}

rc2, out2 = cli('list-projects')
if rc2 != 0:
    sys.exit(0)  # could not confirm: let bundle deploy try and fail with its own error
try:
    ativos = {p.get('project_id') for p in (json.loads(out2) or [])}
except Exception:
    sys.exit(0)

if project_id in ativos:
    sys.exit(0)  # normal active project: bundle deploy takes care of it

delete_time = proj.get('delete_time') or (proj.get('status') or {}).get('delete_time') or ''
when = f' (delete_time={delete_time})' if delete_time else ''
sys.exit(
    f"\nThe Lakebase project 'projects/{project_id}' is soft-deleted{when}, probably by an earlier "
    f"`databricks bundle destroy`, and it still holds that name, so this deploy would fail "
    f"trying to recreate it.\n\n"
    f"Pick one and run ./deploy.sh again:\n"
    f"  1) Restore the old project (recovers the Lakebase data; NOT destructive):\n"
    f"       databricks postgres undelete-project projects/{project_id} -p {profile}\n"
    f"  2) Delete the old project FOR GOOD and free the name (DESTRUCTIVE: its data is "
    f"lost forever; make sure this is what you want before running it):\n"
    f"       databricks postgres delete-project projects/{project_id} -p {profile} --purge\n\n"
    f"See docs/onboarding-deployment.md (troubleshooting) for more context.\n"
)
PY
}
if [ "$OAUTH_ONLY" = 0 ]; then
  echo "==> Lakebase: checking that project $APP is not soft-deleted by an earlier destroy"
  check_lakebase_project "$APP"
fi

# --- build: client/dist + server-dist are what the App runs ---
# They are not committed (the repository carries no build output), so every deploy builds
# them here, before anything is deployed. `.npmrc` has omit=dev, so the devDependencies the
# build needs (vite, esbuild, typescript) are asked for explicitly. A failed step stops the run.
# Every path that runs `bundle deploy` builds first, --schedules-oauth-only included: it deploys too.
echo "==> npm ci --include=dev"
npm ci --include=dev || {
  echo "npm ci failed: nothing was deployed. Registry unreachable (ETIMEDOUT) or a proxy in the way? See docs/setup.md, troubleshooting." >&2
  exit 1
}
echo "==> npm run bundle (client/dist + server-dist)"
npm run bundle || {
  echo "npm run bundle failed: nothing was deployed. Fix the build error above; see docs/setup.md, troubleshooting." >&2
  exit 1
}

echo "==> catalog: $CATALOG  ·  profile: $PROFILE  ·  target: $TARGET"
# The App runtime reads env ONLY from app.yaml (not from the bundle variables), so the
# catalog has to be written there too. A python block (not perl/sed) edits the whole
# app.yaml: the quotes and slash of the tags JSON do not survive a shell regex.
python3 - "$CATALOG" <<'PY'
import re, sys
catalog = sys.argv[1]
text = open('app.yaml', encoding='utf-8').read()
new, n = re.subn(r"(name: (?:TOOLS_CATALOG|IMAGE_VOLUME_CATALOG)\n\s*value: )'[^']*'",
                 lambda m: f"{m.group(1)}'{catalog}'", text)
if n == 0:
    sys.exit('app.yaml: TOOLS_CATALOG/IMAGE_VOLUME_CATALOG not found.')
open('app.yaml', 'w', encoding='utf-8').write(new)
PY

VARS=(--var "tools_catalog=$CATALOG" --var "image_volume_catalog=$CATALOG")

CLASSIC="${CLASSIC_CLUSTER_ID:-}"
if [ -n "$CLASSIC" ]; then
  echo "==> no serverless: classic Pro warehouse; auto-config on cluster $CLASSIC"
  VARS+=(--var warehouse_serverless=false)
fi

if [ -n "${LAKEBASE_SUSPEND_MINUTES:-}" ]; then
  echo "==> Lakebase scales to zero after $LAKEBASE_SUSPEND_MINUTES min idle"
  VARS+=(--var "lakebase_suspend_timeout=$((10#$LAKEBASE_SUSPEND_MINUTES * 60))s")
fi

if [ -n "${SERVERLESS_USAGE_POLICY_ID:-}" ]; then
  VARS+=(--var "serverless_usage_policy_id=$SERVERLESS_USAGE_POLICY_ID")
fi

# --- resource tags ---
# resource_tags / resource_tags_list are COMPLEX bundle variables (map / list): the CLI
# rejects `--var` with quotes in the value and rejects BUNDLE_VAR_* for a complex
# variable, so the only way is an overrides file in .databricks/bundle/<target>/.
# resource_tags_json (a plain string) does accept BUNDLE_VAR_resource_tags_json.
# Also writes AI_PRISM_RESOURCE_TAGS into app.yaml (read at runtime by server/resourceTags.js).
apply_resource_tags() { # <target>
  python3 - "$1" "$APP" "${TAG_ARGS[@]+"${TAG_ARGS[@]}"}" <<'PY'
import json, os, re, sys

target = sys.argv[1]
APP_NAME = sys.argv[2]
pairs = sys.argv[3:]
env_tags = os.environ.get('TAGS', '')
if env_tags:
    pairs = [p for p in env_tags.split(',') if p.strip()] + pairs

TAG_RE = re.compile(r'^[\w+\-=.:/@ ]{1,255}$')
# The bundle job gets resource_tags as `tags` (a map), and the Jobs API accepts at
# most 25: 24 from the operator + ai_prism_app = 25. Clear error HERE, before the deploy.
MAX_OPERATOR_TAGS = 24
tags = {}
seen_lower = {}
for p in pairs:
    if '=' not in p:
        sys.exit(f'invalid tag (use key=value): {p!r}')
    k, v = p.split('=', 1)
    k, v = k.strip(), v.strip()
    # compare lower-cased: PowerShell (deploy.ps1) treats keys case-insensitively
    lower = k.lower()
    if lower == 'ai_prism_app':
        print('WARNING: the ai_prism_app tag is built in and cannot be overridden; the value given was ignored.', file=sys.stderr)
        continue
    if lower == 'application':
        print("WARNING: the 'application' tag is reserved (it attributes cost to AI Prism); the value given was ignored.", file=sys.stderr)
        continue
    if not TAG_RE.match(k):
        sys.exit(f'invalid tag key {k!r}: use only letters, digits, space and + - = . : / @ (up to 255 characters)')
    if not (v == '' or TAG_RE.match(v)):
        sys.exit(f'invalid tag value for {k!r} ({v!r}): use only letters, digits, space and + - = . : / @ (up to 255 characters)')
    if lower in seen_lower:
        sys.exit(f'tag {k!r} differs from {seen_lower[lower]!r} only by letter case; '
                 'PowerShell treats both as the same key, so use one spelling')
    if len(tags) >= MAX_OPERATOR_TAGS:
        sys.exit(f'more than {MAX_OPERATOR_TAGS} operator tags (Jobs API limit: 25 in total, '
                 'including the built-in ai_prism_app tag); remove some and run again')
    tags[k] = v
    seen_lower[lower] = k

merged = {**tags, 'ai_prism_app': APP_NAME}
tags_list = [{'key': k, 'value': v} for k, v in merged.items()]

ov_dir = os.path.join('.databricks', 'bundle', target)
os.makedirs(ov_dir, exist_ok=True)
ov_path = os.path.join(ov_dir, 'variable-overrides.json')
overrides = {}
if os.path.exists(ov_path):
    try:
        overrides = json.load(open(ov_path, encoding='utf-8'))
    except Exception:
        overrides = {}
overrides['resource_tags'] = merged
overrides['resource_tags_list'] = tags_list
json.dump(overrides, open(ov_path, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)

# app.yaml: AI_PRISM_RESOURCE_TAGS. re.sub with a function (not a replacement string)
# so nothing in the JSON is escaped for the regex engine.
app_yaml = open('app.yaml', encoding='utf-8').read()
value_json = json.dumps(merged, ensure_ascii=False)
pattern = re.compile(r"(name: AI_PRISM_RESOURCE_TAGS\n\s*value: )'[^']*'")
new_yaml, n = pattern.subn(lambda m: f"{m.group(1)}'{value_json}'", app_yaml)
if n == 0:
    sys.exit('app.yaml: variable AI_PRISM_RESOURCE_TAGS not found (env: block missing).')
open('app.yaml', 'w', encoding='utf-8').write(new_yaml)

# for the caller (stdout): the JSON that goes into BUNDLE_VAR_resource_tags_json
print(value_json)
print(f'==> resource tags: {", ".join(f"{k}={v}" for k, v in merged.items())}', file=sys.stderr)
PY
}
RESOURCE_TAGS_JSON="$(apply_resource_tags "$TARGET")"
export BUNDLE_VAR_resource_tags_json="$RESOURCE_TAGS_JSON"

# `databricks bundle summary` as JSON. CLI 1.28 refuses it when the profile's workspace_id
# differs from the workspace it connects to; say how to fix that instead of the raw error.
bundle_summary() { # <extra bundle args...>
  local err out rc=0 right
  err=$(mktemp)
  out=$(databricks bundle summary -p "$PROFILE" -t "$TARGET" "$@" -o json 2>"$err") || rc=$?
  if [ "$rc" != 0 ]; then
    cat "$err" >&2
    if grep -q "workspace_id" "$err"; then
      right=$(sed -n 's/.*connected workspace (ID: \([0-9][0-9]*\)).*/\1/p' "$err" | head -n 1)
      echo "" >&2
      echo "The workspace_id saved for profile '$PROFILE' does not match the workspace it connects to." >&2
      echo "Fix: in ~/.databrickscfg, correct or remove the workspace_id line of the [$PROFILE] profile${right:+ (the connected workspace is $right)}, then rerun ./deploy.sh." >&2
    fi
    rm -f "$err"
    return "$rc"
  fi
  rm -f "$err"
  printf '%s' "$out"
}
# Waits (bounded) until the app has no deployment in progress: `apps start` triggers one,
# and `apps deploy` fails with "active deployment in progress" while it runs.
# Fails closed: if the state cannot be read, it stops instead of deploying blind.
wait_for_idle_deployment() {
  local limit="${AI_PRISM_DEPLOY_WAIT_SECS:-600}" step="${AI_PRISM_DEPLOY_POLL_SECS:-5}" waited=0 busy announced=0 raw
  # integers only (optional leading minus); anything else falls back to the default
  [[ "$limit" =~ ^-?[0-9]+$ ]] || limit=600
  [[ "$step" =~ ^-?[0-9]+$ ]] || step=5
  # base 10 (a leading zero is not octal); keep the sign out of the 10# prefix
  case "$limit" in -*) limit=$((-(10#${limit#-}))) ;; *) limit=$((10#$limit)) ;; esac
  case "$step" in -*) step=$((-(10#${step#-}))) ;; *) step=$((10#$step)) ;; esac
  [ "$limit" -ge 0 ] || limit=0 # a negative limit means no waiting
  [ "$step" -ge 1 ] || step=1 # a number below 1 never advances the wait: clamp to 1
  while :; do
    raw=$(databricks apps get "$APP" -p "$PROFILE" -o json 2>/dev/null) || raw=""
    busy=$(printf '%s' "$raw" | python3 -c "
import sys, json
try:
    d = json.load(sys.stdin)
    assert isinstance(d, dict)
except Exception:
    print('unknown'); sys.exit()
def st(k):
    return ((d.get(k) or {}).get('status') or {}).get('state')
print(1 if 'IN_PROGRESS' in (st('pending_deployment'), st('active_deployment')) else 0)" 2>/dev/null) || busy=unknown
    if [ "$busy" != 0 ] && [ "$busy" != 1 ]; then
      echo "Could not read the app's deployment status (databricks apps get $APP -p $PROFILE); not running apps deploy blind." >&2
      echo "Check your connection and the profile, then rerun ./deploy.sh." >&2
      return 1
    fi
    [ "$busy" = 1 ] || return 0
    if [ "$waited" -ge "$limit" ]; then
      echo "The app's deployment is still in progress after ${limit}s, so \`apps deploy\` would be rejected." >&2
      echo "Check it with \`databricks apps get $APP -p $PROFILE\`, wait for it to finish and rerun ./deploy.sh" >&2
      echo "(or raise AI_PRISM_DEPLOY_WAIT_SECS)." >&2
      return 1
    fi
    if [ "$announced" = 0 ]; then echo "==> waiting for the app's deployment in progress to finish (up to ${limit}s)"; announced=1; fi
    sleep "$step"; waited=$((waited + step))
  done
}

# A value of app.yaml (uncommented `- name: X` + `value: 'v'`), trimmed; empty when absent. The key ring's location is read the way
# server/keyStores.ts keyStoreLocation() reads it: SCHEDULES_KEY_CATALOG / SCHEDULES_KEY_SCHEMA win over TOOLS_CATALOG / TOOLS_SCHEMA. The
# schedules-oauth block is SKIPPED: its values are the OUTPUT of an earlier run of scripts/schedules-oauth.sh (the key ladder), and an output must never
# steer the next run's input (a leftover SCHEDULES_KEY_SCHEMA=ai_prism_keys would otherwise move rung 1 off the app schema).
app_yaml_value() { # <NAME>
  python3 - "$1" <<'PY'
import re, sys
text = re.sub(r'(?s)# BEGIN schedules-oauth.*?# END schedules-oauth', '', open('app.yaml', encoding='utf-8').read())
m = re.search(r"^[ \t]*- name: " + re.escape(sys.argv[1]) + r"\r?\n[ \t]*value: '([^']*)'", text, re.M)
print(m.group(1).strip() if m else '')
PY
}

# Scheduled runs as the user (design §15.7, §15.20.6): the one-time account step. It needs the app (it exists after `bundle deploy`) AND the schema
# the key ring lives in (the auto-config creates it), so a full deploy runs it right after the auto-config, still BEFORE the database hand-off and
# `apps deploy`, and a first deploy is ONE pass. There are no secrets and no bundle resources to add, so no second `bundle deploy`. Without an account
# profile it only prints the one line for the account admin and succeeds.
# The step edits the LOCAL app.yaml (the client id and the key-store values, plain), but `apps deploy` publishes the WORKSPACE source that `bundle deploy`
# synced BEFORE the edit (K1a QA r1, B1). So when the step changed app.yaml, ONE `bundle sync` (no resources, no second deploy) puts it there; a failing
# sync stops the deploy, because publishing without it would silently leave the schedules off.
schedules_oauth_setup() {
  local args=() key_catalog key_schema before after
  before="$(cat app.yaml)"
  if [ -n "$ACCOUNT_PROFILE" ]; then
    # only an account run uses the location (no account profile: the script just prints the one line), so the no-account path pays nothing for it
    key_catalog="$(app_yaml_value SCHEDULES_KEY_CATALOG)"; [ -n "$key_catalog" ] || key_catalog="$(app_yaml_value TOOLS_CATALOG)"; [ -n "$key_catalog" ] || key_catalog="$CATALOG"
    key_schema="$(app_yaml_value SCHEDULES_KEY_SCHEMA)"; [ -n "$key_schema" ] || key_schema="$(app_yaml_value TOOLS_SCHEMA)"; [ -n "$key_schema" ] || key_schema=default
    args+=(--account-profile "$ACCOUNT_PROFILE" --catalog "$key_catalog" --schema "$key_schema")
  fi
  [ "$RECREATE" != 1 ] || args+=(--recreate-integration)
  [ -z "$KEY_STORE" ] || args+=(--key-store "$KEY_STORE")
  scripts/schedules-oauth.sh "${args[@]+"${args[@]}"}" --app "$APP" "$PROFILE" || return 1
  after="$(cat app.yaml)"
  if [ "$before" != "$after" ]; then
    echo "==> bundle sync (the schedules settings changed app.yaml: the published source must carry them)"
    databricks bundle sync -p "$PROFILE" -t "$TARGET" "${VARS[@]}" || {
      echo "bundle sync failed: the app was NOT published, because it would run without the schedules settings. Fix the error above and rerun ./deploy.sh." >&2
      return 1
    }
  fi
}

echo "==> bundle deploy"
databricks bundle deploy -p "$PROFILE" -t "$TARGET" "${VARS[@]}"

if [ "$OAUTH_ONLY" = 1 ]; then
  echo "==> schedules: one-time account setup"
  schedules_oauth_setup || exit 1
  SRC=$(bundle_summary | python3 -c "import sys,json; print(json.load(sys.stdin)['workspace']['file_path'])") || exit 1
  wait_for_idle_deployment || exit 1
  echo "==> apps deploy ($SRC)"
  databricks apps deploy "$APP" --source-code-path "$SRC" -p "$PROFILE" >/dev/null
  scripts/schedules-oauth.sh --verify-only --app "$APP" "$PROFILE" || true
  echo
  echo "Done: schedules account setup applied."
  exit 0
fi

echo "==> start the app (ignored if it is already running)"
databricks apps start "$APP" -p "$PROFILE" >/dev/null 2>&1 || true

echo "==> auto-config (SP role + app tables to the owner role in Lakebase, UDF, volume, tags, admin)"
if [ -z "$CLASSIC" ]; then
  databricks bundle run "$JOB" -p "$PROFILE" -t "$TARGET" "${VARS[@]}"
else
  # same task as the job (parameters already resolved by the bundle), as a one-off
  # run on the classic cluster: the bundle job would use serverless compute
  JOB_ID=$(bundle_summary "${VARS[@]}" | python3 -c "import sys,json; print(json.load(sys.stdin)['resources']['jobs']['$JOB']['id'])")
  SUBMIT=$(mktemp)
  databricks jobs get "$JOB_ID" -p "$PROFILE" -o json | python3 -c "
import sys, json
t = json.load(sys.stdin)['settings']['tasks'][0]
print(json.dumps({'run_name': 'ai-prism auto-config (classic cluster)', 'tasks': [{
    'task_key': t['task_key'], 'notebook_task': t['notebook_task'], 'existing_cluster_id': sys.argv[1]}]}))
" "$CLASSIC" > "$SUBMIT"
  RUN_OUT=$(mktemp)
  # the command can exit 0 with the run FAILED: check result_state explicitly
  databricks jobs submit --json @"$SUBMIT" -p "$PROFILE" --timeout 40m -o json > "$RUN_OUT" || true
  rm -f "$SUBMIT"
  python3 - "$RUN_OUT" <<'PY' || { rm -f "$RUN_OUT"; exit 1; }
import json, sys
raw = open(sys.argv[1], encoding='utf-8').read()
try:
    run = json.loads(raw[raw.index('{'):])
except Exception:
    sys.exit('auto-config: the run did not finish (CLI output: ' + raw.strip()[:300] + ')')
states = [run.get('state', {})] + [t.get('state', {}) for t in run.get('tasks', [])]
if any(st.get('result_state') != 'SUCCESS' for st in states):
    msg = next((st.get('state_message') for st in states if st.get('result_state') != 'SUCCESS'), '')
    sys.exit(f"auto-config FAILED ({msg or 'no details'}); see the run: {run.get('run_page_url', '')}")
PY
  rm -f "$RUN_OUT"
  echo "    auto-config done"
fi

# the auto-config created the catalog and schema: now the account step can grant the app SP on them (K1a, design §15.20.6)
echo "==> schedules: one-time account setup"
schedules_oauth_setup || exit 1

# --- database: the owner hand-off (server/db/grants.js), opened and closed here ---
# The auto-config handed your app tables to the owner role. Right before the code
# is published, `migrate.mjs prepare` lets the app SP act as that role, so the new
# code's first request (the smoke) can move every table into the ai_prism schema
# (migration 0002). From then on EVERY exit path runs `migrate.mjs up --role <SP>`
# (EXIT trap): least-privilege grants, or the revoke alone when 0002 is still
# deferred. The deploy only reports success when the hand-off is closed. The
# database credential is minted with the CLI and only reaches node's environment;
# it is never printed. Without node the hand-off is not opened at all: the app
# keeps running on the public schema and the run fails at the end.
DB_EP="projects/$APP/branches/production/endpoints/primary"
DB_MANUAL="node scripts/migrate.mjs up --role <app SP client id>   (as the database owner; docs/operations.md §6.4)"
HANDOFF=0
PUBLISHED=0
NO_NODE=0
DB_CLOSE_MANUAL="node scripts/migrate.mjs close --role <app SP client id>   (as the database owner; docs/operations.md §6.4)"
json_field() { python3 -c "import sys,json
d=json.load(sys.stdin)
for k in sys.argv[1].split('.'): d=(d or {}).get(k) if isinstance(d, dict) else None
print(d or '')" "$1"; }
# runs `node scripts/migrate.mjs <args>` as you, with a fresh database credential.
# Exit 90 = node was NOT started (no credential): nothing can have changed.
run_migrate() {
  local token rc=0
  token=$(databricks postgres generate-database-credential "$DB_EP" -p "$PROFILE" -o json 2>/dev/null | json_field token) || token=""
  if [ -z "$token" ]; then
    echo "database: could not mint a database credential for $DB_EP (databricks postgres generate-database-credential)." >&2
    return 90
  fi
  PGHOST="$DB_HOST" PGPORT=5432 PGUSER="$DB_USER" PGPASSWORD="$token" PGDATABASE=databricks_postgres PGSSLMODE=require \
    node scripts/migrate.mjs "$@" || rc=$?
  return "$rc"
}
# returns 0 when the hand-off is closed (or was never opened), 1 otherwise.
# Before the new code is published: revoke only (`close`); `up` could move the
# schema under the old release that is still serving. After: `up --role`.
finish_handoff() {
  local db_rc=0
  [ "$HANDOFF" = 1 ] || return 0
  HANDOFF=0
  if [ "$PUBLISHED" != 1 ]; then
    echo "==> database: revoke the owner hand-off (the new code was not published)"
    run_migrate close --role "$DB_SP" || db_rc=$?
    if [ "$db_rc" = 0 ]; then
      echo "database: owner hand-off closed; the new code was NOT published." >&2
      return 0
    fi
    echo "database: could not confirm that the owner hand-off is closed (exit $db_rc): the app SP may still" >&2
    echo "be able to act as the table owner (still OPEN until revoked). Run, as the database owner: $DB_CLOSE_MANUAL" >&2
    return 1
  fi
  echo "==> database: migrate up + grants for the app SP (closes the owner hand-off)"
  run_migrate up --role "$DB_SP" || db_rc=$?
  case "$db_rc" in
    0) return 0 ;;
    3)
      echo "database: migration 0002 is still deferred (no request reached the new code), so the least-privilege" >&2
      echo "grants were NOT applied; the owner hand-off was closed and the app keeps running on the public schema." >&2
      echo "Run ./deploy.sh again (without --skip-smoke: the smoke makes the app apply it)." >&2 ;;
    4)
      echo "database: the owner hand-off is still OPEN (the app SP can act as the table owner)." >&2
      echo "Close it now, as the database owner that ran this deploy: $DB_MANUAL" >&2 ;;
    *)
      echo "database: migrate up + grants FAILED (exit $db_rc); the owner hand-off may still be open." >&2
      echo "Fix the cause and run, as the database owner: $DB_MANUAL" >&2
      echo "(or, to only revoke it: $DB_CLOSE_MANUAL)" >&2 ;;
  esac
  return 1
}
# every exit once prepare may have run (a failed or interrupted prepare included,
# a failed apps deploy, smoke, ...) closes the hand-off
on_exit() {
  local rc=$?
  trap - EXIT INT TERM
  finish_handoff || rc=1
  [ "$rc" = 0 ] && rc=1 # reached only on an early exit: never a success
  exit "$rc"
}
if command -v node >/dev/null 2>&1; then
  DB_SP=$(databricks apps get "$APP" -p "$PROFILE" -o json | json_field service_principal_client_id) || DB_SP=""
  DB_HOST=$(databricks postgres get-endpoint "$DB_EP" -p "$PROFILE" -o json | json_field status.hosts.host) || DB_HOST=""
  DB_USER=$(databricks current-user me -p "$PROFILE" -o json | json_field userName) || DB_USER=""
  if [ -z "$DB_SP" ] || [ -z "$DB_HOST" ] || [ -z "$DB_USER" ]; then
    echo "database: could not resolve the app SP, the Lakebase endpoint $DB_EP or your user name;" >&2
    echo "the new code was NOT published. Fix it and rerun ./deploy.sh." >&2
    exit 1
  fi
  echo "==> database: open the owner hand-off for the app SP (closed again after the smoke)"
  # armed BEFORE prepare: prepare commits the SP's membership in the database, and a
  # failure or an interrupt can come after that commit (QA round 2)
  HANDOFF=1
  trap on_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  PREP_RC=0
  run_migrate prepare --role "$DB_SP" || PREP_RC=$?
  if [ "$PREP_RC" = 90 ]; then
    HANDOFF=0 # node never started: nothing was opened
  fi
  if [ "$PREP_RC" != 0 ]; then
    echo "database: prepare FAILED; the new code was NOT published. Fix it and rerun ./deploy.sh." >&2
    exit 1
  fi
else
  NO_NODE=1
  echo "WARNING: node not found: the owner hand-off is NOT opened; the app will keep running on the public" >&2
  echo "schema and this run will fail at the end (install Node 22 and rerun ./deploy.sh)." >&2
fi

SUMMARY_JSON=$(bundle_summary) || exit 1
SRC=$(printf '%s' "$SUMMARY_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['workspace']['file_path'])")
wait_for_idle_deployment || exit 1
echo "==> apps deploy ($SRC)"
databricks apps deploy "$APP" --source-code-path "$SRC" -p "$PROFILE" >/dev/null
PUBLISHED=1

URL=$(databricks apps get "$APP" -p "$PROFILE" -o json | python3 -c "import sys,json; print(json.load(sys.stdin).get('url',''))")
if [ -n "$ACCOUNT_PROFILE" ]; then scripts/schedules-oauth.sh --verify-only --app "$APP" "$PROFILE" || true; fi

# --- post-deploy smoke: the real user path against the deployed app ---
# scripts/smoke.mjs signs in with your OAuth token (the Apps proxy forwards your
# identity), runs one chat turn, reads it back and deletes the test chat. The token
# only goes to the smoke's environment; it is never printed. A failure here does not
# roll anything back: the new version is live, so look at the table above before
# giving users access.
if [ "$SKIP_SMOKE" = 1 ]; then
  echo "==> smoke skipped (--skip-smoke)"
elif [ -z "$URL" ]; then
  echo "smoke: the app has no URL yet (databricks apps get $APP -p $PROFILE); pass --skip-smoke to skip it." >&2
  exit 1
else
  echo "==> npm run smoke ($URL)"
  SMOKE_TOKEN=$(databricks auth token -p "$PROFILE" -o json 2>/dev/null | python3 -c "import sys,json; print(json.load(sys.stdin).get('access_token',''))" 2>/dev/null) || SMOKE_TOKEN=""
  if [ -z "$SMOKE_TOKEN" ]; then
    echo "smoke: could not get an OAuth token for profile $PROFILE (databricks auth token -p $PROFILE)." >&2
    echo "The app is deployed; log in again (databricks auth login -p $PROFILE) and rerun, or pass --skip-smoke." >&2
    exit 1
  fi
  APP_URL="$URL" DATABRICKS_TOKEN="$SMOKE_TOKEN" npm run smoke || {
    echo "smoke FAILED against $URL: the new version is deployed, but a user path is broken (see the table above)." >&2
    echo "Fix it and rerun ./deploy.sh, or pass --skip-smoke to deploy without this check." >&2
    exit 1
  }
fi

if [ "$NO_NODE" = 1 ]; then
  echo "database: node not found, so the least-privilege step did not run: the app runs on the public schema" >&2
  echo "with the app SP's old privileges. Install Node 22 (\`npm ci\`) and rerun ./deploy.sh." >&2
  exit 1
fi
trap - EXIT INT TERM
finish_handoff || exit 1

echo
echo "Done: $URL"
echo "Next step: open the app as an admin (the deployer is the bootstrap admin) and, to let"
echo "users in, grant Can Use in Compute → Apps → $APP → Permissions."
