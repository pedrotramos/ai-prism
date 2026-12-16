#!/usr/bin/env bash
# AI Prism: the one-time account setup for scheduled turns that run as the user while they are offline (design §15.7).
#
#   scripts/schedules-oauth.sh [--account-profile <ACCOUNT_PROFILE>] [--rotate-client-secret] [--app <name>] <PROFILE>
#   scripts/schedules-oauth.sh --verify-only <PROFILE>
#
# Run from the repository root (./deploy.sh does). PROFILE is the WORKSPACE profile; the account profile must belong to an ACCOUNT ADMIN.
#
# What it does, idempotently:
#   1. reads the app URL (apps get);
#   2. finds the confidential custom OAuth app integration "AI Prism · <app> · agendamentos" by name or creates it, and reconciles its
#      redirect URL (<app url>/api/schedules/grant/callback), its scopes and its token policy when they drift;
#   3. writes the client id and client secret into the secret scope ai-prism-schedules THROUGH STDIN ONLY (never argv, never printed);
#   4. generates `token-keys` (k1:<32 random bytes, base64>) only when absent;
#   5. copies bundle/optional/schedules-oauth.yml.example to schedules-oauth.yml and uncomments the schedules-oauth block of app.yaml
#      (./deploy.sh then redeploys the bundle and publishes the app);
#   6. pings POST /api/admin/oauth-connection/verify (a warning only; --verify-only does just this, after the publish).
#
# A re-run changes nothing. The client secret is replaced only with --rotate-client-secret: the integration is deleted and created
# again, so every user authorizes again (their stored grants stop working).
# Without --account-profile it prints the one line below and exits 0: the deploy completes and schedules stay `not_configured`.
#
# Scopes: the list below equals OFFLINE_SCOPES ∪ BASE_SCOPES of shared/schedulesOauth.ts (shared/schedulesOauth.test.ts keeps it so).
# Never `all-apis`. Checked by T0 (§15.9): the scope strings, the token policy field names, and the CLI JSON shapes used here.
set -euo pipefail

SCOPES=(
  serving.serving-endpoints
  sql
  dashboards.genie
  genie
  vectorsearch.vector-search-endpoints
  vectorsearch.vector-search-indexes
  ai-gateway
  iam.current-user:read
  openid
  email
  offline_access
)

APP=ai-prism
ACCOUNT_PROFILE=""
ROTATE=0
VERIFY_ONLY=0
POSITIONAL=()
while [ $# -gt 0 ]; do
  case "$1" in
    --account-profile)        ACCOUNT_PROFILE="${2:?--account-profile needs a profile name}"; shift 2 ;;
    --account-profile=*)      ACCOUNT_PROFILE="${1#*=}"; shift ;;
    --app)                    APP="${2:?--app needs a name}"; shift 2 ;;
    --rotate-client-secret)   ROTATE=1; shift ;;
    --verify-only)            VERIFY_ONLY=1; shift ;;
    -h|--help)                awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; exit 0 ;;
    -*)                       echo "unknown option: $1" >&2; exit 2 ;;
    *)                        POSITIONAL+=("$1"); shift ;;
  esac
done
PROFILE="${POSITIONAL[0]:?usage: scripts/schedules-oauth.sh [--account-profile <ACCOUNT_PROFILE>] [--rotate-client-secret] <PROFILE>}"
[ -f app.yaml ] || { echo "run scripts/schedules-oauth.sh from the repository root (app.yaml not found)" >&2; exit 2; }

export PYTHONIOENCODING=utf-8
SCOPES_CSV="$(IFS=,; echo "${SCOPES[*]}")"
exec python3 -I - "$PROFILE" "$ACCOUNT_PROFILE" "$APP" "$ROTATE" "$VERIFY_ONLY" "$SCOPES_CSV" <<'PY'
import base64, json, os, re, secrets, shutil, subprocess, sys, urllib.request

profile, account, app, rotate, verify_only, scopes_csv = sys.argv[1:7]
rotate, verify_only = rotate == '1', verify_only == '1'
scopes = scopes_csv.split(',')
SCOPE = 'ai-prism-schedules'
PT_LINE = 'Para ligar os agendamentos, um account admin roda: ./deploy.sh --account-profile <perfil-da-conta> --schedules-oauth-only <PROFILE>'
YML = 'bundle/optional/schedules-oauth.yml'
POLICY = {'access_token_ttl_in_minutes': 60, 'refresh_token_ttl_in_minutes': 43200,
          'enable_single_use_refresh_tokens': True, 'absolute_session_lifetime_in_minutes': 525600}


def die(msg, code=1):
    print(msg, file=sys.stderr)
    sys.exit(code)


def cli(args, stdin=None):
    """Runs the databricks CLI. Returns (rc, stdout, stderr). A value for stdin is bytes and is never logged."""
    r = subprocess.run(['databricks', *args], input=stdin, capture_output=True)
    return r.returncode, r.stdout.decode('utf-8', 'replace'), r.stderr.decode('utf-8', 'replace')


def cli_json(args, what, quiet=False):
    """quiet=True for a call whose answer or input carries a secret: on failure only the step name and the exit code are printed."""
    rc, out, err = cli(args)
    if rc != 0:
        die(f'{what} failed (exit code {rc})' if quiet else f'{what} failed: {err.strip()[:300]}')
    try:
        return json.loads(out) if out.strip() else {}
    except ValueError:
        die(f'{what}: the CLI did not answer JSON.')


def app_url():
    d = cli_json(['apps', 'get', app, '-p', profile, '-o', 'json'], f'databricks apps get {app}')
    url = (d.get('url') or '').rstrip('/')
    if not url:
        die(f'the app {app} has no URL yet (databricks apps get {app} -p {profile}).')
    return url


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


if verify_only:
    verify(app_url())
    sys.exit(0)

if not account:
    if not os.path.exists(YML):
        print(PT_LINE)
    sys.exit(0)

url = app_url()
redirect = url + '/api/schedules/grant/callback'
name = f'AI Prism · {app} · agendamentos'
desired = {'name': name, 'confidential': True, 'redirect_urls': [redirect], 'scopes': scopes, 'token_access_policy': POLICY}


def list_integrations():
    d = cli_json(['account', 'custom-app-integration', 'list', '-p', account, '-o', 'json'], 'databricks account custom-app-integration list')
    if isinstance(d, dict):
        d = d.get('apps') or d.get('integrations') or []
    return d if isinstance(d, list) else []


def create():
    # the answer holds the client secret: its output is never forwarded
    d = cli_json(['account', 'custom-app-integration', 'create', '--json', json.dumps(desired), '-p', account, '-o', 'json'], 'databricks account custom-app-integration create', quiet=True)
    cid, csecret = d.get('client_id'), d.get('client_secret')
    if not cid or not csecret:
        die('the integration was created but the CLI returned no client id/secret; delete it in the account console and rerun.')
    return d.get('integration_id'), cid, csecret


def put_secret(key, value):
    rc, _, _err = cli(['secrets', 'put-secret', SCOPE, key, '-p', profile], stdin=value.encode('utf-8'))
    if rc != 0:
        # the CLI received the secret on stdin and may echo it: neither its stdout nor its stderr is forwarded
        die(f'databricks secrets put-secret {SCOPE} {key} failed (exit code {rc}); the CLI output is not shown because it may echo the value.\n'
            f'If the account admin is not a workspace user, a workspace admin runs first: databricks secrets put-acl {SCOPE} <account-admin-email> WRITE -p {profile}')


existing = [x for x in list_integrations() if x.get('name') == name]
if len(existing) > 1:
    die(f'{len(existing)} integrations are named "{name}": delete the extra ones in the account console and rerun.')

# the workspace secret scope and what it already holds
rc, out, err = cli(['secrets', 'list-secrets', SCOPE, '-p', profile, '-o', 'json'])
if rc != 0:
    rc2, _, err2 = cli(['secrets', 'create-scope', SCOPE, '-p', profile])
    if rc2 != 0 and 'already exists' not in err2:
        die(f'could not create the secret scope {SCOPE}: {err2.strip()[:200]}')
    have = set()
else:
    try:
        have = {s.get('key') for s in (json.loads(out) if out.strip() else [])}
    except ValueError:
        have = set()

new_client = None  # (client_id, client_secret) when a secret exists only now
recover = f'scripts/schedules-oauth.sh --account-profile {account} --app {app} {profile}'
deleted = False
if existing and rotate:
    # said BEFORE the delete: after it every stored grant stops working and every user authorizes again
    print('==> --rotate-client-secret: deleting the integration and creating it again; every user must authorize again (their stored grants stop working)')
    rc, _, err = cli(['account', 'custom-app-integration', 'delete', existing[0]['integration_id'], '-p', account])
    if rc != 0:
        die(f'deleting the integration failed: {err.strip()[:300]}')
    deleted = True
    existing = []
if not existing:
    try:
        _, cid, csecret = create()
    except SystemExit:
        if deleted:
            print(f'The old integration is already deleted and the new one was NOT created. Recover with: {recover}', file=sys.stderr)
        raise
    new_client = (cid, csecret)
    print(f'==> integration created: {name}')
else:
    cur = existing[0]
    drift = (cur.get('redirect_urls') or []) != desired['redirect_urls'] or sorted(cur.get('scopes') or []) != sorted(scopes) \
        or any((cur.get('token_access_policy') or {}).get(k) != v for k, v in POLICY.items())
    if drift:
        body = {'redirect_urls': desired['redirect_urls'], 'scopes': scopes, 'token_access_policy': POLICY}
        cli_json(['account', 'custom-app-integration', 'update', cur['integration_id'], '--json', json.dumps(body), '-p', account], 'databricks account custom-app-integration update')
        print('==> integration reconciled (redirect URL, scopes or token policy had drifted)')
    else:
        print('==> integration up to date')
    if 'client-id' not in have:
        put_secret('client-id', cur['client_id'])
    if 'client-secret' not in have:
        die('the integration exists but the secret client-secret is missing and the CLI cannot show it again: rerun with --rotate-client-secret.')

if new_client:
    put_secret('client-id', new_client[0])
    put_secret('client-secret', new_client[1])
if 'token-keys' not in have:
    put_secret('token-keys', 'k1:' + base64.b64encode(secrets.token_bytes(32)).decode('ascii'))

# the bundle resources and the app env
os.makedirs(os.path.dirname(YML), exist_ok=True)
want_yml = open(YML + '.example', encoding='utf-8').read()
if not os.path.exists(YML) or open(YML, encoding='utf-8').read() != want_yml:
    shutil.copyfile(YML + '.example', YML)
    print(f'==> {YML} written')
text = open('app.yaml', encoding='utf-8').read()
m = re.search(r'(# BEGIN schedules-oauth\n)(.*?)(\n\s*# END schedules-oauth)', text, re.S)
if not m:
    die('app.yaml has no "# BEGIN schedules-oauth" block.')
block = re.sub(r'^(\s*)# (- name: |  valueFrom: |  value: )', r'\1\2', m.group(2), flags=re.M)
if block != m.group(2):
    open('app.yaml', 'w', encoding='utf-8').write(text[:m.start(2)] + block + text[m.end(2):])
    print('==> app.yaml: schedules-oauth env enabled')
print('==> schedules: account setup done (secrets are in the scope ' + SCOPE + '; no value was printed)')
PY
