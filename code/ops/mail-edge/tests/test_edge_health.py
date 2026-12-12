"""Tests for edge-health's container escalation, with and without the relay host mark.

Runs anywhere with Python 3 (no root needed): the host functions are replaced,
the reboot and the restart are recorded instead of run, and the key release
(Tang's /adv on the main server) is a small local HTTP server.
"""

from __future__ import annotations

import http.server
import importlib.machinery
import importlib.util
import json
import os
import shutil
import sys
import tempfile
import threading
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(ROOT, "container", "lib"))

import edge_alerts  # noqa: E402
import edge_host  # noqa: E402
from edge_config import Config  # noqa: E402


def load(name: str, path: str):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


HEALTH = load("edge_health", os.path.join(ROOT, "bin", "edge-health"))
CONFIG_CLI = load("edge_config_cli_health", os.path.join(ROOT, "bin", "edge-config"))


class KeyRelease(http.server.BaseHTTPRequestHandler):
    mode = "ok"  # ok | garbage
    requests: list = []

    def do_GET(self):
        KeyRelease.requests.append(self.path)
        if KeyRelease.mode == "ok" and self.path == "/adv":
            body = json.dumps({"payload": "eyJrZXlzIjpbXX0", "protected": "e30", "signature": "c2ln"}).encode()
        else:
            body = b"<html>not tang</html>"
        self.send_response(200)
        self.send_header("Content-Type", "application/jose+json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class HealthTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="edge-health-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.alerts = os.path.join(self.tmp, "alerts")
        os.makedirs(self.alerts)
        self.mark = os.path.join(self.tmp, "relay-host")
        self.role = "sender"
        self.healthy = False
        self.now = 1_900_000_000
        self.reboots: list = []
        self.restarts: list = []

        saved = {name: getattr(edge_host, name) for name in
                 ("container_running", "container_healthy", "now", "role", "systemctl", "STATE", "RELAY_HOST_FILE")}
        self.addCleanup(lambda: [setattr(edge_host, k, v) for k, v in saved.items()])
        edge_host.container_running = lambda: True
        edge_host.container_healthy = lambda: self.healthy
        edge_host.now = lambda: self.now
        edge_host.role = lambda: self.role
        edge_host.systemctl = lambda *args, **kw: self.restarts.append(args)
        edge_host.STATE = self.tmp
        edge_host.RELAY_HOST_FILE = self.mark

        real_raise, real_clear = edge_alerts.raise_alert, edge_alerts.clear_alert
        HEALTH.edge_alerts = types.SimpleNamespace(
            raise_alert=lambda key, text, severity="warning": real_raise(key, text, severity, base=self.alerts),
            clear_alert=lambda key: real_clear(key, base=self.alerts))
        self.addCleanup(setattr, HEALTH, "edge_alerts", edge_alerts)
        HEALTH.subprocess = types.SimpleNamespace(run=lambda args, **kw: self.reboots.append(args))
        self.addCleanup(setattr, HEALTH, "subprocess", __import__("subprocess"))

        KeyRelease.mode, KeyRelease.requests = "ok", []
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), KeyRelease)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.stop_key_release)
        self.cfg = Config({"RELAY_KEY_RELEASE_URL": f"http://127.0.0.1:{self.server.server_address[1]}"})

    def stop_key_release(self):
        try:
            self.server.shutdown()
            self.server.server_close()
        except OSError:
            pass

    def set_mark(self):
        with open(self.mark, "w") as fh:
            fh.write("yes\n")

    def check(self, state: dict, unhealthy_minutes: int) -> dict:
        state.setdefault("unhealthy_since", self.now - unhealthy_minutes * 60)
        try:
            HEALTH.check_container(state, {}, self.cfg)
        except SystemExit:
            pass
        return state

    def active(self) -> dict:
        return {a["key"]: a for a in edge_alerts.active_alerts(self.alerts)}


class WithoutTheMark(HealthTest):
    def test_the_reboot_is_as_today_and_the_key_release_is_not_asked(self):
        state = self.check({}, 31)
        self.assertEqual(self.reboots, [["systemctl", "reboot"]])
        self.assertIn("health-reboot", self.active())
        self.assertIn("mail container failing for 31 min", self.active()["health-reboot"]["text"])
        self.assertEqual(KeyRelease.requests, [])
        self.assertEqual(state["last_reboot"], self.now)

    def test_intake_ignores_a_mark_file(self):
        self.role = "intake"
        self.set_mark()
        self.stop_key_release()
        self.check({}, 31)
        self.assertEqual(self.reboots, [["systemctl", "reboot"]])
        self.assertEqual(KeyRelease.requests, [])

    def test_at_most_one_reboot_in_six_hours(self):
        self.check({"last_reboot": self.now - 3600}, 31)
        self.assertEqual(self.reboots, [])
        self.assertEqual(len(self.restarts), 1)

    def test_before_thirty_minutes_only_a_restart(self):
        self.check({}, 11)
        self.assertEqual(self.reboots, [])
        self.assertEqual(len(self.restarts), 1)


class OnTheRelayHost(HealthTest):
    def setUp(self):
        super().setUp()
        self.set_mark()

    def test_the_reboot_goes_ahead_when_the_key_release_answers(self):
        self.check({}, 31)
        self.assertEqual(self.reboots, [["systemctl", "reboot"]])
        self.assertEqual(KeyRelease.requests, ["/adv"])
        text = self.active()["health-reboot"]["text"]
        self.assertIn("mail container failing for 31 min", text)
        self.assertIn("the key release answered", text)
        self.assertNotIn("health-reboot-withheld", self.active())

    def test_the_reboot_is_withheld_when_the_key_release_does_not_answer(self):
        self.stop_key_release()
        state = self.check({}, 31)
        self.assertEqual(self.reboots, [])
        self.assertNotIn("last_reboot", state)
        withheld = self.active()["health-reboot-withheld"]
        self.assertEqual(withheld["severity"], "critical")
        self.assertIn("does not answer through the tunnel", withheld["text"])
        self.assertIn("mail container failing for 31 min", withheld["text"])
        self.assertEqual(len(self.restarts), 1, "the mail-edge restarts go on")

    def test_a_withheld_reboot_is_retried_at_the_next_check(self):
        self.stop_key_release()
        state = self.check({}, 31)
        self.assertEqual(self.reboots, [])
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), KeyRelease)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.cfg = Config({"RELAY_KEY_RELEASE_URL": f"http://127.0.0.1:{self.server.server_address[1]}"})
        self.now += 60
        self.check(state, 32)
        self.assertEqual(self.reboots, [["systemctl", "reboot"]])
        self.assertNotIn("health-reboot-withheld", self.active())
        self.assertIn("health-reboot", self.active())

    def test_an_answer_that_is_not_the_key_release_withholds(self):
        KeyRelease.mode = "garbage"
        self.check({}, 31)
        self.assertEqual(self.reboots, [])
        self.assertIn("health-reboot-withheld", self.active())

    def test_a_missing_url_withholds_and_says_so(self):
        self.cfg = Config({})
        self.check({}, 31)
        self.assertEqual(self.reboots, [])
        self.assertIn("RELAY_KEY_RELEASE_URL is not set", self.active()["health-reboot-withheld"]["text"])

    def test_a_healthy_container_clears_the_withheld_alert(self):
        self.stop_key_release()
        state = self.check({}, 31)
        self.healthy = True
        self.check(state, 0)
        self.assertNotIn("health-reboot-withheld", self.active())
        self.assertNotIn("container", self.active())

    def test_the_six_hour_limit_holds_on_the_relay_host_too(self):
        self.check({"last_reboot": self.now - 3600}, 31)
        self.assertEqual(self.reboots, [])
        self.assertEqual(KeyRelease.requests, [])


class KeyReleaseUrl(unittest.TestCase):
    def errors(self, url: str) -> list[str]:
        errors: list[str] = []
        CONFIG_CLI.check_key_release_url(url, errors)
        return errors

    def test_a_private_tunnel_address_passes(self):
        self.assertEqual(self.errors("http://10.77.0.1:7500"), [])
        self.assertEqual(self.errors("http://192.168.77.1:7500/"), [])

    def test_anything_else_is_refused(self):
        for url in ("https://10.77.0.1:7500", "http://85.215.199.236:7500", "http://127.0.0.1:7500",
                    "http://main.example.com:7500", "http://10.77.0.1", "http://10.77.0.1:70000",
                    "http://10.77.0.1:7500/adv?x=1"):
            self.assertTrue(self.errors(url), url)


if __name__ == "__main__":
    unittest.main()
