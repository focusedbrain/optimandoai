import json
import unittest
from unittest import mock

from basehost import ALERT_REPLIES, COMMIT, KEYS, OWN_SSH, TOOL, doc, fresh, inventory as doc_inventory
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

    PACK1_ADDR = ("1: lo    inet 127.0.0.1/8 scope host lo\n1: lo    inet6 ::1/128 scope host\n"
                  "2: eth0    inet 37.114.32.74/24 scope global eth0\n"
                  "2: eth0    inet6 2a04:e8c0:18:83e6::1/64 scope global\n"
                  "2: eth0    inet6 fe80::50:24ff:fe00:3e7/64 scope link\n")
    PACK1_HOSTS = (b"127.0.0.1 localhost\n127.0.1.1 pack1.b3ap.com pack1\n"
                   b"::1 localhost ip6-localhost ip6-loopback\n")

    def pack1(self):
        """pack1 as the provider image hands it over: its name is 127.0.1.1 in /etc/hosts."""
        h = fresh("pack1.b3ap.com")
        h.answers[("ip", "-o", "addr", "show")] = Result(0, self.PACK1_ADDR)
        h.answers[("getent", "ahosts", "pack1.b3ap.com")] = Result(0, "127.0.1.1 STREAM pack1.b3ap.com\n")
        h.files["/etc/hosts"] = self.PACK1_HOSTS
        h.dns_records = {("pack1.b3ap.com", "A"): [("pack1.b3ap.com", "A", "37.114.32.74")]}
        return h

    def test_name_is_127_0_1_1_in_etc_hosts_and_public_a_record_is_this_host_passes(self):
        h = self.pack1()
        self.assertEqual(run(h, "check"), 0, text(h))
        out = text(h)
        self.assertIn("this host is pack1.b3ap.com (roles: base); public DNS (9.9.9.9): A 37.114.32.74, "
                      "no AAAA record: this host", out)
        self.assertIn("[info]     /etc/hosts: '127.0.1.1 pack1.b3ap.com pack1' (loopback, local only", out)
        self.assertNotIn("127.0.1.1, none", out)
        self.assertFalse([c for c in h.log if c[:1] == ["getent"] and "ahosts" in c], "the system resolver was asked")
        self.assertEqual({(n, k) for _, n, k, _ in h.dns_log}, {("pack1.b3ap.com", "A"), ("pack1.b3ap.com", "AAAA")})

    def test_public_a_record_is_another_address_stops(self):
        h = self.pack1()
        h.dns_records[("pack1.b3ap.com", "A")] = [("pack1.b3ap.com", "A", "37.114.32.25")]
        self.assertEqual(run(h, "check"), 1)
        self.assertIn("pack1.b3ap.com: the A record in public DNS (9.9.9.9) is 37.114.32.25, not this host's address "
                      "(global addresses here: 2a04:e8c0:18:83e6::1, 37.114.32.74)", text(h))

    def test_a_loopback_or_private_a_record_is_not_this_host(self):
        for addr in ("127.0.1.1", "10.0.0.5"):
            h = self.pack1()
            h.answers[("ip", "-o", "addr", "show")] = Result(0, self.PACK1_ADDR + "3: eth1    inet 10.0.0.5/24 scope global\n")
            h.dns_records[("pack1.b3ap.com", "A")] = [("pack1.b3ap.com", "A", addr)]
            self.assertEqual(run(h, "check"), 1, addr)
            self.assertIn(f"the A record in public DNS (9.9.9.9) is {addr}, not this host's address", text(h))

    def test_aaaa_record_of_this_host_passes_and_elsewhere_stops(self):
        h = self.pack1()
        h.dns_records[("pack1.b3ap.com", "AAAA")] = [("pack1.b3ap.com", "AAAA", "2a04:e8c0:18:83e6::1")]
        self.assertEqual(run(h, "check"), 0, text(h))
        self.assertIn("A 37.114.32.74, AAAA 2a04:e8c0:18:83e6::1: this host", text(h))
        h = self.pack1()
        h.dns_records[("pack1.b3ap.com", "AAAA")] = [("pack1.b3ap.com", "AAAA", "2a04:e8c0:18:83ce::1")]
        self.assertEqual(run(h, "check"), 1)
        self.assertIn("the AAAA record in public DNS (9.9.9.9) is 2a04:e8c0:18:83ce::1, not this host's address", text(h))

    def test_no_a_record_or_no_such_name_stops(self):
        h = self.pack1()
        h.dns_records = {}
        self.assertEqual(run(h, "check"), 1)
        self.assertIn("pack1.b3ap.com has no A record in public DNS (9.9.9.9): is its DNS record in place?", text(h))
        h = self.pack1()
        h.dns_records = {("pack1.b3ap.com", "A"): "NXDOMAIN"}
        self.assertEqual(run(h, "check"), 1)
        self.assertIn("has no A record in public DNS (9.9.9.9) (the name does not exist)", text(h))

    def test_no_public_resolver_answering_stops_with_each_reason(self):
        h = self.pack1()
        h.dns_down = {"9.9.9.9": TimeoutError(), "1.1.1.1": OSError(101, "Network is unreachable"),
                      "2620:fe::fe": OSError(101, "Network is unreachable")}
        h.dns_rcode = {"2606:4700:4700::1111": 5}
        self.assertEqual(run(h, "check"), 1)
        self.assertIn("pack1.b3ap.com: no public resolver answered (9.9.9.9: timed out; 1.1.1.1: Network is unreachable; "
                      "2620:fe::fe: Network is unreachable; 2606:4700:4700::1111: REFUSED). hostctl asks public DNS "
                      "directly over port 53, never /etc/hosts or the local resolver", text(h))
        self.assertNotIn("[ok]       this host is", text(h))

    def test_a_resolver_that_fails_is_skipped(self):
        h = self.pack1()
        h.dns_down = {"9.9.9.9": TimeoutError()}
        h.dns_rcode = {"1.1.1.1": 2}
        self.assertEqual(run(h, "check"), 0, text(h))
        self.assertIn("public DNS (2620:fe::fe): A 37.114.32.74", text(h))

    def test_an_etc_hosts_line_to_another_address_is_a_warning(self):
        h = self.pack1()
        h.files["/etc/hosts"] = self.PACK1_HOSTS + b"192.0.2.9 pack1.b3ap.com\n"
        self.assertEqual(run(h, "check"), 0, text(h))
        self.assertIn("[WARN]     /etc/hosts: '192.0.2.9 pack1.b3ap.com' sends the name to 192.0.2.9, which is not on this host", text(h))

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
        self.assertEqual(apply(h, replies=["alerts@b3ap.com", "yes", "", "ops@elsewhere.example"]), 1)
        self.assertIn("b3ap.com is one of our own domains", text(h))
        self.assertEqual(h.changes, [])

    def test_no_at_the_alerts_only_question_stops_before_any_change(self):
        h = fresh()
        self.assertEqual(apply(h, replies=["alerts-out1@mailbox.example", "no"]), 1)
        out = text(h)
        self.assertLess(out.index("Therefore create a new mailbox, used for nothing else"),
                        out.index("<ask> Login of the alert mailbox: "))
        self.assertIn("[FAIL] stopped: the alert mailbox must be a new one, used for nothing else", out)
        self.assertIn("apply stopped before any change: every host needs its alert mailbox", out)
        self.assertNotIn("--- plan for this run", out)
        self.assertEqual(h.changes, [])
        self.assertFalse(alerts.configured(h))

    def test_ctrl_c_at_the_questions_stops_before_any_change(self):
        h = fresh()
        self.assertEqual(apply(h, replies=["alerts-out1@mailbox.example", KeyboardInterrupt()]), 1)
        self.assertIn("stopped; nothing on this host has changed", text(h))
        self.assertEqual(h.changes, [])

    def test_enter_at_the_sender_stores_the_login_as_sender(self):
        h = fresh()
        self.assertEqual(apply(h), 0, text(h))
        cfg = json.loads(h.files[alerts.CONFIG_FILE])
        self.assertEqual((cfg["user"], cfg["from"]), ("alerts-out1@mailbox.example", "alerts-out1@mailbox.example"))
        self.assertIn("<ask> Sender address [alerts-out1@mailbox.example]: ", text(h))

    def test_a_failed_test_alert_names_its_step_and_cause(self):
        h = fresh()
        h.send_result = Result(1, "connect failed: smtp.mailbox.example port 465: 192.0.2.10 (IPv4) no answer within "
                                  "10 s (the name has no IPv6 address)\nUsual cause: the port is blocked on the way "
                                  "out, most often by the server provider\n")
        self.assertEqual(apply(h), 1)
        out = text(h)
        self.assertIn("[FAIL] test alert could not be sent: connect failed: smtp.mailbox.example port 465: 192.0.2.10 "
                      "(IPv4) no answer within 10 s (the name has no IPv6 address)\nUsual cause: the port is blocked "
                      "on the way out, most often by the server provider\n" + alerts.SEND_FAILURE_NEXT, out)
        h.lines.clear()
        self.assertEqual(run(h, "alert-test"), 1)
        self.assertIn("Usual cause: the port is blocked on the way out", text(h))
        self.assertIn(alerts.SEND_FAILURE_NEXT, text(h))
        h.lines.clear()
        h.send_result = Result(0)
        self.assertEqual(run(h, "alert-test"), 0)
        self.assertNotIn("Usual cause", text(h))

    def test_the_provider_firewall_list_ends_apply_and_check(self):
        h = fresh()
        self.assertEqual(apply(h), 0, text(h))
        out = text(h)
        head = f"--- provider firewall for out1.b3ap.com: a second layer, set by you in the provider's panel; hostctl never sets it"
        self.assertLess(out.index(head), out.index("apply done"))
        self.assertLess(out.index("[ok] test alert sent"), out.index(head))
        h.lines.clear()
        self.assertEqual(run(h, "check"), 0, text(h))
        self.assertIn(head, text(h))
        self.assertIn("  TCP 22: SSH", text(h))
        self.assertIn("  TCP 465: alert mail (hostctl-alert)", text(h))
        self.assertIn("in particular outbound TCP 25, 587 and 2525.", text(h))

    def test_the_image_units_that_only_fetch_are_switched_off_with_the_firewall(self):
        h = fresh()
        self.assertEqual(apply(h), 0, text(h))
        out = text(h)
        self.assertIn("before loading it, switch off fwupd-refresh, motd-news, pollinate (mask fwupd-refresh.timer, "
                      "fwupd-refresh.service, motd-news.timer, motd-news.service, pollinate.service)", out)
        runs = [c[1] for c in h.changes if c[0] == "run"]
        mask = runs.index(("systemctl", "mask", "--now", "fwupd-refresh.timer", "fwupd-refresh.service",
                           "motd-news.timer", "motd-news.service", "pollinate.service"))
        self.assertLess(mask, runs.index(("nft", "-f", firewall.PENDING_FILE)))
        # after the rule set is written for nft -c (refused: nothing is masked, see below)
        self.assertLess(h.changes.index(("write", firewall.PENDING_FILE, 0o600)),
                        h.changes.index(("run", runs[mask])))
        # units the image does not have are left alone; masked ones are done
        h = fresh()
        h.answers[("systemctl", "show", "-p", "LoadState", "--value", "pollinate.service")] = Result(0, "not-found\n")
        h.answers[("systemctl", "show", "-p", "LoadState", "--value", "motd-news.timer")] = Result(0, "masked\n")
        h.answers[("systemctl", "show", "-p", "LoadState", "--value", "motd-news.service")] = Result(0, "masked\n")
        self.assertEqual(apply(h), 0, text(h))
        self.assertIn(("run", ("systemctl", "mask", "--now", "fwupd-refresh.timer", "fwupd-refresh.service")), h.changes)

    def test_nothing_is_switched_off_when_nft_refuses_the_rule_set(self):
        h = fresh()
        h.answers[("nft", "-c", "-f")] = Result(1, "", "syntax error")
        self.assertEqual(apply(h), 1)
        self.assertIn("nft refused the rule set (nothing loaded)", text(h))
        self.assertFalse([c for c in h.changes if c[0] == "run" and c[1][:2] == ("systemctl", "mask")])

    def test_rollout_on_a_set_up_host_changes_only_the_firewall_step(self):
        """pack1: set up by the commit before the outbound rules (output policy accept)."""
        h = fresh("pack1.b3ap.com")
        self.assertEqual(apply(h, replies=[*ALERT_REPLIES, "pack1.b3ap.com"]), 0, text(h))
        old = h.files[firewall.RULES_FILE].decode()
        start, end = old.index("\tchain output {"), old.index("\t}\n}")
        old = old[:start] + ('\tchain output {\n\t\ttype filter hook output priority filter; policy accept;\n'
                             '\t\tmeta skuid "hostctl-alert" tcp dport 465 accept comment "this host\'s alert mail"\n') + old[end:]
        h.files[firewall.RULES_FILE] = old.encode()
        for units in base.SWITCHED_OFF.values():
            for u in units:
                h.answers[("systemctl", "show", "-p", "LoadState", "--value", u)] = Result(0, "loaded\n")
        h.lines.clear()
        h.changes.clear()
        self.assertEqual(apply(h, replies=["pack1.b3ap.com"]), 0, text(h))
        out = text(h)
        plan = out[out.index("--- plan for this run"):out.index("Type the host name")]
        self.assertIn(" 1. firewall: load table inet hostctl", plan)
        self.assertNotIn(" 2. ", plan)
        self.assertIn("switch off fwupd-refresh, motd-news, pollinate", plan)
        self.assertIn("outbound, policy drop; each rule in one sentence:", plan)
        for r in firewall.output_rules(doc_inventory(), doc_inventory().host("pack1.b3ap.com"), cloud_init=True):
            self.assertIn(f"  - {r.says}", plan)
        self.assertIn("-\t\ttype filter hook output priority filter; policy accept;", plan)
        self.assertIn("+\t\ttype filter hook output priority filter; policy drop;", plan)
        self.assertIn("[ok] port 22 answered from outside", out)
        self.assertIn("policy drop", h.files[firewall.RULES_FILE].decode())

    def test_a_session_opened_before_the_request_does_not_confirm(self):
        h = fresh()
        h.confirm_session_age = 3600
        self.assertEqual(apply(h), 1)
        out = text(h)
        self.assertIn("[FAIL] port 22 was not confirmed from outside", out)
        self.assertIn("the firewall is back to the rule set it had before this run", out)

    def test_both_forms_of_the_confirm_line_are_printed(self):
        h = fresh()
        self.assertEqual(apply(h), 0, text(h))
        out = text(h)
        self.assertRegex(out, r"in a terminal on your own computer \(not logged in to this host\):\n"
                              r"      ssh root@out1\.b3ap\.com /usr/local/sbin/hostctl confirm-ssh [0-9a-f]{8}\n"
                              r"  in a second SSH session to this host that you open from your own computer now:\n"
                              r"      /usr/local/sbin/hostctl confirm-ssh [0-9a-f]{8}\n")
        self.assertNotIn(firewall.WANTED_FILE, h.files)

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
