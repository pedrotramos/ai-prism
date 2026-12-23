#!/usr/bin/env bash
# AI Prism: the one-time account setup for scheduled turns that run as the user while they are offline (design §15.7, zero-ops §15.15).
#
#   scripts/schedules-oauth.sh [--account-profile <ACCOUNT_PROFILE>] [--catalog <catalog>] [--schema <schema>] [--key-store uc|secret_scope] [--recreate-integration] [--app <name>] <PROFILE>
#   scripts/schedules-oauth.sh --verify-only <PROFILE>
#
# Run from the repository root (./deploy.sh does). PROFILE is the WORKSPACE profile (the deployer, who owns the app schema); the account
# profile must belong to an ACCOUNT ADMIN.
#
# There is NOTHING TO ROTATE and no secret is created, piped or stored here: the integration is a PUBLIC client (no client secret), and the
# token key ring lives in Unity Catalog secrets, created and rotated by the app itself. What it does, idempotently:
#   1. reads the app URL and its service principal (apps get);
#   2. finds the PUBLIC (confidential:false) custom OAuth app integration "AI Prism - <app> - agendamentos" (pure ASCII: the consent page mangles a non-ASCII name) by name or creates it
#      as an AI AGENT connection (is_agent:true, see below), and reconciles its redirect URL (<app url>/api/schedules/grant/callback), scopes and token policy when they drift;
#   3. picks where the app keeps its token key ring, by the KEY LADDER (design §15.20.3; the deploy decides, the app never switches on its own):
#        rung 1  uc, on the app schema: grants the app's service principal USE CATALOG, and USE SCHEMA + CREATE SECRET on <catalog>.<schema>.
#                No other principal gets READ SECRET.
#        rung 2  uc, on an app-SP-owned schema <catalog>.ai_prism_keys (the owner may create secrets, so no CREATE SECRET is needed). Only when
#                rung 1 fails with "not applicable ... privilege version" (a metastore on privilege model 1.0), and only with
#                SCHEDULES_OWNED_SCHEMA_RUNG=1 (off by default until the live probe P1 passes).
#        rung 3  secret_scope: a workspace secret scope the app creates itself (the deploy grants nothing). When rung 2 fails or is off.
#      ANY OTHER grant failure (a permission problem the deployer can fix) leaves the schedules DISABLED (design D-7): the secret scope is for old
#      metastores, not a way to hide a permission error, and the script never moves uc -> secret_scope by itself on any other error.
#      --key-store uc|secret_scope skips detection (operator override; the only way to move uc -> secret_scope, an incident tool);
#   4. writes the client id and the key-store values (all plain, none is a secret) into the schedules-oauth block of app.yaml, exactly what
#      server/keyStores.ts keyStoreConfig() accepts (./deploy.sh then publishes the app);
#   5. pings POST /api/admin/oauth-connection/verify (a warning only; --verify-only does just this, after the publish).
#
# AI AGENT connection type (2.1.0). The scheduled turns run as the user without the user present, so the integration is created as "AI agent": its actions are tagged as
# agent-driven in the audit log and Unity Catalog policies that restrict agents apply on top of the user's own permissions (a restrictive policy shows up as permission denied in a
# schedule run). The create field is `is_agent: true` on POST /api/2.0/accounts/<account_id>/oauth2/custom-app-integrations. It is NOT in the public API reference or the CLI's typed
# flags (captured from the account console's own request), so the create goes through `databricks api post` (the typed CLI command would drop an unknown field) and the answer is checked
# with a GET: `is_agent` true = ok, false = the API ignored the field (the run fails, nothing is deleted), absent = a warning (cannot be verified). If the API rejects the field, the run
# fails and prints the values to create the connection by hand in Settings > App connections as "AI agent"; re-run and the script finds it by name. The type CANNOT be changed later and an
# update never sends is_agent. An existing STANDARD integration is therefore never deleted or recreated: the run warns with the migration steps and keeps using it, unless
# SCHEDULES_OAUTH_RECREATE_AS_AGENT=1: then a NEW agent integration "AI Prism - <app> - agendamentos - agent" is created next to it and the client id switches to it (every user authorizes again).
# The account id comes from `databricks auth describe -p <ACCOUNT_PROFILE>` (override: SCHEDULES_OAUTH_ACCOUNT_ID).
#
# A re-run changes nothing. --recreate-integration is for INCIDENTS only (the integration was deleted or its client id lost): it deletes
# the integration and creates it again, so every user authorizes again (their stored grants stop working). It prints that BEFORE it deletes.
# Without --account-profile it prints the one line below and exits 0: the deploy completes and schedules stay `not_configured`.
#
# Scopes: the list below equals OFFLINE_SCOPES ∪ BASE_SCOPES of shared/schedulesOauth.ts (shared/schedulesOauth.test.ts keeps it so).
# Never `all-apis`. Checked by T0 (§15.9, §15.15.8): the scope strings, the token policy field names, the CLI JSON shapes used here, that a
# public integration returns a refresh token (Q-j), the UC privilege names in `grants update`, the wording of the privilege-model-1.0 error
# ("not applicable" + "privilege version"), and (P1) `schemas get|create|update --owner` and that an owner may create UC secrets on 1.0.
set -euo pipefail

SCOPES=(
  model-serving
  sql
  genie
  vector-search
  ai-gateway
  iam.current-user:read
  openid
  email
  offline_access
)

APP=ai-prism
ACCOUNT_PROFILE=""
RECREATE=0
KEY_STORE=
CATALOG=ai_prism
# the app's own schema: the key ring lives in `<catalog>.<schema>`, the same location server/tokenKeyStore.ts keyStoreLocation() reads (TOOLS_SCHEMA = `default`).
# A parity test keeps this equal to app.yaml and keyStoreLocation(); ./deploy.sh passes the app.yaml values explicitly.
SCHEMA=default
VERIFY_ONLY=0
POSITIONAL=()
while [ $# -gt 0 ]; do
  case "$1" in
    --account-profile)        ACCOUNT_PROFILE="${2:?--account-profile needs a profile name}"; shift 2 ;;
    --account-profile=*)      ACCOUNT_PROFILE="${1#*=}"; shift ;;
    --app)                    APP="${2:?--app needs a name}"; shift 2 ;;
    --recreate-integration)   RECREATE=1; shift ;;
    --key-store)              KEY_STORE="${2:?--key-store needs uc or secret_scope}"; shift 2 ;;
    --key-store=*)            KEY_STORE="${1#*=}"; shift ;;
    --catalog)                CATALOG="${2:?--catalog needs a name}"; shift 2 ;;
    --schema)                 SCHEMA="${2:?--schema needs a name}"; shift 2 ;;
    --verify-only)            VERIFY_ONLY=1; shift ;;
    -h|--help)                awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; exit 0 ;;
    -*)                       echo "unknown option: $1" >&2; exit 2 ;;
    *)                        POSITIONAL+=("$1"); shift ;;
  esac
done
PROFILE="${POSITIONAL[0]:?usage: scripts/schedules-oauth.sh [--account-profile <ACCOUNT_PROFILE>] [--key-store uc|secret_scope] [--recreate-integration] <PROFILE>}"
case "$KEY_STORE" in ''|uc|secret_scope) ;; *) echo "--key-store must be uc or secret_scope (got: $KEY_STORE)" >&2; exit 2 ;; esac
[ -f app.yaml ] || { echo "run scripts/schedules-oauth.sh from the repository root (app.yaml not found)" >&2; exit 2; }

export PYTHONIOENCODING=utf-8
SCOPES_CSV="$(IFS=,; echo "${SCOPES[*]}")"
exec python3 -I - "$PROFILE" "$ACCOUNT_PROFILE" "$APP" "$RECREATE" "$VERIFY_ONLY" "$SCOPES_CSV" "$CATALOG" "$SCHEMA" "$KEY_STORE" <<'PY'
import json, os, re, subprocess, sys, urllib.request

profile, account, app, recreate, verify_only, scopes_csv, catalog, schema, key_store_override = sys.argv[1:10]
recreate, verify_only = recreate == '1', verify_only == '1'
scopes = scopes_csv.split(',')
PT_LINE = 'Para ligar os agendamentos, um account admin roda: ./deploy.sh --account-profile <perfil-da-conta> --schedules-oauth-only <PROFILE>'
# the FULL policy (design §15.19.2, T0 Q-l): public client, single-use refresh tokens, a 90-day sliding refresh TTL kept alive by the app, an absolute
# lifetime of 365 days (single-use requires one, max 525600, unset is rejected). Every update sends all four fields, or the API fails. The two
# numbers equal REFRESH_TTL_MINUTES and SESSION_LIFETIME_MINUTES of shared/schedulesOauth.ts (a lint keeps them equal).
POLICY = {'access_token_ttl_in_minutes': 60, 'refresh_token_ttl_in_minutes': 129600, 'enable_single_use_refresh_tokens': True,
          'absolute_session_lifetime_in_minutes': 525600}
ENV_RE = re.compile(r'(?s)(# BEGIN schedules-oauth\n)(.*?)(\n\s*# END schedules-oauth)')
# the plain values this script owns in that block; every run rewrites ALL of them, so a stale one never survives a different answer
MANAGED_ENV = ['OAUTH_CONNECTION_CLIENT_ID', 'SCHEDULES_KEY_STORE', 'SCHEDULES_KEY_SCHEMA', 'SCHEDULES_KEY_SCOPE', 'SCHEDULES_KEY_STORE_REASON']
ENTRY_RE = re.compile(r"^([ \t]*)(?:# )?- name: (\w+)(\r?\n)\1(?:# )?  value: '[^']*'", re.M)
# rung 2: the schema the app SP owns (design 15.20.3); rung 2 stays off until the live probe P1 passes
OWNED_SCHEMA = 'ai_prism_keys'
RUNG2_ON = os.environ.get('SCHEDULES_OWNED_SCHEMA_RUNG') == '1'
# what server/keyStores.ts accepts as a scope name (SCOPE_RE and DOTS_RE): never write a value the app would refuse
SCOPE_RE = re.compile(r'^[A-Za-z0-9_.@-]{1,128}$')


def die(msg, code=1):
    print(msg, file=sys.stderr)
    sys.exit(code)


def cli(args):
    """Runs the databricks CLI. Returns (rc, stdout, stderr)."""
    r = subprocess.run(['databricks', *args], capture_output=True)
    return r.returncode, r.stdout.decode('utf-8', 'replace'), r.stderr.decode('utf-8', 'replace')


def cli_json(args, what, quiet=False):
    """quiet=True: on failure only the step name and the exit code are printed (the CLI output is never forwarded)."""
    rc, out, err = cli(args)
    if rc != 0:
        die(f'{what} failed (exit code {rc})' if quiet else f'{what} failed: {err.strip()[:300]}')
    try:
        return json.loads(out) if out.strip() else {}
    except ValueError:
        die(f'{what}: the CLI did not answer JSON.')


def app_info():
    d = cli_json(['apps', 'get', app, '-p', profile, '-o', 'json'], f'databricks apps get {app}')
    url = (d.get('url') or '').rstrip('/')
    if not url:
        die(f'the app {app} has no URL yet (databricks apps get {app} -p {profile}).')
    return url, d.get('service_principal_client_id') or ''


def verify(url):
    if os.environ.get('SCHEDULES_OAUTH_SKIP_VERIFY') == '1':
        return
    target = os.environ.get('SCHEDULES_OAUTH_VERIFY_URL') or url + '/api/admin/oauth-connection/verify'
    try:
        rc, out, _ = cli(['auth', 'token', '-p', profile, '-o', 'json'])
        token = json.loads(out).get('access_token', '') if rc == 0 else ''
        if not token:
            raise RuntimeError('no OAuth token for the profile')
        req = urllib.request.Request(target, data=b'{}', method='POST', headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token})
        with urllib.request.urlopen(req, timeout=30) as resp:
            body = json.loads(resp.read().decode('utf-8', 'replace') or '{}')
        print('==> verify: ' + ('ok' if body.get('ok') else f"not ready ({str(body.get('code', 'unknown'))[:40]})"))
    except Exception as e:  # a warning only: the app may still be starting
        print(f'WARNING: verify did not complete ({type(e).__name__}); run the check again from Settings -> Administrators.', file=sys.stderr)


def env_enabled():
    try:
        m = ENV_RE.search(open('app.yaml', encoding='utf-8').read())
    except OSError:
        return False
    return bool(m and re.search(r'^\s*- name: OAUTH_CONNECTION_CLIENT_ID', m.group(2), re.M))


if verify_only:
    verify(app_info()[0])
    sys.exit(0)

if not account:
    if not env_enabled():
        print(PT_LINE)
    sys.exit(0)

url, sp = app_info()
redirect = url + '/api/schedules/grant/callback'
name = f'AI Prism - {app} - agendamentos'
# the name before sched-k5 (a middle dot): the Databricks consent page shows it garbled and refuses the authorization ("Unexpected consent data received"). Written as escapes: this file stays ASCII.
legacy_name = f'AI Prism \u00b7 {app} \u00b7 agendamentos'
desired = {'name': name, 'confidential': False, 'redirect_urls': [redirect], 'scopes': scopes, 'token_access_policy': POLICY}
# the agent-typed twin of an existing STANDARD integration (the type cannot be changed, so a migration creates a new one); pure ASCII too
agent_name = f'{name} - agent'
recreate_as_agent = os.environ.get('SCHEDULES_OAUTH_RECREATE_AS_AGENT') == '1'


def list_integrations():
    d = cli_json(['account', 'custom-app-integration', 'list', '-p', account, '-o', 'json'], 'databricks account custom-app-integration list')
    if isinstance(d, dict):
        d = d.get('apps') or d.get('integrations') or []
    return d if isinstance(d, list) else []


def account_id():
    v = os.environ.get('SCHEDULES_OAUTH_ACCOUNT_ID', '').strip()
    if v:
        return v
    rc, out, _ = cli(['auth', 'describe', '-p', account, '-o', 'json'])
    try:
        d = json.loads(out) if rc == 0 else {}
    except ValueError:
        d = {}
    det = d.get('details') or {}
    v = det.get('account_id') or ((det.get('configuration') or {}).get('account_id') or {}).get('value') or d.get('account_id') or ''
    if not v:
        die(f'could not read the account id of the profile {account} (databricks auth describe); set SCHEDULES_OAUTH_ACCOUNT_ID=<account id> and rerun.')
    return str(v)


def api_path(*extra):
    return '/'.join(['/api/2.0/accounts', account_id(), 'oauth2/custom-app-integrations', *extra])


def manual_steps(body):
    return ('Create the connection by hand: Databricks account console > Settings > App connections > Add connection, connection type "AI agent", '
            f'name "{body["name"]}", public client (no client secret), redirect URL {redirect}, scopes {", ".join(scopes)}, '
            'access token 60 min, refresh token 129600 min (90 days) with single-use refresh tokens and an absolute session lifetime of 525600 min (365 days). '
            f'Then rerun (the script finds it by name): {recover}')


def get_integration(integration_id):
    """GET through the REST API (the typed CLI answer drops fields it does not know, such as is_agent). None when it cannot be read."""
    rc, out, _ = cli(['api', 'get', api_path(integration_id), '-p', account])
    try:
        d = json.loads(out) if rc == 0 else None
    except ValueError:
        d = None
    return d.get('integration') if isinstance(d, dict) and isinstance(d.get('integration'), dict) else d


def agent_flag(d):
    """True / False when the answer reports is_agent, None when it does not (an old answer, or a field this API version does not return)."""
    return d.get('is_agent') if isinstance(d, dict) and isinstance(d.get('is_agent'), bool) else None


def create(int_name=None):
    """Returns the new client id. A failing call is a SystemExit (nothing was created); an answer without a client id is a ValueError (it WAS created).
    The body carries is_agent:true (AI agent connection), through `databricks api post`: the typed CLI command would silently drop that field."""
    body = {**desired, 'is_agent': True}
    if int_name:
        body['name'] = int_name
    rc, out, err = cli(['api', 'post', api_path(), '--json', json.dumps(body), '-p', account, '-o', 'json'])
    if rc != 0:
        if 'is_agent' in err or 'is_agent' in out:
            die('the API rejected the is_agent field (the AI agent connection type is not in the public API reference). '
                'Nothing was created. ' + manual_steps(body))
        die(f'databricks account custom-app-integration create (REST) failed (exit code {rc})')
    try:
        d = json.loads(out) if out.strip() else {}
    except ValueError:
        d = {}
    if not d.get('client_id'):
        raise ValueError('no client id')
    got = get_integration(d.get('integration_id')) if d.get('integration_id') else None
    flag = agent_flag(got)
    if flag is False:
        die(f'the integration "{body["name"]}" was created but the API reports is_agent=false: it ignored the field, so it is a STANDARD application. '
            'It was NOT deleted. Delete it in the account console and create it by hand as "AI agent". ' + manual_steps(body))
    if flag is None:
        print('WARNING: the integration was created with is_agent:true but the API answer does not report the type, so it could not be verified. '
              'Check in Settings > App connections that the connection type is "AI agent".', file=sys.stderr)
    return d['client_id']


listed = list_integrations()
existing = [x for x in listed if x.get('name') == name]
agent_twin = [x for x in listed if x.get('name') == agent_name]
if len(agent_twin) > 1:
    die(f'{len(agent_twin)} integrations are named "{agent_name}": delete the extra ones in the account console and rerun.')
legacy = [x for x in listed if x.get('name') == legacy_name]
if len(existing) > 1:
    die(f'{len(existing)} integrations are named "{name}": delete the extra ones in the account console and rerun.')
if len(legacy) > 1:
    die(f'{len(legacy)} integrations are named "{legacy_name}": delete the extra ones in the account console and rerun.')
legacy_in_use = False
if not existing and legacy:
    # NEVER a second integration silently: the legacy one is the integration of this app. It is reconciled in place and kept (a delete would end every stored authorization
    # and make every user authorize again); only --recreate-integration replaces it with the ASCII-named one.
    existing = legacy
    legacy_in_use = True
recover = f'scripts/schedules-oauth.sh --account-profile {account} --app {app} {profile}'
if agent_twin and not recreate:
    # an earlier SCHEDULES_OAUTH_RECREATE_AS_AGENT=1 run created the agent integration: it is the one in use (idempotent), the standard one is left alone
    existing = agent_twin
    print(f'NOTE: using the AI agent integration "{agent_name}"; the older standard integration of this app (if any) is not used and was not touched.', file=sys.stderr)

if existing and not recreate and existing[0].get('confidential') is True:
    die(f'the integration "{name}" is a CONFIDENTIAL client and an update cannot change that. Rerun with --recreate-integration: '
        'it deletes and creates the integration again, and every user must authorize again.')

deleted = False
if existing and recreate:
    # said BEFORE the delete: after it every stored grant stops working and every user authorizes again
    print('==> --recreate-integration: deleting the integration and creating it again; every user must authorize again (their stored grants stop working)')
    rc, _, err = cli(['account', 'custom-app-integration', 'delete', existing[0]['integration_id'], '-p', account])
    if rc != 0:
        die(f'deleting the integration failed: {err.strip()[:300]}')
    deleted = True
    existing = []
if not existing:
    try:
        client_id = create()
    except SystemExit:
        if deleted:
            print(f'The old integration is already deleted and the new one was NOT created. Recover with: {recover}', file=sys.stderr)
        raise
    except ValueError:
        # the create call succeeded: the integration exists, so the rerun finds it by name and reads its client id
        die(f'the integration was created but the CLI answer had no client id; rerun to look it up by name: {recover}')
    print(f'==> integration created (public client, AI agent): {name}')
else:
    cur = existing[0]
    is_agent = agent_flag(get_integration(cur['integration_id'])) if cur.get('integration_id') else None
    if is_agent is False and not recreate:
        mig = ('The connection type cannot be changed, so the script keeps using this integration and deletes nothing. To migrate: create a NEW integration as "AI agent" '
               '(Settings > App connections, or rerun with SCHEDULES_OAUTH_RECREATE_AS_AGENT=1 and the script creates it as "' + agent_name + '"), put its client id in app.yaml as '
               'OAUTH_CONNECTION_CLIENT_ID (the script does it for you), and every user authorizes the schedules again (their stored grants belong to the old client).')
        if recreate_as_agent:
            print(f'==> SCHEDULES_OAUTH_RECREATE_AS_AGENT=1: "{cur.get("name")}" is a standard application; creating "{agent_name}" as AI agent next to it (nothing is deleted); every user must authorize again')
            try:
                client_id = create(agent_name)
            except ValueError:
                die(f'the integration was created but the CLI answer had no client id; rerun to look it up by name: {recover}')
            print(f'==> integration created (public client, AI agent): {agent_name}')
            existing = []  # the new one: no drift to reconcile, the old one stays
        else:
            print(f'WARNING: the integration "{cur.get("name")}" is a STANDARD application, not an AI agent connection. ' + mig, file=sys.stderr)
    elif is_agent is None:
        print('NOTE: the API does not report the connection type of the existing integration; if it was not created as "AI agent", the type cannot be changed (see SCHEDULES_OAUTH_RECREATE_AS_AGENT).', file=sys.stderr)
if existing:
    cur = existing[0]
    client_id = cur.get('client_id') or ''
    drift = (cur.get('redirect_urls') or []) != desired['redirect_urls'] or sorted(cur.get('scopes') or []) != sorted(scopes) \
        or any((cur.get('token_access_policy') or {}).get(k) != v for k, v in POLICY.items())
    if drift:
        body = {'redirect_urls': desired['redirect_urls'], 'scopes': scopes, 'token_access_policy': POLICY}
        cli_json(['account', 'custom-app-integration', 'update', cur['integration_id'], '--json', json.dumps(body), '-p', account], 'databricks account custom-app-integration update')
        print('==> integration reconciled (redirect URL, scopes or token policy had drifted)')
    else:
        print('==> integration up to date')
    if not client_id:
        die('the integration has no client id in the CLI answer; rerun with --recreate-integration.')
    if legacy_in_use:
        print('WARNING: the integration still has its legacy name (with a middle dot). The Databricks consent page mangles that name and the authorization fails ("Unexpected consent data received"), '
              'so no NEW user can authorize until it is replaced. It was left untouched because replacing it ends every stored authorization. Rerun with --recreate-integration when you are ready '
              f'(every user then authorizes again): {recover} --recreate-integration', file=sys.stderr)
    elif legacy:
        print('NOTE: an integration with the legacy name (a middle dot) also exists in the account. It is not used and was not touched; delete it in the account console when no one needs it.', file=sys.stderr)


def ensure_grant(kind, full_name, wanted):
    """Idempotent: reads the grants first and updates only what is missing. Returns 'ok', 'not_applicable' (ONLY the privilege-model-1.0 error:
    "not applicable" AND "privilege version" in the CLI's message) or 'failed' (anything else: nothing here forwards the CLI's text)."""
    rc, out, _ = cli(['grants', 'get', kind, full_name, '-p', profile, '-o', 'json'])
    if rc != 0:
        return 'failed'
    try:
        rows = json.loads(out).get('privilege_assignments') or []
    except ValueError:
        return 'failed'
    have = {p for r in rows if r.get('principal') == sp for p in (r.get('privileges') or [])}
    missing = [p for p in wanted if p not in have]
    if not missing:
        return 'ok'
    rc, _, err = cli(['grants', 'update', kind, full_name, '--json', json.dumps({'changes': [{'principal': sp, 'add': missing}]}), '-p', profile])
    if rc == 0:
        return 'ok'
    low = err.lower()
    return 'not_applicable' if ('not applicable' in low and 'privilege version' in low) else 'failed'


def grant_app_schema():
    """Rung 1: the schema first (a refusal leaves nothing granted), then the catalog."""
    if not sp:
        return 'failed'
    r = ensure_grant('schema', f'{catalog}.{schema}', ['USE_SCHEMA', 'CREATE_SECRET'])
    if r != 'ok':
        return r
    return 'ok' if ensure_grant('catalog', catalog, ['USE_CATALOG']) == 'ok' else 'failed'


def ensure_owned_schema():
    """Rung 2: <catalog>.ai_prism_keys owned by the app SP (an owner may create secrets without CREATE SECRET), plus USE CATALOG. Idempotent."""
    if not sp:
        return False
    full = f'{catalog}.{OWNED_SCHEMA}'
    owner = None
    rc, out, _ = cli(['schemas', 'get', full, '-p', profile, '-o', 'json'])
    if rc == 0:
        try:
            owner = json.loads(out).get('owner')
        except ValueError:
            return False
    else:
        rc, _, _ = cli(['schemas', 'create', OWNED_SCHEMA, catalog, '-p', profile, '-o', 'json'])
        if rc != 0:
            return False
    if owner != sp:
        rc, _, _ = cli(['schemas', 'update', full, '--owner', sp, '-p', profile])
        if rc != 0:
            return False
    return ensure_grant('catalog', catalog, ['USE_CATALOG']) == 'ok'


def block_values():
    """The ENABLED entries of the schedules-oauth block of app.yaml as it is now (what an earlier run left)."""
    try:
        m = ENV_RE.search(open('app.yaml', encoding='utf-8').read())
    except OSError:
        return {}
    if not m:
        return {}
    return {e.group(1): e.group(2) for e in re.finditer(r"(?m)^[ \t]*- name: (\w+)\r?\n[ \t]*value: '([^']*)'", m.group(2))}


def set_env(values):
    """Writes the schedules-oauth block: every entry named in `values` is enabled with that plain value, every OTHER managed entry is commented out
    (so a value of an earlier, different answer never survives). Idempotent; rewrites the file only on a change."""
    text = open('app.yaml', encoding='utf-8').read()
    m = ENV_RE.search(text)
    if not m:
        die('app.yaml has no "# BEGIN schedules-oauth" block.')

    def one(x):
        i, n, nl = x.group(1), x.group(2), x.group(3)
        if n not in MANAGED_ENV:
            return x.group(0)
        if n in values:
            return f"{i}- name: {n}{nl}{i}  value: '{values[n]}'"
        return f"{i}# - name: {n}{nl}{i}#   value: ''"

    block = ENTRY_RE.sub(one, m.group(2))
    if block != m.group(2):
        open('app.yaml', 'w', encoding='utf-8').write(text[:m.start(2)] + block + text[m.end(2):])
        print('==> app.yaml: the schedules settings are ' + ('set' if values else 'removed (schedules disabled)'))


def scope_values(reason):
    """Rung 3 / operator secret_scope: the scope the APP creates for itself. None when the name could not be a valid scope (the app would refuse it)."""
    scope = f'aiprism-{app}-schedule-keys'
    if not SCOPE_RE.match(scope) or set(scope) == {'.'}:
        return None
    return {'SCHEDULES_KEY_STORE': 'secret_scope', 'SCHEDULES_KEY_SCOPE': scope, 'SCHEDULES_KEY_STORE_REASON': reason}


def ensure_scope_acl(scope):
    """secret_scope on a scope that ALREADY exists (an app deleted and recreated gets a NEW service principal and nobody holds an ACL on the old scope):
    the deployer (a workspace admin) gives the app SP MANAGE through put-acl. Idempotent (skipped when the SP already has MANAGE), never removes another ACL,
    never touches a secret (the key ring is kept: users' stored grants are encrypted with it). No scope yet -> nothing (the app creates it and owns it).
    Returns True when nothing is left to do, False when the scope exists and the ACL could not be ensured. Nothing the CLI says is printed."""
    rc, out, _ = cli(['secrets', 'list-scopes', '-p', profile, '-o', 'json'])
    if rc != 0:
        return False
    try:
        d = json.loads(out) if out.strip() else []
    except ValueError:
        return False
    rows = d.get('scopes', []) if isinstance(d, dict) else d
    if not any(isinstance(r, dict) and r.get('name') == scope for r in rows or []):
        return True
    if not sp:
        return False
    rc, out, _ = cli(['secrets', 'list-acls', scope, '-p', profile, '-o', 'json'])
    if rc != 0:
        return False
    try:
        d = json.loads(out) if out.strip() else []
    except ValueError:
        return False
    acls = d.get('items', []) if isinstance(d, dict) else d
    if any(isinstance(a, dict) and a.get('principal') == sp and a.get('permission') == 'MANAGE' for a in acls or []):
        return True
    rc, _, _ = cli(['secrets', 'put-acl', scope, sp, 'MANAGE', '-p', profile])
    if rc != 0:
        return False
    print('==> key store: the app now has MANAGE on the existing secret scope (its key ring is kept)')
    return True


def scope_decision(reason):
    v = scope_values(reason)
    if not v:
        return None, 'scope_name'
    return (v, None) if ensure_scope_acl(v['SCHEDULES_KEY_SCOPE']) else (None, 'scope_acl')


def decide():
    """The key ladder (design 15.20.3). Returns (values, why_disabled): the key-store values to write, or None with the reason schedules stay off."""
    if key_store_override == 'secret_scope':
        return scope_decision('operator')
    r = grant_app_schema()
    if r == 'ok':
        v = {'SCHEDULES_KEY_STORE': 'uc'}
        if key_store_override == 'uc':
            v['SCHEDULES_KEY_STORE_REASON'] = 'operator'
        return v, None
    if r != 'not_applicable' or key_store_override:
        return None, 'grant'  # D-7: any other failure, or an operator who asked for uc, disables
    cur = block_values()
    owned_uc = cur.get('SCHEDULES_KEY_STORE') == 'uc' and cur.get('SCHEDULES_KEY_STORE_REASON') == 'privilege_model_1_0' and cur.get('SCHEDULES_KEY_SCHEMA') == OWNED_SCHEMA
    if cur.get('SCHEDULES_KEY_STORE') == 'uc' and not owned_uc:
        return None, 'sticky_uc'  # a uc that WORKED (rung 1 or the operator's) is never downgraded by this script
    if (RUNG2_ON or owned_uc) and ensure_owned_schema():
        return {'SCHEDULES_KEY_STORE': 'uc', 'SCHEDULES_KEY_SCHEMA': OWNED_SCHEMA, 'SCHEDULES_KEY_STORE_REASON': 'privilege_model_1_0'}, None
    if owned_uc:
        return None, 'sticky_uc'  # rung 2's uc is kept (and re-verified) without the opt-in; if it cannot be verified, disable rather than downgrade
    return scope_decision('privilege_model_1_0')


key_values, disabled_because = decide()
if key_values is None:
    set_env({})  # D-7: disabled means disabled, also when an earlier run had enabled it, and BEFORE any early exit
    if disabled_because == 'sticky_uc':
        print('WARNING: Unity Catalog reports CREATE SECRET as not applicable, but this app.yaml already uses uc: this script never moves uc to a secret scope by itself. '
              f'The schedules stay DISABLED. If the move is intended, rerun with --key-store secret_scope (an incident tool): {recover}', file=sys.stderr)
    elif disabled_because == 'scope_name':
        print(f'WARNING: the app name "{app}" cannot form a valid secret scope name (aiprism-<app>-schedule-keys), so the schedules stay DISABLED.', file=sys.stderr)
    elif disabled_because == 'scope_acl':
        print('WARNING: the key store is a workspace secret scope that already exists, but this deploy could not give the app access to it (the app may have been recreated, '
              'so it is a new service principal; the deployer needs to be a workspace admin or MANAGE on the scope). The schedules stay DISABLED. '
              f'Fix the access and rerun: {recover}', file=sys.stderr)
    else:
        print(f'WARNING: UC secrets are unavailable for the app: could not grant its service principal access to create secrets in {catalog}.{schema} '
              '(an old metastore, or the deployer does not own the schema). The integration exists, but the schedules stay DISABLED. '
              f'Fix the grant and rerun: {recover}', file=sys.stderr)
    sys.exit(0)

set_env({'OAUTH_CONNECTION_CLIENT_ID': client_id, **key_values})
reason = key_values.get('SCHEDULES_KEY_STORE_REASON')
if key_values['SCHEDULES_KEY_STORE'] == 'uc':
    where = f"{catalog}.{key_values.get('SCHEDULES_KEY_SCHEMA', schema)}"
else:
    where = key_values['SCHEDULES_KEY_SCOPE']
print(f"==> key store: {key_values['SCHEDULES_KEY_STORE']} ({where})" + (f', reason: {reason}' if reason else ''))
print('==> schedules: account setup done')
PY
