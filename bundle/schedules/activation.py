"""AI Prism scheduling: what the activation and deactivation pages do, as the user who opens them.

The two notebooks next to this file only call activate() / deactivate(). The app cannot do this for the user (no Apps
scope covers Jobs, and it must never write into a user's home), so the user's own credential creates, once:
  1. /Users/<me>/.ai-prism/bridge.py, with the app name and the script version written in;
  2. one job that runs that file as the user, with no cron, one concurrent run, the queue on, no retries, no emails;
  3. the app service principal's right to START that job (CAN_MANAGE_RUN) and nothing more;
  4. the registration at the app, which checks the result and answers active or the code that is wrong.
Nothing here prints a token. Every workspace call goes through w.api_client.do, so a test can stand in for the platform.
"""
import importlib.util
import json
import pathlib
import re
import urllib.error
import urllib.request

JOB_NAME = "AI Prism · agendamentos (não editar)"
KIND_TAG = "schedule_bridge"
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,62}$")
_EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+'@-]{1,254}$")  # no slash, no space: nothing that leaves /Users/<me>/.ai-prism/
_PLACEHOLDER = '@@APP_NAME@@'

# What the user may read in the output. Never the words for job, notebook or workflow (acceptance 6).
COPY = {
    "pt": {
        "done": "✓ Agendamentos ativados. Pode fechar esta aba e voltar ao AI Prism.",
        "off": "✓ Autorização removida. Pode fechar esta aba e voltar ao AI Prism.",
        "failed": "Não foi possível ativar agora ({code}). Volte ao AI Prism e tente de novo.",
        "off_failed": "A desativação não foi concluída ({code}). Rode esta página de novo ou tente desativar no AI Prism.",
    },
    "en": {
        "done": "✓ Scheduling is on. You can close this tab and go back to AI Prism.",
        "off": "✓ Authorization removed. You can close this tab and go back to AI Prism.",
        "failed": "Could not turn it on right now ({code}). Go back to AI Prism and try again.",
        "off_failed": "Turning it off did not finish ({code}). Run this page again, or try turning it off in AI Prism.",
    },
    "es": {
        "done": "✓ Programaciones activadas. Puede cerrar esta pestaña y volver a AI Prism.",
        "off": "✓ Autorización eliminada. Puede cerrar esta pestaña y volver a AI Prism.",
        "failed": "No se pudo activar ahora ({code}). Vuelva a AI Prism e inténtelo de nuevo.",
        "off_failed": "La desactivación no se completó ({code}). Ejecute esta página de nuevo o intente desactivar en AI Prism.",
    },
}


class ActivationError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def say(key, out, **kw):
    for lang in ("pt", "en", "es"):
        out(COPY[lang][key].format(**kw))


def load_app_name(folder):
    """APP_NAME from _app.json, which deploy.sh / deploy.ps1 / the installer write before the bundle deploy."""
    name = json.loads((pathlib.Path(folder) / "_app.json").read_text(encoding="utf-8")).get("APP_NAME")
    if not isinstance(name, str) or not _NAME_RE.match(name):
        raise ValueError("bad app name")
    return name


def template_version(template):
    m = re.search(r"^SCRIPT_VERSION = (\d+)$", template, re.M)
    if not m:
        raise ValueError("template has no SCRIPT_VERSION")
    return int(m.group(1))


def render_bridge(template, app_name, version):
    if not isinstance(app_name, str) or not _NAME_RE.match(app_name):
        raise ValueError("bad app name")
    if _PLACEHOLDER not in template or not isinstance(version, int) or version < 1:
        raise ValueError("bad template")
    out = template.replace('APP_NAME = "%s"' % _PLACEHOLDER, 'APP_NAME = "%s"' % app_name)
    out = re.sub(r"^SCRIPT_VERSION = \d+$", "SCRIPT_VERSION = %d" % version, out, count=1, flags=re.M)
    if _PLACEHOLDER in out.split('"""', 2)[-1]:
        raise ValueError("placeholder left")
    return out


def home_dir(email):
    if not isinstance(email, str) or not _EMAIL_RE.match(email):
        raise ValueError("bad email")
    return "/Users/%s/.ai-prism" % email


def job_spec(email, app_name, version, extra_tags):
    script = home_dir(email) + "/bridge.py"
    tags = {k: v for k, v in (extra_tags or {}).items() if k not in ("ai_prism_kind", "ai_prism_bridge_version")}
    tags.setdefault("ai_prism_app", app_name)
    tags["ai_prism_kind"] = KIND_TAG
    tags["ai_prism_bridge_version"] = str(version)
    return {
        "name": JOB_NAME,
        "tags": tags,
        "max_concurrent_runs": 1,
        "queue": {"enabled": True},
        "parameters": [{"name": "dispatch_id", "default": ""}],
        "environments": [{"environment_key": "default", "spec": {"environment_version": "2"}}],
        "tasks": [
            {
                "task_key": "bridge",
                "environment_key": "default",
                "max_retries": 0,
                "spark_python_task": {
                    "python_file": script,
                    "parameters": ["--dispatch-id", "{{job.parameters.dispatch_id}}", "--job-id", "{{job.id}}"],
                },
            }
        ],
    }


def _same(a, b):
    return isinstance(a, str) and isinstance(b, str) and a.lower() == b.lower()


def find_own_bridge(w, email, app_tag):
    """The caller's own bridge job, if one exists: same creator, our kind tag and this app."""
    token = None
    for _ in range(20):
        q = {"name": JOB_NAME, "limit": 25}
        if token:
            q["page_token"] = token
        page = w.api_client.do("GET", "/api/2.2/jobs/list", query=q) or {}
        for j in page.get("jobs") or []:
            s = j.get("settings") or {}
            t = s.get("tags") or {}
            if s.get("name") == JOB_NAME and _same(j.get("creator_user_name"), email) and t.get("ai_prism_kind") == KIND_TAG and t.get("ai_prism_app") == app_tag:
                return j
        token = page.get("next_page_token")
        if not token:
            break
    return None


def acl_report(w, job_id, sp_application_id, owner):
    """What only the owner can read (the app SP cannot see permissions): the SP's level and any other direct manager."""
    acl = (w.api_client.do("GET", "/api/2.0/permissions/jobs/%d" % job_id) or {}).get("access_control_list") or []
    rank = {"CAN_VIEW": 1, "CAN_MANAGE_RUN": 2, "CAN_MANAGE": 3, "IS_OWNER": 4}
    sp_level, others = "NONE", []
    for e in acl:
        direct = [p.get("permission_level") for p in e.get("all_permissions") or [] if not p.get("inherited")]
        best = max(direct, key=lambda x: rank.get(x, 0), default=None)
        if e.get("service_principal_name") == sp_application_id:
            sp_level = best or "NONE"
            continue
        who = e.get("user_name") or e.get("group_name") or e.get("service_principal_name")
        if best in ("CAN_MANAGE", "IS_OWNER") and who and not _same(who, owner):
            others.append(who)
    return {"spLevel": sp_level, "otherManagers": sorted(others)}


def http_call(method, url, headers, body):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers={**headers, **({"Content-Type": "application/json"} if data else {})}, method=method)

    class _NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None

    try:
        with urllib.request.build_opener(_NoRedirect).open(req, timeout=30) as r:
            status, raw = r.status, r.read(1 << 20)
    except urllib.error.HTTPError as e:
        status, raw = e.code, b""
    try:
        return status, json.loads(raw) if raw else {}
    except ValueError:
        return status, {}


def _bridge_module(folder):
    spec = importlib.util.spec_from_file_location("ai_prism_bridge_template", pathlib.Path(folder) / "bridge.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def default_exchange(folder):
    """The same exchange the bridge makes at a fire, from the template next to this file (the bundle folder the app cannot write)."""

    def exchange(w, app):
        b = _bridge_module(folder)
        return b._exchange(w, b.http_post, app["oauth2_app_client_id"], list(app.get("effective_user_api_scopes") or []))

    return exchange


def _app(w, name):
    app = w.api_client.do("GET", "/api/2.0/apps/" + name) or {}
    if not app.get("url") or not app.get("oauth2_app_client_id") or not app.get("service_principal_client_id"):
        raise ActivationError("app_unavailable")
    return app


def activate(w, email, folder, fs_root="/Workspace", app_call=http_call, exchange=None, version=None, out=print):
    folder = pathlib.Path(folder)
    exchange = exchange or default_exchange(folder)
    app_name = load_app_name(folder)
    template = (folder / "bridge.py").read_text(encoding="utf-8")
    version = version if version is not None else template_version(template)
    app = _app(w, app_name)
    base = app["url"].rstrip("/") + "/api/schedules/bridge"
    headers = {"Authorization": "Bearer " + exchange(w, app)}

    status, info = app_call("GET", base, headers, None)
    if status != 200:
        raise ActivationError("app_unreachable_%d" % status)
    if version < int(info.get("minVersion") or 1):
        raise ActivationError("script_outdated")
    tags = info.get("jobTags") or {}

    script = pathlib.Path(fs_root) / home_dir(email).lstrip("/") / "bridge.py"
    script.parent.mkdir(parents=True, exist_ok=True)
    script.write_text(render_bridge(template, app_name, version), encoding="utf-8")

    spec = job_spec(email, app_name, version, tags)
    existing = find_own_bridge(w, email, spec["tags"]["ai_prism_app"])
    if existing:
        job_id = int(existing["job_id"])
        w.api_client.do("POST", "/api/2.2/jobs/reset", body={"job_id": job_id, "new_settings": spec})
    else:
        job_id = int(w.api_client.do("POST", "/api/2.2/jobs/create", body=spec)["job_id"])

    sp = app["service_principal_client_id"]
    w.api_client.do("PATCH", "/api/2.0/permissions/jobs/%d" % job_id, body={"access_control_list": [{"service_principal_name": sp, "permission_level": "CAN_MANAGE_RUN"}]})
    report = acl_report(w, job_id, sp, email)

    status, body = app_call("POST", base, headers, {"jobId": job_id, "scriptVersion": version, "acl": report})
    if status != 200:
        raise ActivationError("register_%d" % status)
    if body.get("state") != "active":
        raise ActivationError(str(body.get("code") or "not_active"))
    say("done", out)
    return body


def deactivate(w, email, folder, fs_root="/Workspace", app_call=http_call, exchange=None, out=print):
    """Deletes the caller's own bridge and its script, then tells the app. Another user's bridge is never touched."""
    folder = pathlib.Path(folder)
    exchange = exchange or default_exchange(folder)
    app_name = load_app_name(folder)
    app = _app(w, app_name)
    own = find_own_bridge(w, email, app_name)
    if own:
        w.api_client.do("POST", "/api/2.2/jobs/delete", body={"job_id": int(own["job_id"])})
    try:
        w.api_client.do("POST", "/api/2.0/workspace/delete", body={"path": home_dir(email) + "/bridge.py"})
    except Exception as e:  # noqa: BLE001 - a retry after the script is already gone is a success of that step
        if "RESOURCE_DOES_NOT_EXIST" not in str(e) and "doesn't exist" not in str(e):
            raise
    # The registration is what stops the app dispatching: a failure here is a failure of the whole step, never "done".
    try:
        status, _ = app_call("DELETE", app["url"].rstrip("/") + "/api/schedules/bridge", {"Authorization": "Bearer " + exchange(w, app)}, None)
    except Exception:  # noqa: BLE001 - nothing of the error is shown: it could carry a token
        raise ActivationError("unregister_failed")
    if not isinstance(status, int) or not 200 <= status < 300:
        raise ActivationError("unregister_%s" % status)
    say("off", out)
