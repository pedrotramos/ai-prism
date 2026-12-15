"""bridge.py contract (design-schedules-jobs.md 5.2, 14.1): run with `python3 -I tests/python/test_bridge.py`.

-I keeps this directory and the user site out of sys.path, so bridge.py is loaded by path and every network
or SDK object is a fake: nothing here touches the network.
"""
import importlib.util
import pathlib
import re
import types
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
BRIDGE_PATH = ROOT / "bundle" / "schedules" / "bridge.py"

RUNTIME_TOKEN = "runtime-token-" + "R" * 12
EXCHANGED_TOKEN = "exchanged-token-" + "E" * 12
SP_APP_ID = "sp-app-id-1234"
DISPATCH = "0b8e1f2a-3c4d-4e5f-8a9b-0c1d2e3f4a5b"
APP_URL = "https://ai-prism-123.aws.databricksapps.com"
SCOPES = ["serving.serving-endpoints", "sql", "genie", "iam.access-control:read", "iam.current-user:read"]


def load_bridge(app_name="ai-prism"):
    spec = importlib.util.spec_from_file_location("bridge_under_test", BRIDGE_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.APP_NAME = app_name  # activation writes this constant; the template holds a placeholder
    return mod


class FakeW:
    def __init__(self, scopes=None, run_count=1, url=APP_URL, client_id="app-client-id", acl=None, acl_error=None):
        self.calls = []
        self.acl_error = acl_error
        self.acl = acl if acl is not None else [
            {"user_name": "ana@example.com", "all_permissions": [{"permission_level": "IS_OWNER", "inherited": False}]},
            {"service_principal_name": SP_APP_ID, "all_permissions": [{"permission_level": "CAN_MANAGE_RUN", "inherited": False}]},
            {"group_name": "admins", "all_permissions": [{"permission_level": "CAN_MANAGE", "inherited": True}]},
        ]
        self.run_count = run_count
        self.list_runs_kwargs = None
        self.config = types.SimpleNamespace(host="https://ws.example.com", authenticate=lambda: {"Authorization": "Bearer " + RUNTIME_TOKEN})
        self.app = {"oauth2_app_client_id": client_id, "service_principal_client_id": SP_APP_ID, "url": url, "effective_user_api_scopes": list(SCOPES if scopes is None else scopes)}
        outer = self

        class Api:
            def do(self, method, path, **kw):
                outer.calls.append(("api", method, path))
                if path.startswith("/api/2.0/permissions/jobs/"):
                    if outer.acl_error:
                        raise outer.acl_error
                    return {"access_control_list": outer.acl}
                return outer.app

        class Jobs:
            def list_runs(self, **kw):
                outer.calls.append(("list_runs", kw))
                outer.list_runs_kwargs = kw
                return iter([object()] * outer.run_count)

        self.api_client = Api()
        self.jobs = Jobs()


class FakePost:
    def __init__(self, exchange=(200, b'{"access_token": "%s"}' % EXCHANGED_TOKEN.encode()), fire=(202, b'{"started": 1}')):
        self.responses = {"exchange": exchange, "fire": fire}
        self.requests = []

    def __call__(self, url, headers, data, timeout):
        kind = "exchange" if url.endswith("/oidc/v1/token") else "fire"
        self.requests.append({"kind": kind, "url": url, "headers": dict(headers), "data": data, "timeout": timeout})
        return self.responses[kind]


def run(argv=None, w=None, post=None, now=1_800_000_000.0, app_name="ai-prism"):
    b = load_bridge(app_name)
    out = []
    w = w or FakeW()
    post = post or FakePost()
    argv = ["--dispatch-id", DISPATCH, "--job-id", "42"] if argv is None else argv
    code = b.run(argv, w, post=post, now=lambda: now, out=lambda *a: out.append(" ".join(str(x) for x in a)))
    return code, "\n".join(out), w, post


class DispatchId(unittest.TestCase):
    def test_a_canonical_uuid_passes_and_is_normalised(self):
        b = load_bridge()
        self.assertEqual(b.parse_dispatch_id(DISPATCH), DISPATCH)
        self.assertEqual(b.parse_dispatch_id(DISPATCH.upper()), DISPATCH)

    def test_anything_else_is_refused(self):
        b = load_bridge()
        bad = [None, 42, "", " ", "not-a-uuid", "{" + DISPATCH + "}", "urn:uuid:" + DISPATCH, DISPATCH.replace("-", ""),
               DISPATCH + "\n", " " + DISPATCH, DISPATCH[:-1], "../../etc/passwd", "'; DROP TABLE schedules;--",
               "0b8e-1f2a3c4d-4e5f-8a9b-0c1d2e3f4a5b"]
        for v in bad:
            with self.assertRaises(b.BridgeError, msg=repr(v)):
                b.parse_dispatch_id(v)

    def test_a_bad_dispatch_id_stops_before_any_call(self):
        code, out, w, post = run(["--dispatch-id", "nope", "--job-id", "42"])
        self.assertEqual(code, 1)
        self.assertEqual(w.calls, [])
        self.assertEqual(post.requests, [])
        self.assertIn("bad_dispatch_id", out)

    def test_a_missing_or_unknown_argument_is_refused(self):
        for argv in ([], ["--job-id", "42"], ["--dispatch-id", DISPATCH], ["--dispatch-id", DISPATCH, "--job-id", "x"],
                     ["--dispatch-id", DISPATCH, "--job-id", "42", "--eval", "1"]):
            code, _, w, post = run(argv)
            self.assertEqual(code, 1, argv)
            self.assertEqual(post.requests, [], argv)


class Exchange(unittest.TestCase):
    def test_the_happy_path_exchanges_then_fires_exactly_once(self):
        code, out, w, post = run()
        self.assertEqual(code, 0)
        kinds = [r["kind"] for r in post.requests]
        self.assertEqual(kinds, ["exchange", "fire"])
        ex, fire = post.requests
        self.assertEqual(ex["url"], "https://ws.example.com/oidc/v1/token")
        form = dict(p.split("=", 1) for p in ex["data"].decode().split("&"))
        from urllib.parse import unquote_plus
        form = {k: unquote_plus(v) for k, v in form.items()}
        self.assertEqual(form["grant_type"], "urn:ietf:params:oauth:grant-type:token-exchange")
        self.assertEqual(form["subject_token"], RUNTIME_TOKEN)
        self.assertEqual(form["subject_token_type"], "urn:databricks:params:oauth:token-type:personal-access-token")
        self.assertEqual(form["requested_token_type"], "urn:ietf:params:oauth:token-type:access_token")
        self.assertEqual(form["audience"], "app-client-id")
        self.assertEqual(fire["url"], APP_URL + "/api/schedules/fire")
        self.assertEqual(fire["headers"]["Authorization"], "Bearer " + EXCHANGED_TOKEN)
        self.assertEqual(fire["data"], b'{"dispatchId": "%s"}' % DISPATCH.encode())
        self.assertEqual(fire["timeout"], 30)

    def test_scope_is_exactly_the_apps_live_effective_scopes(self):
        from urllib.parse import unquote_plus
        for scopes in (SCOPES, ["sql", "iam.access-control:read", "iam.current-user:read"], ["genie", "files", "iam.current-user:read"]):
            _, _, _, post = run(w=FakeW(scopes=scopes))
            form = {k: unquote_plus(v) for k, v in (p.split("=", 1) for p in post.requests[0]["data"].decode().split("&"))}
            self.assertEqual(form["scope"].split(" "), scopes)

    def test_all_apis_is_never_requested_and_empty_scopes_are_refused(self):
        for scopes in (["sql", "all-apis"], ["all-apis"], [], None):
            w = FakeW(scopes=scopes if scopes is not None else [])
            if scopes is None:
                w.app["effective_user_api_scopes"] = None
            code, out, w, post = run(w=w)
            self.assertEqual(code, 1, scopes)
            self.assertEqual(post.requests, [], scopes)
            self.assertNotIn("all-apis", "".join(r["data"].decode() for r in post.requests))

    def test_the_apps_url_must_be_https(self):
        for url in ("http://x.example.com", "ftp://x", "", None, "https://u:p@x.example.com"):
            code, _, _, post = run(w=FakeW(url=url))
            self.assertEqual(code, 1, url)
            self.assertEqual(post.requests, [], url)

    def test_an_unreplaced_or_odd_app_name_is_refused_before_any_call(self):
        for name in ("@@APP_NAME@@", "", "a b", "../x", "x" * 80, "ai_prism;rm"):
            code, _, w, post = run(app_name=name)
            self.assertEqual(code, 1, name)
            self.assertEqual(w.calls, [], name)


class Fires(unittest.TestCase):
    def test_a_non_2xx_fire_exits_non_zero_and_prints_only_the_status(self):
        for status in (302, 403, 404, 409, 410, 500):
            code, out, _, _ = run(post=FakePost(fire=(status, b"<html>consent</html>")))
            self.assertEqual(code, 1, status)
            self.assertIn(str(status), out)
            self.assertNotIn("consent", out)

    def test_a_failed_exchange_never_fires(self):
        code, out, _, post = run(post=FakePost(exchange=(400, b'{"error":"invalid_scope","token":"%s"}' % EXCHANGED_TOKEN.encode())))
        self.assertEqual(code, 1)
        self.assertEqual([r["kind"] for r in post.requests], ["exchange"])
        self.assertNotIn(EXCHANGED_TOKEN, out)

    def test_an_exchange_answer_without_a_token_is_refused(self):
        for body in (b"{}", b"not json", b'{"access_token": ""}', b'{"access_token": 5}'):
            code, _, _, post = run(post=FakePost(exchange=(200, body)))
            self.assertEqual(code, 1, body)
            self.assertEqual([r["kind"] for r in post.requests], ["exchange"], body)

    def test_a_network_error_exits_non_zero_and_names_only_the_class(self):
        def boom(url, headers, data, timeout):
            raise OSError("connect failed with " + RUNTIME_TOKEN)

        code, out, _, _ = run(post=boom)
        self.assertEqual(code, 1)
        self.assertNotIn(RUNTIME_TOKEN, out)
        self.assertIn("OSError", out)


def entry(who, level, inherited=False, kind="user_name"):
    return {kind: who, "all_permissions": [{"permission_level": level, "inherited": inherited}]}


class OwnAcl(unittest.TestCase):
    """Hardening (design 14.4 item 2): the bridge runs as the owner, so it reads its own ACL on every fire and refuses to fire
    when the app SP holds more than CAN_MANAGE_RUN or another non-admin principal holds CAN_MANAGE."""

    OWNER = entry("ana@example.com", "IS_OWNER")

    def assert_refused(self, acl, code="acl_too_broad"):
        for post in (FakePost(),):
            c, out, w, post = run(w=FakeW(acl=acl), post=post)
            self.assertEqual(c, 1)
            self.assertIn(code, out)
            self.assertEqual(post.requests, [], "no exchange and no fire may leave the job")

    def test_the_normal_acl_fires(self):
        c, _, w, post = run()
        self.assertEqual(c, 0)
        self.assertTrue(any(call[2].startswith("/api/2.0/permissions/jobs/42") for call in w.calls if call[0] == "api"))

    def test_the_sp_above_can_manage_run_is_refused(self):
        for level in ("CAN_MANAGE", "IS_OWNER"):
            self.assert_refused([self.OWNER, entry(SP_APP_ID, level, kind="service_principal_name")])

    def test_another_direct_manager_is_refused_but_inherited_admins_are_not(self):
        self.assert_refused([self.OWNER, entry(SP_APP_ID, "CAN_MANAGE_RUN", kind="service_principal_name"), entry("bob@example.com", "CAN_MANAGE")])
        self.assert_refused([self.OWNER, entry(SP_APP_ID, "CAN_MANAGE_RUN", kind="service_principal_name"), entry("devs", "CAN_MANAGE", kind="group_name")])
        c, _, _, _ = run(w=FakeW(acl=[self.OWNER, entry(SP_APP_ID, "CAN_MANAGE_RUN", kind="service_principal_name"), entry("admins", "CAN_MANAGE", True, "group_name")]))
        self.assertEqual(c, 0)

    def test_an_unrecognized_sp_permission_level_fails_closed(self):
        c, _, _, post = run(w=FakeW(acl=[self.OWNER, entry(SP_APP_ID, "CAN_MANAGE_FUTURE", kind="service_principal_name")]))
        self.assertEqual([request["kind"] for request in post.requests], [])
        self.assertEqual(c, 1)

    def test_a_missing_acl_field_fails_closed_before_exchange(self):
        w = FakeW()
        original = w.api_client.do

        def missing_acl(method, path, **kwargs):
            if path.startswith("/api/2.0/permissions/jobs/"):
                return {"job_id": 42}
            return original(method, path, **kwargs)

        w.api_client.do = missing_acl
        c, out, _, post = run(w=w)
        self.assertEqual([request["kind"] for request in post.requests], [])
        self.assertEqual(c, 1)
        self.assertIn("acl_unreadable", out)

    def test_only_the_documented_shape_is_accepted(self):
        sp = entry(SP_APP_ID, "CAN_MANAGE_RUN", kind="service_principal_name")
        bad_acls = {
            "empty list": [],
            "no owner": [sp],
            "entry not a dict": [self.OWNER, sp, "bob"],
            "no all_permissions": [self.OWNER, sp, {"user_name": "bob@example.com"}],
            "empty all_permissions": [self.OWNER, sp, {"user_name": "bob@example.com", "all_permissions": []}],
            "all_permissions not a list": [self.OWNER, sp, {"user_name": "bob@example.com", "all_permissions": {"permission_level": "CAN_VIEW"}}],
            "no principal": [self.OWNER, sp, {"all_permissions": [{"permission_level": "CAN_VIEW", "inherited": False}]}],
            "two principals": [self.OWNER, sp, {"user_name": "a@b.c", "group_name": "g", "all_permissions": [{"permission_level": "CAN_VIEW", "inherited": False}]}],
            "unknown level on another principal": [self.OWNER, sp, entry("bob@example.com", "CAN_MANAGE_FUTURE")],
            "level not a string": [self.OWNER, sp, {"user_name": "bob@example.com", "all_permissions": [{"permission_level": 3, "inherited": False}]}],
            "inherited not a bool": [self.OWNER, sp, {"user_name": "bob@example.com", "all_permissions": [{"permission_level": "CAN_VIEW", "inherited": "no"}]}],
            "unknown entry key": [self.OWNER, sp, {"user_name": "bob@example.com", "role": "x", "all_permissions": [{"permission_level": "CAN_VIEW", "inherited": False}]}],
            "unknown permission key": [self.OWNER, sp, {"user_name": "bob@example.com", "all_permissions": [{"permission_level": "CAN_VIEW", "inherited": False, "grant": "x"}]}],
        }
        for name, acl in bad_acls.items():
            c, out, _, post = run(w=FakeW(acl=acl))
            self.assertEqual((c, post.requests), (1, []), name)
            self.assertIn("acl_unreadable", out, name)

    def test_a_non_dict_or_acl_not_a_list_response_fails_closed(self):
        for resp in (None, [], "x", {"access_control_list": None}, {"access_control_list": "x"}, {"access_control_list": {}}):
            w = FakeW()
            orig = w.api_client.do
            w.api_client.do = lambda method, path, _o=orig, _r=resp, **kw: _r if path.startswith("/api/2.0/permissions/jobs/") else _o(method, path, **kw)
            c, out, _, post = run(w=w)
            self.assertEqual((c, post.requests), (1, []), repr(resp))

    def test_the_documented_extra_fields_are_accepted(self):
        sp = {"display_name": "app", "service_principal_name": SP_APP_ID, "all_permissions": [{"permission_level": "CAN_MANAGE_RUN", "inherited": False, "inherited_from_object": ["/jobs/1"]}]}
        c, _, _, _ = run(w=FakeW(acl=[self.OWNER, sp]))
        self.assertEqual(c, 0)

    def test_the_sp_with_a_direct_and_an_inherited_level_is_judged_by_the_highest(self):
        both = {"service_principal_name": SP_APP_ID, "all_permissions": [{"permission_level": "CAN_MANAGE_RUN", "inherited": False}, {"permission_level": "CAN_MANAGE", "inherited": True}]}
        self.assert_refused([self.OWNER, both])

    def test_an_unreadable_acl_fails_closed_without_a_token_in_the_output(self):
        c, out, w, post = run(w=FakeW(acl_error=RuntimeError("403 " + RUNTIME_TOKEN)))
        self.assertEqual(c, 1)
        self.assertEqual(post.requests, [])
        self.assertNotIn(RUNTIME_TOKEN, out)

    def test_the_sp_identity_comes_from_the_live_app_not_from_a_parameter(self):
        # an ACL naming a different SP at CAN_MANAGE is "another manager", the app's own SP is the one judged by level
        self.assert_refused([self.OWNER, entry(SP_APP_ID, "CAN_MANAGE_RUN", kind="service_principal_name"), entry("other-sp", "CAN_MANAGE", kind="service_principal_name")])

    def test_the_acl_check_runs_before_the_rate_limit_history_and_the_exchange(self):
        c, _, w, post = run(w=FakeW(acl=[self.OWNER, entry(SP_APP_ID, "CAN_MANAGE", kind="service_principal_name")]))
        self.assertEqual(c, 1)
        self.assertIsNone(w.list_runs_kwargs)


class ExchangePair(unittest.TestCase):
    """Brief invariant (design 14.4 item 1): the bridge hard-codes this pair; the PAT subject type is what the run credential is."""

    def test_the_two_constants(self):
        b = load_bridge()
        self.assertEqual(b._SUBJECT, "urn:databricks:params:oauth:token-type:personal-access-token")
        self.assertEqual(b._REQUESTED, "urn:ietf:params:oauth:token-type:access_token")

    def test_both_fields_are_sent_on_every_exchange(self):
        from urllib.parse import unquote_plus
        _, _, _, post = run()
        form = {k: unquote_plus(v) for k, v in (p.split("=", 1) for p in post.requests[0]["data"].decode().split("&"))}
        self.assertEqual(form["subject_token_type"], "urn:databricks:params:oauth:token-type:personal-access-token")
        self.assertEqual(form["requested_token_type"], "urn:ietf:params:oauth:token-type:access_token")


class RateLimit(unittest.TestCase):
    def test_counts_its_own_runs_of_the_last_24_hours(self):
        now = 1_800_000_000.0
        _, _, w, _ = run(now=now)
        self.assertEqual(w.list_runs_kwargs["job_id"], 42)
        self.assertEqual(w.list_runs_kwargs["start_time_from"], int((now - 86400) * 1000))

    def test_1200_runs_including_this_one_is_allowed_1201_is_not(self):
        code, _, _, post = run(w=FakeW(run_count=1200))
        self.assertEqual(code, 0)
        code, out, _, post = run(w=FakeW(run_count=1201))
        self.assertEqual(code, 1)
        self.assertEqual(post.requests, [])
        self.assertIn("rate_limited", out)

    def test_the_ceiling_is_a_runaway_brake_of_24_times_the_max_per_user(self):
        # 24 fires a day x the admin's maxPerUser ceiling of 50 (design 14.6); not a product limit
        self.assertEqual(load_bridge().BRIDGE_MAX_FIRES_PER_DAY, 24 * 50)


class NoLeaks(unittest.TestCase):
    def assert_clean(self, out):
        for secret in (RUNTIME_TOKEN, EXCHANGED_TOKEN, "Bearer", "Authorization"):
            self.assertNotIn(secret, out)

    def test_no_token_on_any_path(self):
        cases = [
            FakePost(),
            FakePost(fire=(500, ("boom " + EXCHANGED_TOKEN).encode())),
            FakePost(exchange=(400, ("bad " + RUNTIME_TOKEN).encode())),
            FakePost(exchange=(200, b"{}")),
        ]
        for post in cases:
            _, out, _, _ = run(post=post)
            self.assert_clean(out)

    def test_never_runs_code_it_receives(self):
        src = BRIDGE_PATH.read_text(encoding="utf-8")
        for needle in ("subprocess", "os.system", "pickle", "__import__", "importlib", "marshal", "shell=True"):
            self.assertNotIn(needle, src, needle)
        # builtins that run text (re.compile is not one of them)
        self.assertIsNone(re.search(r"(?<![\w.])(eval|exec|compile)\(", src))
        hostile = b'{"started": 1, "code": "__import__(\'os\').system(\'echo pwned\')", "access_token": "x"}'
        code, out, _, _ = run(post=FakePost(fire=(202, hostile)))
        self.assertEqual(code, 0)
        self.assertNotIn("pwned", out)

    def test_the_script_has_no_print_of_a_token_variable(self):
        src = BRIDGE_PATH.read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"print\([^)]*(token|authorization)", src, re.I))


class ExitCode(unittest.TestCase):
    def test_a_successful_run_returns_instead_of_exiting(self):
        # serverless runs a script task inside IPython, where sys.exit(0) ends the run as FAILED ("SystemExit: 0"); only a failure may exit
        src = BRIDGE_PATH.read_text(encoding="utf-8")
        tail = src[src.index('if __name__ == "__main__":'):]
        self.assertRegex(tail, r"code = main\(\)\n    if code:\n        sys\.exit\(code\)")
        self.assertNotRegex(tail, r"sys\.exit\(main\(\)\)")


class Shape(unittest.TestCase):
    def test_small_and_standalone(self):
        src = BRIDGE_PATH.read_text(encoding="utf-8")
        self.assertLess(len(src.splitlines()), 240)
        self.assertNotIn("all-apis", src.replace("never all-apis", "").replace("'all-apis'", "").replace('"all-apis"', ""))
        self.assertIn("@@APP_NAME@@", src)
        self.assertTrue(re.search(r"^SCRIPT_VERSION = \d+$", src, re.M))


if __name__ == "__main__":
    unittest.main()
