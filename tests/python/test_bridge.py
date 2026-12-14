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
    def __init__(self, scopes=None, run_count=1, url=APP_URL, client_id="app-client-id"):
        self.calls = []
        self.run_count = run_count
        self.list_runs_kwargs = None
        self.config = types.SimpleNamespace(host="https://ws.example.com", authenticate=lambda: {"Authorization": "Bearer " + RUNTIME_TOKEN})
        self.app = {"oauth2_app_client_id": client_id, "url": url, "effective_user_api_scopes": list(SCOPES if scopes is None else scopes)}
        outer = self

        class Api:
            def do(self, method, path, **kw):
                outer.calls.append(("api", method, path))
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


class RateLimit(unittest.TestCase):
    def test_counts_its_own_runs_of_the_last_24_hours(self):
        now = 1_800_000_000.0
        _, _, w, _ = run(now=now)
        self.assertEqual(w.list_runs_kwargs["job_id"], 42)
        self.assertEqual(w.list_runs_kwargs["start_time_from"], int((now - 86400) * 1000))

    def test_48_runs_including_this_one_is_allowed_49_is_not(self):
        code, _, _, post = run(w=FakeW(run_count=48))
        self.assertEqual(code, 0)
        code, out, _, post = run(w=FakeW(run_count=49))
        self.assertEqual(code, 1)
        self.assertEqual(post.requests, [])
        self.assertIn("rate_limited", out)

    def test_the_ceiling_is_a_48_constant(self):
        self.assertEqual(load_bridge().BRIDGE_MAX_FIRES_PER_DAY, 48)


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
        self.assertLess(len(src.splitlines()), 160)
        self.assertNotIn("all-apis", src.replace("never all-apis", "").replace("'all-apis'", "").replace('"all-apis"', ""))
        self.assertIn("@@APP_NAME@@", src)
        self.assertTrue(re.search(r"^SCRIPT_VERSION = \d+$", src, re.M))


if __name__ == "__main__":
    unittest.main()
