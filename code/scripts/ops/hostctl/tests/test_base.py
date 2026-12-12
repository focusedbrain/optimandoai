import json
import unittest
from unittest import mock

from basehost import ALERT_REPLIES, COMMIT, KEYS, OWN_SSH, TOOL, doc, fresh
from hostctl_lib import alerts, base, cli, firewall, paths, ssh, state
from hostctl_lib.system import Result


def run(h, *argv):
    with mock.patch.object(cli, "TOOL_DIR", TOOL):
        return cli.main(list(argv), host=h)


def text(h):
    return "\n".join(h.lines)


def apply(h, *extra, replies=None):
    h.replies = list(replies if replies is not None else [*ALERT_REPLIES, "out1.b3ap.com"])
    return run(h, "apply", *extra)


def changed(h):
    """Changes to the host, without the outside check's files and hostctl's own record of the run."""
    own = (paths.RUN_DIR, paths.STATE_DIR)
    return [c for c in h.changes if not (len(c) > 1 and str(c[1]).startswith(own))]


class CheckTest(unittest.TestCase):
    def test_a_fresh_ubuntu_26_04_host_passes(self):
        h = fresh()
        self.assertEqual(run(h, "check"), 0, text(h))
        out = text(h)
        self.assertIn("this host is out1.b3ap.com (roles: base)", out)
        self.assertIn("nftables table inet f2b-table: fail2ban's table: left as it is", out)
        self.assertIn("root has 2 authorized key(s); hostctl never changes them", out)
        self.assertIn("host name is out1; apply sets it to out1.b3ap.com", out)
        self.assertEqual(h.changes, [])

    def test_a_host_that_does_not_know_its_name_gets_one_question(self):
        h = fresh("pack1.b3ap.com")
        h.names = {"ubuntu"}
        h.files["/etc/hostname"] = b"ubuntu\n"
        self.assertEqual(run(h, "check"), 1)
        q = [l for l in h.lines if l.startswith("[QUESTION]")]
        self.assertEqual(len(q), 1)
        self.assertIn("Run again with --host NAME", q[0])
        h.lines.clear()
        self.assertEqual(run(h, "check", "--host", "pack1.b3ap.com"), 0, text(h))

    def test_a_name_that_points_elsewhere_stops(self):
        h = fresh()
        h.answers[("getent", "ahosts", "out1.b3ap.com")] = Result(0, "85.215.199.236 STREAM out1.b3ap.com\n")
        self.assertEqual(run(h, "check"), 1)
        self.assertIn("resolves to 85.215.199.236, none of which is an address of this host", text(h))

    def test_an_inventory_address_not_on_this_host_stops(self):
        h = fresh()
        h.answers[("ip", "-o", "addr", "show")] = Result(0, "2: eth0    inet 37.114.32.42/22 scope global eth0\n")
        self.assertEqual(run(h, "check"), 1)
        self.assertIn("ipv6 address 2a04:e8c0:18:83ce::1, which is not on this host", text(h))

    def test_the_tool_runs_from_its_clean_checkout_only(self):
        h = fresh()
        with mock.patch.object(cli, "TOOL_DIR", "/root/hostctl"):
            self.assertEqual(cli.main(["--inventory", f"{TOOL}/inventory.yaml", "check"], host=h), 1)
        self.assertIn("it must run from its checkout", text(h))
        h = fresh()
        h.answers[("git", "-C", paths.CHECKOUT, "status")] = Result(0, " M code/x\n")
        self.assertEqual(run(h, "check"), 1)
        self.assertIn("has local changes", text(h))

    def test_other_firewalls_are_questions(self):
        h = fresh()
        h.answers[("nft", "list", "tables")] = Result(0, "table inet f2b-table\ntable ip filter\n")
        h.answers[("ufw", "status")] = Result(0, "Status: active\n")
        h.answers[("systemctl", "is-enabled", "nftables.service")] = Result(0, "enabled\n")
        self.assertEqual(run(h, "check"), 1)
        q = [l for l in h.lines if l.startswith("[QUESTION]")]
        self.assertEqual(len(q), 3)
        self.assertTrue(any("table ip filter" in l for l in q))

    def test_os_keys_and_ssh_port(self):
        h = fresh()
        h.files["/etc/os-release"] = b'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\nPRETTY_NAME="Ubuntu 24.04"\n'
        h.files["/root/.ssh/authorized_keys"] = b"# none\n"
        h.answers[("ss", "-Hltnp")] = Result(0, 'LISTEN 0 4096 0.0.0.0:2222 0.0.0.0:* users:(("sshd",pid=1,fd=3))\n')
        self.assertEqual(run(h, "check"), 1)
        out = text(h)
        self.assertIn("the base role sets up Ubuntu 26.04 (resolute) only", out)
        self.assertIn("root has no authorized key", out)
        self.assertIn("[QUESTION] nothing listens on port 22 (sshd: 0.0.0.0:2222)", out)

    def test_tight_memory_and_disk_warn(self):
        h = fresh()
        h.files["/proc/meminfo"] = b"MemTotal: 4002816 kB\nMemAvailable: 800000 kB\nSwapTotal: 0 kB\n"
        h.free = 4 * 1024**3
        self.assertEqual(run(h, "check"), 0)
        self.assertIn("(below 25 % available)", text(h))
        self.assertIn("(below 20 % or 5 GiB)", text(h))


class ApplyTest(unittest.TestCase):
    def test_nothing_changes_before_the_typed_confirmation(self):
        h = fresh()
        self.assertEqual(apply(h, replies=[*ALERT_REPLIES, "yes"]), 1)
        self.assertEqual(h.changes, [])
        self.assertIn("stopped: nothing was changed", text(h))

    def test_a_fresh_host_is_set_up_and_the_session_survives(self):
        h = fresh()
        self.assertEqual(apply(h), 0, text(h))
        out = text(h)
        # the plan came first, with the commit and what is restarted
        self.assertLess(out.index("--- plan for this run"), out.index("--- 1/"))
        self.assertIn(f"tool commit {COMMIT} (previous run: none)", out)
        self.assertIn("restarted or reloaded on this run:", out)
        # host name, link, user, firewall
        self.assertEqual(h.files["/etc/hostname"], b"out1.b3ap.com\n")
        self.assertIn(b"127.0.1.1\tout1.b3ap.com out1\n", h.files["/etc/hosts"])
        self.assertEqual(h.links[paths.BIN_LINK], f"{TOOL}/hostctl")
        self.assertIn(("run", ("apt-get", "install", "-y", "--no-install-recommends", "nftables")), h.changes)
        self.assertIn('tcp dport 22 accept', h.files[firewall.RULES_FILE].decode())
        self.assertIn(("run", ("systemctl", "enable", "hostctl-firewall.service")), h.changes)
        self.assertIn(("run", ("systemctl", "stop", "hostctl-firewall-revert.timer")), h.changes)
        # the rule set is printed and port 22 was confirmed from outside
        self.assertIn("--- firewall rule set now loaded (nft list table inet hostctl)", out)
        self.assertIn("[ok] port 22 answered from outside: a new session from 203.0.113.5", out)
        # the author's keys are never touched; SSH needed no change
        self.assertEqual(h.files["/root/.ssh/authorized_keys"], KEYS.encode())
        self.assertFalse([c for c in h.changes if "/root/.ssh" in str(c)])
        self.assertNotIn(ssh.DROP_IN, h.files)
        # alerts: asked here, password in a root-only file, test mail through the alert user
        self.assertEqual(json.loads(h.files[alerts.CONFIG_FILE])["to"], "ops@elsewhere.example")
        self.assertIn(("write", alerts.PASSWORD_FILE, 0o600), h.changes)
        self.assertNotIn("pw-for-this-host", out)
        self.assertEqual(h.sent[0]["user"], "hostctl-alert")
        self.assertNotIn("pw-for-this-host", " ".join(h.sent[0]["argv"]))
        self.assertEqual(state.read(h)["commit"], COMMIT)
        self.assertTrue(state.read(h)["base_done"])

    def test_a_second_run_plans_nothing_and_still_checks_port_22(self):
        h = fresh()
        self.assertEqual(apply(h), 0, text(h))
        h.lines.clear()
        h.changes.clear()
        self.assertEqual(apply(h, replies=[]), 0, text(h))
        self.assertIn("nothing to change", text(h))
        self.assertEqual(changed(h), [])
        self.assertIn("[ok] port 22 answered from outside", text(h))

    def test_without_the_outside_confirmation_the_firewall_goes_back(self):
        h = fresh()
        h.confirm_from = None
        self.assertEqual(apply(h), 1)
        out = text(h)
        self.assertIn("[FAIL] port 22 was not confirmed from outside", out)
        self.assertIn("the firewall is back to the rule set it had before this run", out)
        self.assertNotIn(firewall.RULES_FILE, h.files)
        self.assertEqual(h.files[firewall.REVERT_FILE], b"table inet hostctl\ndelete table inet hostctl\n")
        self.assertFalse(h.run(["nft", "list", "table", "inet", "hostctl"]).ok)
        self.assertNotIn(("run", ("systemctl", "enable", "hostctl-firewall.service")), h.changes)
        self.assertFalse(state.read(h).get("base_done"))

    def test_the_revert_is_armed_before_the_rule_set_is_loaded(self):
        h = fresh()
        apply(h)
        runs = [c[1] for c in h.changes if c[0] == "run"]
        arm = next(i for i, a in enumerate(runs) if a[0] == "systemd-run")
        load = runs.index(("nft", "-f", firewall.PENDING_FILE))
        self.assertLess(arm, load)
        self.assertIn(f"--on-active={firewall.REVERT_AFTER_S}", runs[arm])

    def test_the_same_session_does_not_count_as_outside(self):
        h = fresh()
        h.confirm_from = OWN_SSH
        self.assertEqual(apply(h), 1)
        self.assertIn("not confirmed from outside", text(h))

    def test_apply_is_attended_and_dry_run_changes_nothing(self):
        h = fresh()
        h.tty = False
        self.assertEqual(run(h, "apply"), 1)
        self.assertIn("apply is attended", text(h))
        h = fresh()
        h.dry_run = True
        self.assertEqual(run(h, "apply", "--dry-run"), 0, text(h))
        self.assertEqual(h.changes, [])
        self.assertIn("the real run asks for it before its plan", text(h))

    def test_alert_addresses_in_our_own_domains_stop_before_any_change(self):
        h = fresh()
        self.assertEqual(apply(h, replies=["alerts@b3ap.com", "", "ops@elsewhere.example"]), 1)
        self.assertIn("b3ap.com is one of our own domains", text(h))
        self.assertEqual(h.changes, [])

    def test_drifted_ssh_settings_get_a_tested_drop_in(self):
        h = fresh()
        h.answers[("/usr/sbin/sshd", "-T")] = Result(0, "port 22\npermitrootlogin yes\npubkeyauthentication yes\n"
                                                        "passwordauthentication yes\nkbdinteractiveauthentication no\n")
        self.assertEqual(apply(h), 0, text(h))
        self.assertEqual(h.files[ssh.DROP_IN].decode(), ssh.DROP_IN_TEXT)
        runs = [c[1] for c in h.changes if c[0] == "run"]
        self.assertIn(("systemctl", "try-reload-or-restart", "ssh.service"), runs)
        self.assertIn("passwordauthentication yes", text(h))

    def test_a_drop_in_sshd_refuses_is_removed_and_nothing_after_it_runs(self):
        h = fresh()
        h.answers[("/usr/sbin/sshd", "-T")] = Result(0, "port 22\npermitrootlogin yes\npubkeyauthentication yes\n"
                                                        "passwordauthentication no\nkbdinteractiveauthentication no\n")
        h.answers[("/usr/sbin/sshd", "-t")] = Result(1, "", "bad option")
        self.assertEqual(apply(h), 1)
        self.assertNotIn(ssh.DROP_IN, h.files)
        self.assertIn("sshd -t refused the SSH settings; nothing was reloaded", text(h))
        self.assertFalse([c for c in h.changes if c[0] == "run" and c[1][0] == "nft"])

    def test_units_and_policies(self):
        h = fresh()
        apply(h)
        self.assertIn(b"OnCalendar=*-*-* 03:40:00 UTC", h.files[f"{paths.UNIT_DIR}/hostctl-reboot.timer"])
        self.assertIn(b'Unattended-Upgrade::Automatic-Reboot "false";', h.files[base.APT_FILE])
        self.assertIn(b"Storage=persistent", h.files[base.JOURNALD_FILE])
        self.assertIn(b"preserve_hostname: true", h.files[base.CLOUD_FILE])


if __name__ == "__main__":
    unittest.main()
