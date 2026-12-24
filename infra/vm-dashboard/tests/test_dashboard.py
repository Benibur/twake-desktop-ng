"""Unit tests of the VM dashboard: request validation, authorisation, CSRF and rate limits of the web part, strict
re-validation, command whitelist and secret scrubbing of the runner. Never reaches a VM nor Docker.
Usage: python3 -I -m unittest discover -s infra/vm-dashboard/tests   (bin/test tools)
The web server listens on 127.0.0.1:8292 during the test (ben's port range, see CLAUDE.md)."""
import http.client
import importlib.util
import json
import os
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
DASH = os.path.dirname(HERE)
TMP = tempfile.mkdtemp(prefix="vmdash-test-")
os.environ.update(VMDASH_STATUS=os.path.join(TMP, "status"), VMDASH_SPOOL=os.path.join(TMP, "spool"),
                  VMDASH_ADMINS="ben", VMDASH_BIND="127.0.0.1", VMDASH_PORT="8292",
                  TDESK_VMDASH_STATE=os.path.join(TMP, "state"))
os.makedirs(os.path.join(TMP, "status", "shots"))
os.makedirs(os.path.join(TMP, "spool"))


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


server = load("vmdash_server", os.path.join(DASH, "web", "server.py"))
runner = load("vmdash_runner", os.path.join(DASH, "runner.py"))
PORT = 8292


class WebTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = server.ThreadingHTTPServer(("127.0.0.1", PORT), server.Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        with open(os.path.join(TMP, "status", "status.json"), "w") as f:
            json.dump({"generated_at": int(time.time()), "vms": {}}, f)
        with open(os.path.join(TMP, "status", "shots", "fedora.png"), "wb") as f:
            f.write(b"\x89PNG fake")

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def setUp(self):
        server._rate.clear()
        for n in os.listdir(server.SPOOL):
            os.unlink(os.path.join(server.SPOOL, n))

    def req(self, method, path, body=None, user="ben", headers=None):
        c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=5)
        h = {}
        if user:
            h["Remote-User"] = user
        if body is not None:
            body = json.dumps(body) if not isinstance(body, (bytes, str)) else body
            h.update({"Content-Type": "application/json", "X-Requested-With": "vmdash"})
        h.update(headers or {})
        h = {k: v for k, v in h.items() if v is not None}
        c.request(method, path, body=body, headers=h)
        r = c.getresponse()
        data = r.read()
        c.close()
        return r.status, data, r

    def post(self, body, **kw):
        return self.req("POST", "/api/action", body, **kw)

    def spool(self):
        return sorted(n for n in os.listdir(server.SPOOL) if n.endswith(".json"))

    def test_unauthenticated_is_refused(self):
        self.assertEqual(self.req("GET", "/", user=None)[0], 401)
        self.assertEqual(self.req("GET", "/api/status", user=None)[0], 401)
        self.assertEqual(self.post({"vm": "fedora", "action": "screenshot"}, user=None)[0], 401)
        self.assertEqual(self.req("GET", "/", user="bad user!")[0], 401)

    def test_static_and_security_headers(self):
        st, body, r = self.req("GET", "/")
        self.assertEqual(st, 200)
        self.assertIn(b"VM Twake Desktop", body)
        self.assertIn("frame-ancestors 'none'", r.getheader("Content-Security-Policy"))
        self.assertEqual(r.getheader("Cache-Control"), "no-store")
        self.assertEqual(self.req("GET", "/app.js")[0], 200)
        self.assertEqual(self.req("GET", "/server.py")[0], 404)
        self.assertEqual(self.req("GET", "/actions.json")[0], 404)

    def test_status_says_who_may_act(self):
        st, body, _ = self.req("GET", "/api/status")
        d = json.loads(body)
        self.assertEqual(d["me"], {"user": "ben", "can_act": True})
        self.assertIn("deploy", d["spec"]["actions"])
        d = json.loads(self.req("GET", "/api/status", user="zz-test")[1])
        self.assertFalse(d["me"]["can_act"])

    def test_screenshots_fixed_names_only(self):
        st, body, r = self.req("GET", "/shots/fedora.png")
        self.assertEqual((st, r.getheader("Content-Type")), (200, "image/png"))
        self.assertEqual(self.req("GET", "/shots/ubuntu.png")[0], 404)  # none yet
        for p in ("/shots/../status.json", "/shots/fedora.png/../x", "/shots/%2e%2e/status.json", "/shots/macos.png"):
            self.assertEqual(self.req("GET", p)[0], 404, p)

    def test_non_admin_cannot_act(self):
        st, body, _ = self.post({"vm": "fedora", "action": "screenshot"}, user="zz-test")
        self.assertEqual(st, 403)
        self.assertEqual(self.spool(), [])

    def test_csrf_guards(self):
        self.assertEqual(self.post({"vm": "fedora", "action": "screenshot"}, headers={"X-Requested-With": None})[0], 403)
        self.assertEqual(self.post({"vm": "fedora", "action": "screenshot"}, headers={"Origin": "https://evil.example"})[0], 403)
        self.assertEqual(self.post({"vm": "fedora", "action": "screenshot"}, headers={"Content-Type": "text/plain"})[0], 415)
        st, _, _ = self.post({"vm": "fedora", "action": "screenshot"}, headers={"Origin": "https://vms.tdesk.dev.sonadresse.com"})
        self.assertEqual(st, 202)

    def test_strict_validation(self):
        bad = [{"vm": "fedora"}, {"vm": "macos", "action": "screenshot"}, {"vm": "fedora", "action": "rm -rf /"},
               {"vm": "fedora", "action": "unlock"}, {"vm": "fedora", "action": "start"},
               {"vm": "fedora", "action": "stop", "force": "yes"}, {"vm": "fedora", "action": "stop", "cmd": "x"},
               {"vm": "fedora", "action": "stop", "user": "ben"}, ["fedora", "stop"], "x"]
        for b in bad:
            self.assertEqual(self.post(b)[0], 400, b)
        self.assertEqual(self.post("{not json")[0], 400)
        self.assertEqual(self.post({"vm": "fedora", "action": "screenshot", "force": False, "pad": "x" * 600})[0], 413)
        self.assertEqual(self.spool(), [])

    def test_valid_request_is_spooled_with_the_authelia_user(self):
        st, body, _ = self.post({"vm": "windows", "action": "unlock", "force": True})
        self.assertEqual(st, 202)
        rid = json.loads(body)["id"]
        self.assertEqual(self.spool(), [f"{rid}.json"])
        with open(os.path.join(server.SPOOL, f"{rid}.json")) as f:
            d = json.load(f)
        self.assertEqual({k: d[k] for k in ("vm", "action", "force", "user")},
                         {"vm": "windows", "action": "unlock", "force": True, "user": "ben"})
        self.assertIsNone(runner.Dashboard.validate(None, d))  # the runner accepts what the web part writes

    def test_rate_limit_and_spool_cap(self):
        codes = [self.post({"vm": "fedora", "action": "screenshot"})[0] for _ in range(server.SPOOL_MAX)]
        self.assertEqual(codes, [202] * server.SPOOL_MAX)
        self.assertEqual(self.post({"vm": "fedora", "action": "screenshot"})[0], 503)  # runner not consuming
        for n in os.listdir(server.SPOOL):
            os.unlink(os.path.join(server.SPOOL, n))
        codes = [self.post({"vm": "fedora", "action": "screenshot"})[0] for _ in range(server.RATE_MAX - server.SPOOL_MAX)]
        self.assertEqual(set(codes), {202})
        self.assertEqual(self.post({"vm": "fedora", "action": "screenshot"})[0], 429)


class RunnerTest(unittest.TestCase):
    def setUp(self):
        self.d = runner.Dashboard()
        self.spool = os.path.join(runner.STATE, "spool")

    def test_every_action_has_a_fixed_command(self):
        for action, spec in runner.SPEC["actions"].items():
            for vm in spec["vms"]:
                for force in (False, True):
                    steps = runner.commands(vm, action, force)
                    self.assertTrue(steps, (vm, action))
                    for s in steps:
                        argv = s[0] if isinstance(s, tuple) else s
                        self.assertTrue(all(isinstance(x, str) for x in argv))
                        self.assertNotIn("start", argv[1:2] if argv[0] == "bin/vm" else [], "never bin/vm start")
                        if argv[0].startswith(("bin/", "tests/", "infra/")):
                            self.assertTrue(os.path.exists(os.path.join(runner.REPO, argv[0])), argv[0])

    def test_runner_revalidates(self):
        ok = {"id": f"{time.time_ns()}-0123abcd", "vm": "fedora", "action": "stop", "force": False, "user": "ben", "at": 1}
        self.assertIsNone(self.d.validate(ok))
        for k, v in [("vm", "macos"), ("action", "start"), ("action", "unlock"), ("force", 1), ("user", "a b"),
                     ("id", "../../x"), ("extra", "1")]:
            self.assertIsNotNone(self.d.validate(dict(ok, **{k: v})), (k, v))

    def test_take_spool_refuses_garbage_and_queues_valid(self):
        with open(os.path.join(self.spool, "1-bad.json"), "w") as f:
            f.write("{garbage")
        good = {"id": f"{time.time_ns()}-0123abcd", "vm": "fedora", "action": "screenshot", "force": False, "user": "ben", "at": 1}
        with open(os.path.join(self.spool, f"{good['id']}.json"), "w") as f:
            json.dump(good, f)
        self.d.take_spool()
        self.assertEqual(os.listdir(self.spool), [])
        states = {a["id"]: a["state"] for a in self.d.actions}
        self.assertEqual(states[good["id"]], "queued")
        self.assertIn("refused", states.values())
        self.assertEqual(self.d.queues["fedora"].get_nowait()["id"], good["id"])
        with open(os.path.join(runner.STATE, "logs", "audit.log")) as f:
            self.assertIn(f"user=ben vm=fedora action=screenshot force=False id={good['id']} accepted", f.read())

    def test_scrub_hides_secrets(self):
        jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"
        text = (f"token: {jwt}\npassword=Sup3rSecretValue\nAuthorization: Bearer abcdefghijklmnop\n"
                f'"refresh_token":"{"x" * 48}"\nTDESK_UPDATES_TOKEN=0123456789abcdef0123\nghp_{"a" * 36}\nok line 26.1224.741')
        s = runner.scrub(text)
        for secret in (jwt, "Sup3rSecretValue", "abcdefghijklmnop", "x" * 48, "0123456789abcdef0123", "a" * 36):
            self.assertNotIn(secret, s)
        self.assertIn("ok line 26.1224.741", s)

    def test_probe_output_whitelisted(self):
        kv = runner.parse_kv("version=26.1224.741\nevil=1\napp=1\nservice=active; rm -rf /\noffline=0\n",
                             {"version", "app", "service", "offline"})
        self.assertEqual(kv, {"version": "26.1224.741", "app": "1", "service": "active rm -rf ", "offline": "0"})


if __name__ == "__main__":
    unittest.main()
