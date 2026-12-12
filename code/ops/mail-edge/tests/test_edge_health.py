"""Tests for edge-health's container escalation, with and without hostctl's reboot rule.

Runs anywhere with Python 3 (no root needed): the host functions are replaced,
the reboot and the restart are recorded instead of run, and the reboot rule
(`hostctl reboot-gate` of the base role) is a small Python command.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import os
import shutil
import sys
import tempfile
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(ROOT, "container", "lib"))

import edge_alerts  # noqa: E402
import edge_host  # noqa: E402


def load(name: str, path: str):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


HEALTH = load("edge_health", os.path.join(ROOT, "bin", "edge-health"))
REAL_SUBPROCESS = __import__("subprocess")


def gate(exit_code: int, line: str) -> list[str]:
    """A stand-in for `hostctl reboot-gate`: prints the reason, exits 0 (may reboot) or 1."""
    return [sys.executable, "-c", f"print({line!r}); raise SystemExit({exit_code})"]


class HealthTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="edge-health-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.alerts = os.path.join(self.tmp, "alerts")
        os.makedirs(self.alerts)
        self.healthy = False
        self.now = 1_900_000_000
        self.reboots: list = []
        self.restarts: list = []
        self.gate_calls: list = []

        saved = {name: getattr(edge_host, name) for name in
                 ("container_running", "container_healthy", "now", "systemctl", "STATE")}
        self.addCleanup(lambda: [setattr(edge_host, k, v) for k, v in saved.items()])
        edge_host.container_running = lambda: True
        edge_host.container_healthy = lambda: self.healthy
        edge_host.now = lambda: self.now
        edge_host.systemctl = lambda *args, **kw: self.restarts.append(args)
        edge_host.STATE = self.tmp

        real_raise, real_clear = edge_alerts.raise_alert, edge_alerts.clear_alert
        HEALTH.edge_alerts = types.SimpleNamespace(
            raise_alert=lambda key, text, severity="warning": real_raise(key, text, severity, base=self.alerts),
            clear_alert=lambda key: real_clear(key, base=self.alerts))
        self.addCleanup(setattr, HEALTH, "edge_alerts", edge_alerts)

        def run(args, **kw):
            if args == ["systemctl", "reboot"]:
                self.reboots.append(args)
                return None
            self.gate_calls.append(args)
            return REAL_SUBPROCESS.run(args, **kw)
        HEALTH.subprocess = types.SimpleNamespace(run=run, TimeoutExpired=REAL_SUBPROCESS.TimeoutExpired)
        self.addCleanup(setattr, HEALTH, "subprocess", REAL_SUBPROCESS)
        self.addCleanup(setattr, HEALTH, "GATE", HEALTH.GATE)
        HEALTH.GATE = [os.path.join(self.tmp, "no-hostctl-here"), "reboot-gate"]

    def check(self, state: dict, unhealthy_minutes: int) -> dict:
        state.setdefault("unhealthy_since", self.now - unhealthy_minutes * 60)
        try:
            HEALTH.check_container(state, {})
        except SystemExit:
            pass
        return state

    def active(self) -> dict:
        return {a["key"]: a for a in edge_alerts.active_alerts(self.alerts)}


class WithoutHostctl(HealthTest):
    def test_the_reboot_is_as_before(self):
        state = self.check({}, 31)
        self.assertEqual(self.reboots, [["systemctl", "reboot"]])
        self.assertEqual(self.active()["health-reboot"]["text"],
                         "host rebooted by the health check: mail container failing for 31 min")
        self.assertEqual(self.gate_calls, [])
        self.assertEqual(state["last_reboot"], self.now)

    def test_at_most_one_reboot_in_six_hours(self):
        self.check({"last_reboot": self.now - 3600}, 31)
        self.assertEqual(self.reboots, [])
        self.assertEqual(len(self.restarts), 1)

    def test_before_thirty_minutes_only_a_restart(self):
        self.check({}, 11)
        self.assertEqual(self.reboots, [])
        self.assertEqual(len(self.restarts), 1)


class WithHostctlsRebootRule(HealthTest):
    def test_the_reboot_goes_ahead_when_the_rule_allows_it(self):
        HEALTH.GATE = gate(0, "the key release on main answered through the tunnel")
        self.check({}, 31)
        self.assertEqual(self.reboots, [["systemctl", "reboot"]])
        self.assertEqual(len(self.gate_calls), 1)
        text = self.active()["health-reboot"]["text"]
        self.assertIn("mail container failing for 31 min", text)
        self.assertIn("the key release on main answered through the tunnel", text)
        self.assertNotIn("health-reboot-withheld", self.active())

    def test_the_reboot_is_withheld_when_the_rule_says_no(self):
        HEALTH.GATE = gate(1, "the key release on main does not answer through the tunnel (OSError)")
        state = self.check({}, 31)
        self.assertEqual(self.reboots, [])
        self.assertNotIn("last_reboot", state)
        withheld = self.active()["health-reboot-withheld"]
        self.assertEqual(withheld["severity"], "critical")
        self.assertIn("does not answer through the tunnel", withheld["text"])
        self.assertIn("mail container failing for 31 min", withheld["text"])
        self.assertEqual(len(self.restarts), 1, "the mail-edge restarts go on")

    def test_a_withheld_reboot_is_retried_at_the_next_check(self):
        HEALTH.GATE = gate(1, "the key release on main does not answer through the tunnel (OSError)")
        state = self.check({}, 31)
        HEALTH.GATE = gate(0, "the key release on main answered through the tunnel")
        self.now += 60
        self.check(state, 32)
        self.assertEqual(self.reboots, [["systemctl", "reboot"]])
        self.assertNotIn("health-reboot-withheld", self.active())
        self.assertIn("health-reboot", self.active())

    def test_a_rule_that_fails_to_answer_withholds(self):
        HEALTH.GATE = gate(2, "")
        self.check({}, 31)
        self.assertEqual(self.reboots, [])
        self.assertIn("hostctl reboot-gate exit 2", self.active()["health-reboot-withheld"]["text"])

    def test_a_healthy_container_clears_the_withheld_alert(self):
        HEALTH.GATE = gate(1, "no")
        state = self.check({}, 31)
        self.healthy = True
        self.check(state, 0)
        self.assertNotIn("health-reboot-withheld", self.active())
        self.assertNotIn("container", self.active())

    def test_the_six_hour_limit_holds_and_the_rule_is_not_asked(self):
        HEALTH.GATE = gate(0, "yes")
        self.check({"last_reboot": self.now - 3600}, 31)
        self.assertEqual(self.reboots, [])
        self.assertEqual(self.gate_calls, [])


if __name__ == "__main__":
    unittest.main()
