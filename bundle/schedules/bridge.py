"""AI Prism scheduling bridge. It runs as the user who owns it, only when the app asks.

It does one thing: exchange the run's own credential for a token meant for the app, then ask the app to start the
due tasks (POST /api/schedules/fire {dispatchId}). The app does the work; this file never runs anything it receives.

APP_NAME and SCRIPT_VERSION are written by the activation, never read from a parameter. The only input is one UUID.
"""
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

APP_NAME = "@@APP_NAME@@"
SCRIPT_VERSION = 1
# A runaway brake, not a product limit (design 14.6): 24 fires a day x the admin's maxPerUser ceiling of 50. The product rule is one fire an hour per schedule.
BRIDGE_MAX_FIRES_PER_DAY = 1200
FIRE_TIMEOUT_S = 30
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,62}$")
_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange"
# The run's own credential is an opaque, PAT-like token (no JWT), so it is exchanged as that type and an access token is requested
# back. Measured on lojinha 2026-12-14: the access_token/jwt subject types answer TOKEN_INVALID, and `audience` alone is "unsupported"
# without requested_token_type.
_SUBJECT = "urn:databricks:params:oauth:token-type:personal-access-token"
_REQUESTED = "urn:ietf:params:oauth:token-type:access_token"


class BridgeError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def parse_dispatch_id(value):
    """The canonical UUID, or BridgeError. Nothing but a UUID is ever sent on."""
    if not isinstance(value, str) or len(value) != 36:
        raise BridgeError("bad_dispatch_id")
    try:
        parsed = str(uuid.UUID(value))
    except ValueError:
        raise BridgeError("bad_dispatch_id")
    if parsed != value.lower():
        raise BridgeError("bad_dispatch_id")
    return parsed


def parse_args(argv):
    pairs = {}
    if len(argv) % 2 or any(not argv[i].startswith("--") for i in range(0, len(argv), 2)):
        raise BridgeError("bad_args")
    for i in range(0, len(argv), 2):
        pairs[argv[i][2:]] = argv[i + 1]
    if set(pairs) != {"dispatch-id", "job-id"} or not re.fullmatch(r"[0-9]{1,18}", pairs["job-id"]):
        raise BridgeError("bad_args")
    return parse_dispatch_id(pairs["dispatch-id"]), int(pairs["job-id"])


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # a 302 (consent page) is a failure, never followed


def http_post(url, headers, data, timeout):
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.build_opener(_NoRedirect).open(req, timeout=timeout) as r:
            return r.status, r.read(65536)
    except urllib.error.HTTPError as e:
        return e.code, b""


def _exchange(w, post, client_id, scopes):
    runtime = w.config.authenticate()["Authorization"].split(" ", 1)[1]
    form = urllib.parse.urlencode(
        {"grant_type": _GRANT, "subject_token": runtime, "subject_token_type": _SUBJECT, "requested_token_type": _REQUESTED, "audience": client_id, "scope": " ".join(scopes)}
    ).encode()
    status, body = post(w.config.host.rstrip("/") + "/oidc/v1/token", {"Content-Type": "application/x-www-form-urlencoded"}, form, FIRE_TIMEOUT_S)
    if status != 200:
        raise BridgeError("exchange_failed_%d" % status)
    try:
        token = json.loads(body).get("access_token")
    except (ValueError, AttributeError):
        token = None
    if not isinstance(token, str) or not token:
        raise BridgeError("exchange_no_token")
    return token


_LEVELS = {"CAN_VIEW", "CAN_MANAGE_RUN", "CAN_MANAGE", "IS_OWNER"}
_PRINCIPALS = ("user_name", "group_name", "service_principal_name")
_ENTRY_KEYS = set(_PRINCIPALS) | {"display_name", "all_permissions"}
_PERM_KEYS = {"permission_level", "inherited", "inherited_from_object"}


def _read_acl(w, job_id):
    """The job's ACL in its documented shape, or BridgeError. Anything else (missing, empty, an unknown field or level) is refused."""
    resp = w.api_client.do("GET", "/api/2.0/permissions/jobs/%d" % job_id)
    acl = resp.get("access_control_list") if isinstance(resp, dict) else None
    if not isinstance(acl, list) or not acl:
        raise BridgeError("acl_unreadable")
    parsed, owners = [], 0
    for e in acl:
        if not isinstance(e, dict) or not set(e) <= _ENTRY_KEYS:
            raise BridgeError("acl_unreadable")
        who = [k for k in _PRINCIPALS if k in e]
        perms = e.get("all_permissions")
        if len(who) != 1 or not isinstance(e[who[0]], str) or not isinstance(perms, list) or not perms:
            raise BridgeError("acl_unreadable")
        levels = []
        for p in perms:
            if not isinstance(p, dict) or not set(p) <= _PERM_KEYS or p.get("permission_level") not in _LEVELS or not isinstance(p.get("inherited"), bool):
                raise BridgeError("acl_unreadable")
            levels.append((p["permission_level"], p["inherited"]))
            owners += p["permission_level"] == "IS_OWNER"
        parsed.append((who[0], e[who[0]], levels))
    if not owners:
        raise BridgeError("acl_unreadable")
    return parsed


def check_own_acl(w, job_id, sp):
    """This run is the owner's, so it can read its own job's ACL (the app SP cannot). Refuse when the app SP holds more than
    CAN_MANAGE_RUN, or any other principal holds CAN_MANAGE directly: either could rewrite the task and run code as the owner.
    The inherited CAN_MANAGE of the workspace admins is the platform's own and is not counted. Fails closed: an ACL that is
    unreadable or not exactly the documented shape is refused, before the exchange and before any call to the app."""
    try:
        acl = _read_acl(w, job_id)
    except BridgeError:
        raise
    except Exception:  # noqa: BLE001 - the reason is not worth a token-bearing message
        raise BridgeError("acl_unreadable")
    for kind, who, levels in acl:
        names = [lv for lv, _ in levels]
        if kind == "service_principal_name" and who == sp:
            bad = "CAN_MANAGE" in names or "IS_OWNER" in names
        else:
            bad = any(lv == "CAN_MANAGE" and not inherited for lv, inherited in levels)
        if bad:
            raise BridgeError("acl_too_broad")


def run(argv, w, post=http_post, now=time.time, out=print):
    """0 when the app accepted the fire, 1 otherwise. Prints a status or a code, never a token."""
    try:
        dispatch_id, job_id = parse_args(argv)
        if not _NAME_RE.match(APP_NAME):
            raise BridgeError("bad_app_name")
        app = w.api_client.do("GET", "/api/2.0/apps/" + APP_NAME)  # scopes read live: a bundle change needs no re-activation
        scopes = [s for s in (app.get("effective_user_api_scopes") or []) if isinstance(s, str) and s]
        if not scopes or "all-apis" in scopes:
            raise BridgeError("bad_scopes")
        url = app.get("url")
        parsed = urllib.parse.urlsplit(url) if isinstance(url, str) else None
        if not parsed or parsed.scheme != "https" or not parsed.hostname or parsed.username or not app.get("oauth2_app_client_id"):
            raise BridgeError("bad_app")
        sp = app.get("service_principal_client_id")
        if not isinstance(sp, str) or not sp:
            raise BridgeError("bad_app")
        check_own_acl(w, job_id, sp)
        since = int((now() - 86400) * 1000)
        fires = 0
        for _ in w.jobs.list_runs(job_id=job_id, start_time_from=since):
            fires += 1
            if fires > BRIDGE_MAX_FIRES_PER_DAY:
                raise BridgeError("rate_limited")  # counted from this job's own history, which the app cannot edit
        token = _exchange(w, post, app["oauth2_app_client_id"], scopes)
        status, _ = post(
            url.rstrip("/") + "/api/schedules/fire",
            {"Authorization": "Bearer " + token, "Content-Type": "application/json"},
            json.dumps({"dispatchId": dispatch_id}).encode(),
            FIRE_TIMEOUT_S,
        )
        out("fire status %d" % status)  # the answer body is never read
        return 0 if 200 <= status < 300 else 1
    except BridgeError as e:
        out("bridge error: " + e.code)
    except Exception as e:  # noqa: BLE001 - only the class name leaves this function
        out("bridge error: " + type(e).__name__)
    return 1


def main(argv=None):
    from databricks.sdk import WorkspaceClient

    return run(sys.argv[1:] if argv is None else argv, WorkspaceClient())


if __name__ == "__main__":
    # Only a failure exits: under the serverless runtime (IPython) even sys.exit(0) is reported as a failed run (measured).
    code = main()
    if code:
        sys.exit(code)
