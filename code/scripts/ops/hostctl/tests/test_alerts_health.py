import json
import unittest

from basehost import fresh, inventory, relay_inventory
from hostctl_lib import alerts, health, held, paths, reboot, state
from hostctl_lib.facts import REBOOT_REQUIRED
from hostctl_lib.system import Result

HOUR = 3600


def ready(name="pack1.b3ap.com", inv=None):
    h = fresh(name)
    h.files[alerts.CONFIG_FILE] = json.dumps({"user": "a@mailbox.example", "from": "a@mailbox.example",
                                              "to": "ops@elsewhere.example"}).encode()
    h.files[alerts.PASSWORD_FILE] = b"secret-of-this-host\n"
    h.answers[("nft", "list", "table", "inet", "hostctl")] = Result(0, "table inet hostctl {}")
    inv = inv or inventory()
    return h, inv, inv.host(name)


def subjects(h):
    return [s["message"]["subject"] for s in h.sent]


class AlertTest(unittest.TestCase):
    def test_on_change_repeated_every_6_hours_then_one_recovered(self):
        h, inv, me = ready()
        cur = {"disk-space": ("warning", "disk /: 4.0 GiB free (9%)")}
        alerts.process(h, inv, me, cur, h.clock)
        alerts.process(h, inv, me, cur, h.clock + 60)
        alerts.process(h, inv, me, cur, h.clock + 5 * HOUR)
        self.assertEqual(len(h.sent), 1)
        alerts.process(h, inv, me, cur, h.clock + 6 * HOUR)
        self.assertEqual(len(h.sent), 2)
        alerts.process(h, inv, me, {}, h.clock + 7 * HOUR)
        alerts.process(h, inv, me, {}, h.clock + 8 * HOUR)
        self.assertEqual(subjects(h), ["[hostctl pack1] warning: disk-space"] * 2 + ["[hostctl pack1] recovered: disk-space recovered"])
        self.assertIn("RECOVERED disk-space (was: disk /: 4.0 GiB free (9%))", h.sent[2]["message"]["body"])

    def test_worse_is_sent_at_once(self):
        h, inv, me = ready()
        alerts.process(h, inv, me, {"memory": ("warning", "20% of memory available")}, h.clock)
        alerts.process(h, inv, me, {"memory": ("critical", "8% of memory available")}, h.clock + 60)
        self.assertEqual(subjects(h)[-1], "[hostctl pack1] critical: memory")

    def test_a_failed_send_is_retried_after_5_minutes_and_nothing_is_lost(self):
        h, inv, me = ready()
        h.send_result = Result(1, "the provider answered 535\n")
        cur = {"firewall": ("critical", "the firewall table inet hostctl is not loaded")}
        alerts.process(h, inv, me, cur, h.clock)
        alerts.process(h, inv, me, cur, h.clock + 60)
        self.assertEqual(len(h.sent), 1)
        self.assertIn("alert mail could not be sent (the provider answered 535); tried again in 5 minutes", h.lines)
        h.send_result = Result(0)
        alerts.process(h, inv, me, cur, h.clock + 301)
        self.assertEqual(len(h.sent), 2)
        alerts.process(h, inv, me, cur, h.clock + 400)
        self.assertEqual(len(h.sent), 2)

    def test_info_is_sent_once(self):
        h, inv, me = ready()
        cur = {"held-libpq5-18.8": ("info", "held package libpq5: 18.8 is available")}
        for t in (0, 60, 7 * HOUR, 30 * HOUR):
            alerts.process(h, inv, me, cur, h.clock + t)
        self.assertEqual(subjects(h), ["[hostctl pack1] info: held-libpq5-18.8"])

    def test_the_password_goes_on_stdin_of_the_alert_user_only(self):
        h, inv, me = ready()
        alerts.event(h, inv, me, "warning", "reboot", "x")
        s = h.sent[0]
        self.assertEqual(s["user"], "hostctl-alert")
        self.assertEqual(s["argv"][:2], ["/usr/bin/python3", "-I"])
        self.assertTrue(s["argv"][2].endswith("alert_send.py"))
        self.assertEqual(s["message"]["password"], "secret-of-this-host")
        self.assertEqual((s["message"]["smtp_host"], s["message"]["smtp_port"], s["message"]["tls"]),
                         ("smtp.mailbox.example", 465, "implicit"))
        self.assertNotIn("secret-of-this-host", "\n".join(h.lines))

    def test_two_different_passwords_stop(self):
        h, inv, me = ready()
        h.replies = ["a@mailbox.example", "", "ops@elsewhere.example", "one", "two"]
        self.assertIsNone(alerts.ask_answers(h, inv, me))


class RebootTest(unittest.TestCase):
    def test_nothing_without_a_pending_reboot(self):
        h, inv, me = ready()
        self.assertEqual(reboot.reboot_if_required(h, inv, me), 0)
        self.assertEqual(h.changes, [])

    def test_a_base_host_reboots_with_an_alert_first(self):
        h, inv, me = ready()
        h.files[REBOOT_REQUIRED] = b""
        h.files[reboot.PKGS_FILE] = b"linux-image-7.0.0-29-generic\n"
        self.assertEqual(reboot.reboot_if_required(h, inv, me), 0)
        self.assertIn(("run", ("systemctl", "reboot")), h.changes)
        self.assertIn("updates need a reboot (linux-image-7.0.0-29-generic)", h.sent[0]["message"]["body"])
        h.changes.clear()
        h.clock += 5 * HOUR
        reboot.reboot_if_required(h, inv, me)
        self.assertEqual(h.changes, [])  # at most once in 6 hours

    def test_the_relay_host_reboots_only_when_the_key_release_answers(self):
        h, inv, me = ready("out1.b3ap.com", relay_inventory())
        h.files[REBOOT_REQUIRED] = b""
        self.assertEqual(reboot.reboot_if_required(h, inv, me), 1)
        self.assertNotIn(("run", ("systemctl", "reboot")), h.changes)
        self.assertIn("does not answer through the tunnel", reboot.withheld(h)["reason"])
        cur = health.conditions(h, inv, me, {})
        self.assertEqual(cur["reboot-withheld"][0], "critical")
        # the health check tries again after 30 minutes; now the key release answers
        h.clock += 1700
        self.assertFalse(reboot.retry_due(h))
        h.clock += 200
        self.assertTrue(reboot.retry_due(h))
        h.http["http://10.77.0.2:7500/adv"] = (200, {"payload": "x", "signatures": []})
        health.run(h, inv, me)
        self.assertIn(("run", ("systemctl", "reboot")), h.changes)
        self.assertIsNone(reboot.withheld(h))
        self.assertIn("the key release on main answered through the tunnel", h.sent[-1]["message"]["body"])

    def test_the_gate_command_for_other_reboots(self):
        h, inv, me = ready("out1.b3ap.com", relay_inventory())
        self.assertEqual(reboot.gate(h, inv, me)[0], False)
        h.http["http://10.77.0.2:7500/adv"] = (200, {"payload": "x"})
        self.assertEqual(reboot.gate(h, inv, me), (True, "the key release on main answered through the tunnel"))
        h2, inv2, me2 = ready()
        self.assertTrue(reboot.gate(h2, inv2, me2)[0])


class HealthTest(unittest.TestCase):
    def test_a_healthy_host_sends_nothing(self):
        h, inv, me = ready()
        self.assertEqual(health.run(h, inv, me), 0)
        self.assertEqual(h.sent, [])

    def test_conditions(self):
        h, inv, me = ready()
        h.free = 3 * 1024**3
        h.answers[("nft", "list", "table", "inet", "hostctl")] = Result(1)
        h.answers[("systemctl", "--failed")] = Result(0, "ssh.service loaded failed failed OpenBSD Secure Shell\n")
        h.answers[("timedatectl", "show")] = Result(0, "NTPSynchronized=no\n")
        h.files[REBOOT_REQUIRED] = b""
        h.mtimes[REBOOT_REQUIRED] = h.clock - 30 * HOUR
        cur = health.conditions(h, inv, me, {})
        self.assertEqual(sorted(cur), ["disk-space", "failed-units", "firewall", "reboot-pending", "time-sync"])
        self.assertEqual(cur["firewall"][0], "critical")
        self.assertIn("04:40 UTC did not take it", cur["reboot-pending"][1])


class HeldTest(unittest.TestCase):
    def test_weekly_newer_builds_of_held_packages_and_etcd(self):
        h, inv, me = ready()
        h.answers[("apt-mark", "showhold")] = Result(0, "postgresql-18\n")
        h.answers[("dpkg-query", "-W", "-f", "${Version}", "postgresql-18")] = Result(0, "18.7-1.pgdg26.04+5")
        h.answers[("apt-cache", "madison", "postgresql-18")] = Result(0, " postgresql-18 | 18.8-1.pgdg26.04+1 | x\n postgresql-18 | 18.7-1.pgdg26.04+5 | x\n")
        h.answers[("dpkg", "--compare-versions", "18.8-1.pgdg26.04+1", "gt", "18.7-1.pgdg26.04+5")] = Result(0)
        h.answers[("dpkg", "--compare-versions", "18.7-1.pgdg26.04+5", "gt", "18.8-1.pgdg26.04+1")] = Result(1)
        h.files[held.RELAY_STATE] = json.dumps({"etcd": {"version": "3.6.17"}}).encode()
        h.http[held.ETCD_LATEST] = (200, {"tag_name": "v3.6.18"})
        st: dict = {}
        found = held.weekly(h, st)
        self.assertEqual(sorted(found), ["etcd-3.6.18", "held-postgresql-18-18.8-1.pgdg26.04+1"])
        self.assertTrue(all(sev == "info" for sev, _ in found.values()))
        # the lookup runs once a week; in between the result stays (so the alert is not sent again)
        h.http.clear()
        h.clock += 6 * 86400
        self.assertEqual(sorted(held.weekly(h, st)), sorted(found))
        h.clock += 2 * 86400
        held.weekly(h, st)
        self.assertIn("etcd release lookup failed (OSError); tried again tomorrow", h.lines)
        self.assertEqual(st["held"]["next"], h.clock + 86400)

    def test_health_sends_one_info_alert_per_version(self):
        h, inv, me = ready()
        h.answers[("apt-mark", "showhold")] = Result(0, "patroni\n")
        h.answers[("dpkg-query", "-W", "-f", "${Version}", "patroni")] = Result(0, "4.1.5-3")
        h.answers[("apt-cache", "madison", "patroni")] = Result(0, " patroni | 4.1.6-1 | x\n")
        h.answers[("dpkg", "--compare-versions", "4.1.6-1", "gt", "4.1.5-3")] = Result(0)
        health.run(h, inv, me)
        h.clock += 60
        health.run(h, inv, me)
        self.assertEqual(subjects(h), ["[hostctl pack1] info: held-patroni-4.1.6-1"])
        self.assertTrue(state.read(h)["held"]["found"])


if __name__ == "__main__":
    unittest.main()
