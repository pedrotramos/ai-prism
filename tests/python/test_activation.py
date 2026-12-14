"""activation.py contract (design-schedules-jobs.md 5.4, 6.4, 14.2): run with `python3 -I tests/python/test_activation.py`.

The activation and deactivation notebooks are thin: everything they do lives in bundle/schedules/activation.py, run by the
user with the user's own credential. Here the workspace client and the app are fakes.
"""
import importlib.util
import json
import pathlib
import re
import tempfile
import types
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
DIR = ROOT / "bundle" / "schedules"
EMAIL = "ana@example.com"
SP = "sp-app-id-1234"
RUNTIME_TOKEN = "runtime-token-" + "R" * 12
EXCHANGED = "exchanged-token-" + "E" * 12
APP_TAGS = {"ai_prism_app": "ai-prism", "cost_center": "1234"}


def load(name):
    spec = importlib.util.spec_from_file_location(name + "_under_test", DIR / (name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class FakeW:
    """A workspace client that records every REST call and answers like the platform."""

    def __init__(self, existing_jobs=None, acl=None, register_state="active"):
        self.calls = []
        self.existing_jobs = existing_jobs or []
        self.created = None
        self.reset = None
        self.deleted = []
        self.acl_update = None
        self.register_state = register_state
        self.acl = acl
        self.config = types.SimpleNamespace(host="https://ws.example.com", authenticate=lambda: {"Authorization": "Bearer " + RUNTIME_TOKEN})
        outer = self

        class Api:
            def do(self, method, path, query=None, body=None, **kw):
                outer.calls.append((method, path, body))
                if path.startswith("/api/2.0/apps/"):
                    return {"oauth2_app_client_id": "cid", "url": "https://app.example.com", "service_principal_client_id": SP,
                            "effective_user_api_scopes": ["sql", "genie", "iam.current-user:read", "iam.access-control:read"]}
                if path == "/api/2.2/jobs/create":
                    outer.created = body
                    return {"job_id": 777}
                if path == "/api/2.2/jobs/reset":
                    outer.reset = body
                    return {}
                if path == "/api/2.2/jobs/delete":
                    outer.deleted.append(body["job_id"])
                    return {}
                if path == "/api/2.2/jobs/list":
                    return {"jobs": outer.existing_jobs}
                if path.startswith("/api/2.0/permissions/jobs/"):
                    if method == "GET":
                        return {"access_control_list": outer.acl if outer.acl is not None else [
                            {"user_name": EMAIL, "all_permissions": [{"permission_level": "IS_OWNER", "inherited": False}]},
                            {"service_principal_name": SP, "all_permissions": [{"permission_level": "CAN_MANAGE_RUN", "inherited": False}]},
                            {"group_name": "admins", "all_permissions": [{"permission_level": "CAN_MANAGE", "inherited": True}]},
                        ]}
                    outer.acl_update = body
                    return {}
                if path == "/api/2.0/workspace/delete":
                    outer.deleted.append(body["path"])
                    return {}
                raise AssertionError("unexpected call " + method + " " + path)

        self.api_client = Api()


class FakeApp:
    def __init__(self, state="active"):
        self.requests = []
        self.state = state

    def __call__(self, method, url, headers, body):
        self.requests.append({"method": method, "url": url, "headers": dict(headers), "body": body})
        if method == "GET":
            return 200, {"state": "none", "jobTags": APP_TAGS, "minVersion": 1, "appName": "ai-prism"}
        if method == "POST":
            return 200, {"state": self.state, **({"code": "sp_permission_too_broad"} if self.state == "broken" else {})}
        return 200, {"state": "none"}


def fake_exchange(w, app):
    return EXCHANGED


class Spec(unittest.TestCase):
    def setUp(self):
        self.a = load("activation")

    def spec(self, **kw):
        return self.a.job_spec(EMAIL, "ai-prism", 1, APP_TAGS, **kw)

    def test_the_job_carries_exactly_the_agreed_settings(self):
        s = self.spec()
        self.assertEqual(s["max_concurrent_runs"], 1)
        self.assertEqual(s["queue"], {"enabled": True})
        for key in ("schedule", "trigger", "continuous", "email_notifications", "webhook_notifications", "notification_settings", "run_as"):
            self.assertNotIn(key, s, key)
        self.assertEqual(len(s["tasks"]), 1)
        t = s["tasks"][0]
        self.assertEqual(t["max_retries"], 0)
        self.assertNotIn("email_notifications", t)
        self.assertTrue(t["spark_python_task"]["python_file"].startswith("/Users/" + EMAIL + "/.ai-prism/"))
        self.assertEqual(s["parameters"], [{"name": "dispatch_id", "default": ""}])
        params = t["spark_python_task"]["parameters"]
        self.assertIn("{{job.parameters.dispatch_id}}", params)
        self.assertIn("{{job.id}}", params)

    def test_the_three_tags_and_the_operators_tags_and_no_email(self):
        s = self.spec()
        tags = s["tags"]
        self.assertEqual(tags["ai_prism_kind"], "schedule_bridge")
        self.assertEqual(tags["ai_prism_app"], "ai-prism")
        self.assertEqual(tags["ai_prism_bridge_version"], "1")
        self.assertEqual(tags["cost_center"], "1234")
        self.assertNotIn(EMAIL, json.dumps(tags))

    def test_an_operator_tag_cannot_override_the_three(self):
        s = self.a.job_spec(EMAIL, "ai-prism", 3, {"ai_prism_kind": "x", "ai_prism_bridge_version": "9", "ai_prism_app": "ai-prism"})
        self.assertEqual(s["tags"]["ai_prism_kind"], "schedule_bridge")
        self.assertEqual(s["tags"]["ai_prism_bridge_version"], "3")

    def test_the_name_hides_nothing_and_asks_not_to_edit(self):
        self.assertEqual(self.spec()["name"], "AI Prism · agendamentos (não editar)")

    def test_an_email_that_could_escape_the_home_folder_is_refused(self):
        for bad in ("../x@y.z", "a/b@c.d", "", "a@b.c/../../e", "a b@c.d"):
            with self.assertRaises(ValueError, msg=bad):
                self.a.job_spec(bad, "ai-prism", 1, APP_TAGS)


class Render(unittest.TestCase):
    def setUp(self):
        self.a = load("activation")
        self.template = (DIR / "bridge.py").read_text(encoding="utf-8")

    def test_writes_the_constants_and_nothing_else_changes(self):
        out = self.a.render_bridge(self.template, "my-app", 4)
        self.assertIn('APP_NAME = "my-app"', out)
        self.assertIn("SCRIPT_VERSION = 4", out)
        self.assertNotIn("@@APP_NAME@@", out)
        self.assertEqual(len(out.splitlines()), len(self.template.splitlines()))

    def test_refuses_an_app_name_that_is_not_a_plain_name(self):
        for bad in ('x"; import os', "a b", "", "x" * 80):
            with self.assertRaises(ValueError, msg=bad):
                self.a.render_bridge(self.template, bad, 1)

    def test_refuses_a_template_without_the_placeholder(self):
        with self.assertRaises(ValueError):
            self.a.render_bridge("print('hi')\n", "my-app", 1)

    def test_load_app_name_reads_the_json_the_deploy_wrote(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            (p / "_app.json").write_text(json.dumps({"APP_NAME": "ai-prism"}))
            self.assertEqual(self.a.load_app_name(p), "ai-prism")
            (p / "_app.json").write_text(json.dumps({"APP_NAME": "a b"}))
            with self.assertRaises(ValueError):
                self.a.load_app_name(p)
            (p / "_app.json").unlink()
            with self.assertRaises(FileNotFoundError):
                self.a.load_app_name(p)


class AclReport(unittest.TestCase):
    def setUp(self):
        self.a = load("activation")

    def test_reports_the_sp_level_and_no_other_manager(self):
        r = self.a.acl_report(FakeW(), 777, SP, EMAIL)
        self.assertEqual(r, {"spLevel": "CAN_MANAGE_RUN", "otherManagers": []})

    def test_lists_other_non_inherited_managers_but_not_the_owner_or_inherited_admins(self):
        acl = [
            {"user_name": EMAIL, "all_permissions": [{"permission_level": "IS_OWNER", "inherited": False}]},
            {"service_principal_name": SP, "all_permissions": [{"permission_level": "CAN_MANAGE", "inherited": False}]},
            {"user_name": "bob@example.com", "all_permissions": [{"permission_level": "CAN_MANAGE", "inherited": False}]},
            {"group_name": "admins", "all_permissions": [{"permission_level": "CAN_MANAGE", "inherited": True}]},
        ]
        r = self.a.acl_report(FakeW(acl=acl), 777, SP, EMAIL)
        self.assertEqual(r["spLevel"], "CAN_MANAGE")
        self.assertEqual(r["otherManagers"], ["bob@example.com"])

    def test_a_missing_sp_reports_none(self):
        acl = [{"user_name": EMAIL, "all_permissions": [{"permission_level": "IS_OWNER", "inherited": False}]}]
        self.assertEqual(self.a.acl_report(FakeW(acl=acl), 777, SP, EMAIL)["spLevel"], "NONE")


class Activate(unittest.TestCase):
    def setUp(self):
        self.a = load("activation")
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.folder = self.root / "bundle"
        self.folder.mkdir()
        (self.folder / "bridge.py").write_text((DIR / "bridge.py").read_text(encoding="utf-8"), encoding="utf-8")
        (self.folder / "_app.json").write_text(json.dumps({"APP_NAME": "ai-prism"}))

    def tearDown(self):
        self.tmp.cleanup()

    def go(self, w=None, app=None, version=1):
        w = w or FakeW()
        app = app or FakeApp()
        lines = []
        state = self.a.activate(w, EMAIL, self.folder, fs_root=self.root / "ws", app_call=app, exchange=fake_exchange,
                                version=version, out=lines.append)
        return state, w, app, lines

    def test_writes_the_bridge_into_the_users_home_and_creates_the_job_there(self):
        state, w, _, _ = self.go()
        written = self.root / "ws" / "Users" / EMAIL / ".ai-prism" / "bridge.py"
        self.assertTrue(written.exists())
        self.assertIn('APP_NAME = "ai-prism"', written.read_text(encoding="utf-8"))
        self.assertEqual(w.created["tasks"][0]["spark_python_task"]["python_file"], "/Users/%s/.ai-prism/bridge.py" % EMAIL)
        self.assertEqual(state["state"], "active")

    def test_grants_the_app_sp_run_rights_and_nothing_more(self):
        _, w, _, _ = self.go()
        acl = w.acl_update["access_control_list"]
        self.assertEqual(acl, [{"service_principal_name": SP, "permission_level": "CAN_MANAGE_RUN"}])

    def test_registers_with_the_job_id_the_version_and_the_self_reported_acl(self):
        _, _, app, _ = self.go()
        post = [r for r in app.requests if r["method"] == "POST"][0]
        self.assertEqual(post["url"], "https://app.example.com/api/schedules/bridge")
        self.assertEqual(post["body"]["jobId"], 777)
        self.assertEqual(post["body"]["scriptVersion"], 1)
        self.assertEqual(post["body"]["acl"], {"spLevel": "CAN_MANAGE_RUN", "otherManagers": []})
        self.assertEqual(post["headers"]["Authorization"], "Bearer " + EXCHANGED)

    def test_uses_the_registration_tags_for_the_job(self):
        _, w, _, _ = self.go()
        self.assertEqual(w.created["tags"]["cost_center"], "1234")

    def test_prints_only_a_check_mark_and_never_a_token(self):
        _, _, _, lines = self.go()
        text = "\n".join(lines)
        self.assertIn("✓", text)
        for secret in (RUNTIME_TOKEN, EXCHANGED, "Bearer"):
            self.assertNotIn(secret, text)

    def test_a_second_activation_resets_the_existing_job_instead_of_creating_another(self):
        existing = [{"job_id": 555, "creator_user_name": EMAIL, "settings": {"name": "AI Prism · agendamentos (não editar)",
                     "tags": {"ai_prism_kind": "schedule_bridge", "ai_prism_app": "ai-prism"}}}]
        _, w, _, _ = self.go(w=FakeW(existing_jobs=existing))
        self.assertIsNone(w.created)
        self.assertEqual(w.reset["job_id"], 555)
        self.assertEqual(w.reset["new_settings"]["max_concurrent_runs"], 1)

    def test_somebody_elses_job_with_the_same_name_is_left_alone(self):
        existing = [{"job_id": 555, "creator_user_name": "eve@example.com", "settings": {"name": "AI Prism · agendamentos (não editar)",
                     "tags": {"ai_prism_kind": "schedule_bridge"}}}]
        _, w, _, _ = self.go(w=FakeW(existing_jobs=existing))
        self.assertIsNotNone(w.created)
        self.assertIsNone(w.reset)

    def test_a_refused_registration_raises_with_the_code_and_not_the_check_mark(self):
        lines = []
        with self.assertRaises(self.a.ActivationError) as cm:
            self.a.activate(FakeW(), EMAIL, self.folder, fs_root=self.root / "ws", app_call=FakeApp(state="broken"), exchange=fake_exchange,
                            version=1, out=lines.append)
        self.assertEqual(cm.exception.code, "sp_permission_too_broad")
        self.assertNotIn("✓", "\n".join(lines))

    def test_the_exchange_is_asked_for_the_apps_scopes_and_never_all_apis(self):
        seen = {}

        def exchange(w, app):
            seen["app"] = app
            return EXCHANGED

        self.a.activate(FakeW(), EMAIL, self.folder, fs_root=self.root / "ws", app_call=FakeApp(), exchange=exchange, version=1, out=lambda s: None)
        self.assertEqual(seen["app"]["effective_user_api_scopes"], ["sql", "genie", "iam.current-user:read", "iam.access-control:read"])
        self.assertNotIn("all-apis", json.dumps(seen["app"]))


class Deactivate(unittest.TestCase):
    def test_deletes_only_the_callers_bridge_and_its_script_then_unregisters(self):
        a = load("activation")
        existing = [
            {"job_id": 1, "creator_user_name": EMAIL, "settings": {"name": "AI Prism · agendamentos (não editar)", "tags": {"ai_prism_kind": "schedule_bridge", "ai_prism_app": "ai-prism"}}},
            {"job_id": 2, "creator_user_name": "eve@example.com", "settings": {"name": "AI Prism · agendamentos (não editar)", "tags": {"ai_prism_kind": "schedule_bridge", "ai_prism_app": "ai-prism"}}},
            {"job_id": 3, "creator_user_name": EMAIL, "settings": {"name": "my own job", "tags": {}}},
        ]
        w = FakeW(existing_jobs=existing)
        app = FakeApp()
        with tempfile.TemporaryDirectory() as d:
            folder = pathlib.Path(d)
            (folder / "_app.json").write_text(json.dumps({"APP_NAME": "ai-prism"}))
            lines = []
            a.deactivate(w, EMAIL, folder, app_call=app, exchange=fake_exchange, out=lines.append)
        self.assertEqual([x for x in w.deleted if isinstance(x, int)], [1])
        self.assertIn("/Users/%s/.ai-prism/bridge.py" % EMAIL, w.deleted)
        self.assertEqual([r["method"] for r in app.requests], ["DELETE"])
        self.assertEqual(app.requests[0]["url"], "https://app.example.com/api/schedules/bridge")
        self.assertNotIn(EXCHANGED, "\n".join(lines))


class DeactivateFailure(unittest.TestCase):
    """QA r1: an unregister that did not complete must never be reported as done."""

    def folder(self, d):
        folder = pathlib.Path(d)
        (folder / "_app.json").write_text(json.dumps({"APP_NAME": "ai-prism"}))
        return folder

    def test_non_2xx_unregister_is_not_reported_as_success(self):
        a = load("activation")
        for status in (302, 401, 403, 404, 500, 503):
            with tempfile.TemporaryDirectory() as d:
                lines = []
                with self.assertRaises(a.ActivationError) as cm:
                    a.deactivate(FakeW(existing_jobs=[]), EMAIL, self.folder(d), app_call=lambda m, u, h, b: (status, {}), exchange=fake_exchange, out=lines.append)
                self.assertEqual(cm.exception.code, "unregister_%d" % status)
                self.assertNotIn("✓", "\n".join(lines))

    def test_a_thrown_unregister_error_is_a_failure_too_and_never_leaks_the_token(self):
        a = load("activation")

        def boom(m, u, h, b):
            raise OSError("connect failed " + EXCHANGED)

        with tempfile.TemporaryDirectory() as d:
            lines = []
            with self.assertRaises(a.ActivationError) as cm:
                a.deactivate(FakeW(), EMAIL, self.folder(d), app_call=boom, exchange=fake_exchange, out=lines.append)
            self.assertEqual(cm.exception.code, "unregister_failed")
            self.assertNotIn(EXCHANGED, "\n".join(lines) + str(cm.exception))

    def test_a_failed_exchange_is_a_failure_too(self):
        a = load("activation")

        def no_exchange(w, app):
            raise RuntimeError("exchange_failed_400")

        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(a.ActivationError):
                a.deactivate(FakeW(), EMAIL, self.folder(d), app_call=FakeApp(), exchange=no_exchange, out=lambda s: None)

    def test_a_retry_after_the_job_and_script_are_gone_finishes(self):
        a = load("activation")
        w = FakeW(existing_jobs=[])
        orig = w.api_client.do

        def gone(method, path, **kw):
            if path == "/api/2.0/workspace/delete":
                raise RuntimeError("RESOURCE_DOES_NOT_EXIST: Path doesn't exist")
            return orig(method, path, **kw)

        w.api_client.do = gone
        with tempfile.TemporaryDirectory() as d:
            lines = []
            a.deactivate(w, EMAIL, self.folder(d), app_call=FakeApp(), exchange=fake_exchange, out=lines.append)
            self.assertIn("✓", "\n".join(lines))

    def test_the_failure_copy_exists_in_the_three_languages_and_says_it_did_not_finish(self):
        a = load("activation")
        for lang in ("pt", "en", "es"):
            self.assertIn("{code}", a.COPY[lang]["off_failed"])
        self.assertNotEqual(a.COPY["pt"]["off_failed"], a.COPY["pt"]["failed"])

    def test_the_deactivation_notebook_prints_the_deactivation_failure_not_the_activation_one(self):
        nb = json.loads((DIR / "deactivate.ipynb").read_text(encoding="utf-8"))
        code = "\n".join("".join(c["source"]) for c in nb["cells"] if c["cell_type"] == "code")
        self.assertIn('say("off_failed"', code)
        self.assertNotIn('say("failed"', code)


class Copy(unittest.TestCase):
    """Acceptance 6: what the user reads has no job, notebook or workflow, in pt, en or es."""

    FORBIDDEN = re.compile(r"\b(jobs?|notebooks?|workflows?|trabalhos?|flujos? de trabajo|cuadernos?)\b", re.I)

    def test_the_user_visible_strings_are_clean_in_the_three_languages(self):
        a = load("activation")
        for lang in ("pt", "en", "es"):
            for key, text in a.COPY[lang].items():
                self.assertIsNone(self.FORBIDDEN.search(text), "%s.%s: %s" % (lang, key, text))
        self.assertEqual(set(a.COPY["pt"]), set(a.COPY["en"]))
        self.assertEqual(set(a.COPY["pt"]), set(a.COPY["es"]))

    def test_the_notebooks_first_cell_and_last_output_are_clean_too(self):
        for name in ("activate", "deactivate"):
            nb = json.loads((DIR / (name + ".ipynb")).read_text(encoding="utf-8"))
            first = "".join(nb["cells"][0]["source"])
            self.assertEqual(nb["cells"][0]["cell_type"], "markdown")
            self.assertIsNone(Copy.FORBIDDEN.search(first), first)
            self.assertIn("Executar tudo", first)

    def test_the_notebooks_are_thin_and_compile(self):
        for name in ("activate", "deactivate"):
            nb = json.loads((DIR / (name + ".ipynb")).read_text(encoding="utf-8"))
            self.assertEqual(nb["nbformat"], 4)
            code = "\n".join("".join(c["source"]) for c in nb["cells"] if c["cell_type"] == "code")
            compile(code.replace("%pip", "#%pip"), name, "exec")
            self.assertNotIn("all-apis", code)
            self.assertIn("activation", code)


if __name__ == "__main__":
    unittest.main()
