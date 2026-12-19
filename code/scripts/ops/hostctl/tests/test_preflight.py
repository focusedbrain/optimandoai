import json
import unittest
from unittest import mock

from basehost import ALERT_REPLIES, TOOL, doc, fresh
from hostctl_lib import alerts, cli, preflight
from hostctl_lib.system import Result

V4, V6 = "37.114.32.42", "2a04:e8c0:18:83ce::1"
PTR4, PTR6 = "42.32.114.37.in-addr.arpa", "1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.e.c.3.8.8.1.0.0.0.c.8.e.4.0.a.2.ip6.arpa"
MAIL_DOC = {"hosts": {
    "pack1.b3ap.com": {"roles": ["base"], "reboot_window": "04:40"},
    "in1.b3ap.com": {"roles": ["base", "mail-in"], "reboot_window": "04:10"},
    "out1.b3ap.com": {"ipv4": V4, "ipv6": V6, "roles": ["base", "mail-out"], "reboot_window": "03:40"},
}}


def run(h, *argv):
    with mock.patch.object(cli, "TOOL_DIR", TOOL):
        return cli.main(list(argv), host=h)


def text(h):
    return "\n".join(h.lines)


def ready_dns(h, name="out1.b3ap.com"):
    """Public DNS as it should be for out1: PTR of both addresses, SPF, DMARC, MX on in1."""
    h.dns_records.update({
        (PTR4, "PTR"): [(PTR4, "PTR", name)],
        (PTR6, "PTR"): [(PTR6, "PTR", name)],
        ("b3ap.com", "TXT"): [("b3ap.com", "TXT", "MS=ms1"),
                              ("b3ap.com", "TXT", f"v=spf1 ip4:{V4} ip6:{V6} include:spf.protection.outlook.com -all")],
        ("_dmarc.b3ap.com", "TXT"): [("_dmarc.b3ap.com", "TXT", "v=DMARC1; p=none")],
        ("b3ap.com", "MX"): [("b3ap.com", "MX", (10, "in1.b3ap.com"))],
    })
    return h


def base_host():
    h = fresh("out1.b3ap.com")
    return ready_dns(h)


def mail_host(name="out1.b3ap.com"):
    h = fresh(name, doc(**MAIL_DOC))
    return ready_dns(h, name)


def line(h, start):
    return next(l for l in h.lines if start in l)


class PreflightTest(unittest.TestCase):
    def test_a_ready_base_host_and_nothing_changes(self):
        h = base_host()
        self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 0, text(h))
        out = text(h)
        self.assertEqual(h.changes, [])
        self.assertTrue(out.startswith("--- preflight for out1.b3ap.com: what has to be in place outside this host "
                                       "(read-only; nothing is changed)"))
        for start in ("[ok]           the name points to this host: out1.b3ap.com",
                      f"[ok]           reverse DNS of {V4}: out1.b3ap.com",
                      f"[ok]           reverse DNS of {V6}: out1.b3ap.com",
                      "[ok]           outbound to smtp.mailbox.example port 465 (alert mail, as root): reachable",
                      "[ok]           outbound to the package mirrors (archive.ubuntu.com:80, security.ubuntu.com:80, as _apt)",
                      "[ok]           time: an NTP answer from ntp.ubuntu.com (UDP 123): yes",
                      "[ok]           the public resolvers of the name check (UDP and TCP 53): 9.9.9.9, 1.1.1.1, "
                      "2620:fe::fe, 2606:4700:4700::1111 answer",
                      "[cannot check] the alert mailbox: apply asks for it"):
            self.assertIn("\n" + start, "\n" + out)
        self.assertIn("Have ready: a new mailbox used only for alerts", out)
        summary = out[out.index("--- preflight summary for out1.b3ap.com"):]
        self.assertIn("ready to run apply", summary)
        self.assertIn("check these yourself, they cannot be checked from here:\n  - the alert mailbox and its password", summary)
        self.assertNotIn("mail", summary.split("password")[1])
        # no mail items for a host without a mail role
        self.assertNotIn("SPF", out)
        self.assertNotIn("MX of", out)

    def test_pack1_as_it_was_blocked_port_and_broken_reverse_zone(self):
        """No mail role: reverse DNS is [info], never a to-do; the blocked alert port is."""
        h = base_host()
        h.dns_records[(PTR4, "PTR")] = "SERVFAIL"
        h.dns_records[(PTR6, "PTR")] = "NXDOMAIN"
        h.probe_down[("smtp.mailbox.example", 465)] = [["192.0.2.25", "timeout"], ["192.0.2.26", "timeout"]]
        self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 1)
        out = text(h)
        self.assertIn(f"[info]         reverse DNS of {V4}: the provider's reverse zone 32.114.37.in-addr.arpa (37.114.32.0/24) does not "
                      "answer (9.9.9.9: SERVFAIL;", out)
        self.assertIn(f"[info]         reverse DNS of {V6}: no entry (not needed: this host has no mail role)", out)
        self.assertIn("Needed only if a mail role is added to out1.b3ap.com; then: ask the server provider's support "
                      "to repair the reverse zone 32.114.37.in-addr.arpa (37.114.32.0/24)", out)
        self.assertIn("[missing]      outbound to smtp.mailbox.example port 465 (alert mail, as root): no connection "
                      "(192.0.2.25 timeout; 192.0.2.26 timeout)", out)
        self.assertIn("Server providers often block mail ports (25, 465, 587, 2525) for new servers until a request "
                      "is approved, and that can take days.", out)
        summary = out[out.index("--- preflight summary"):].splitlines()
        self.assertEqual(summary[1:], [
            "to do first, longest first (the server provider's answer is usually the slowest part):",
            "  1. ask the server provider to unlock outbound TCP 465 (alert mail) (days: the server provider's support)",
            "check these yourself, they cannot be checked from here:",
            "  - the alert mailbox and its password (apply asks for them)",
            "not needed by this host's roles (only if a mail role is added):",
            "  - ask the server provider's support to repair the reverse zone 32.114.37.in-addr.arpa (37.114.32.0/24) (its name "
            "servers do not answer)",
            f"  - reverse DNS of {V6}: out1.b3ap.com",
        ])

    def test_a_host_without_mail_role_is_ready_without_reverse_dns(self):
        h = base_host()
        h.dns_records[(PTR4, "PTR")] = "NXDOMAIN"
        h.dns_records[(PTR6, "PTR")] = "NXDOMAIN"
        self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 0, text(h))
        self.assertIn("ready to run apply", text(h))

    def test_reverse_dns_that_points_elsewhere(self):
        h = base_host()
        h.dns_records[(PTR4, "PTR")] = [(PTR4, "PTR", "static.42.32.114.37.provider.example")]
        run(h, "preflight", "--host", "out1.b3ap.com")
        self.assertIn(f"[info]         reverse DNS of {V4}: static.42.32.114.37.provider.example, not out1.b3ap.com", text(h))
        h = mail_host()
        h.dns_records[(PTR4, "PTR")] = [(PTR4, "PTR", "static.42.32.114.37.provider.example")]
        run(h, "preflight", "--host", "out1.b3ap.com")
        self.assertIn(f"[missing]      reverse DNS of {V4}: static.42.32.114.37.provider.example, not out1.b3ap.com", text(h))

    def test_a_reverse_entry_for_an_address_whose_name_has_no_aaaa_is_no_complaint(self):
        for h in (base_host(), mail_host()):
            self.assertNotIn(("out1.b3ap.com", "AAAA"), h.dns_records)
            self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 0, text(h))
            out = text(h)
            self.assertIn(f"[ok]           reverse DNS of {V6}: out1.b3ap.com", out)
            self.assertIn("no AAAA record: this host", out)
            self.assertNotIn("[missing]", out)
            self.assertNotIn("AAAA record in public DNS", out)

    def test_a_name_that_points_elsewhere(self):
        h = base_host()
        h.dns_records[("out1.b3ap.com", "A")] = [("out1.b3ap.com", "A", "198.51.100.9")]
        self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 1)
        out = text(h)
        self.assertIn("[missing]      the name: out1.b3ap.com: the A record in public DNS (9.9.9.9) is 198.51.100.9", out)
        self.assertIn(f"Who: you, at your DNS provider. Enter: out1.b3ap.com A {V4}; AAAA {V6} is optional", out)

    def test_probes_run_as_the_users_the_firewall_lets_through(self):
        h = base_host()
        h.files["/etc/apt/sources.list.d/ubuntu.sources"] = (
            b"Types: deb\nURIs: http://archive.ubuntu.com/ubuntu/\nSuites: resolute\n\n"
            b"Types: deb\nURIs: http://security.ubuntu.com/ubuntu/\n# URIs: http://old.example/\n"
            b"Types: deb\nURIs: https://ppa.launchpadcontent.net/x/y/ubuntu\n")
        h.dirs.add("/etc/apt/sources.list.d")
        run(h, "preflight", "--host", "out1.b3ap.com")
        users = {(u, c["kind"], c["host"], c.get("port")) for u, cs in h.probe_log for c in cs}
        self.assertIn(("root", "tcp", "smtp.mailbox.example", 465), users)     # no alert user yet
        self.assertIn(("_apt", "tcp", "ppa.launchpadcontent.net", 443), users)
        self.assertIn(("_apt", "tcp", "archive.ubuntu.com", 80), users)
        self.assertIn(("root", "ntp", "ntp.ubuntu.com", None), users)
        self.assertNotIn("old.example", json.dumps(h.probe_log))
        # once apply has created the alert user, the alert port is tested as that user
        h.answers[("getent", "passwd", "hostctl-alert")] = Result(0, "hostctl-alert:x:998:998::/:/usr/sbin/nologin\n")
        h.probe_log.clear()
        run(h, "preflight", "--host", "out1.b3ap.com")
        self.assertIn(("hostctl-alert", "tcp", "smtp.mailbox.example", 465),
                      {(u, c["kind"], c["host"], c.get("port")) for u, cs in h.probe_log for c in cs})

    def test_mirrors_time_and_resolvers_that_do_not_answer(self):
        h = base_host()
        h.probe_down[("archive.ubuntu.com", 80)] = [["91.189.91.81", "timeout"]]
        h.probe_down[("ntp", "ntp.ubuntu.com")] = [["185.125.190.56", "timeout"]]
        for r in ("9.9.9.9", "1.1.1.1", "2620:fe::fe", "2606:4700:4700::1111"):
            h.dns_down[r] = TimeoutError()
        self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 1)
        out = text(h)
        self.assertIn("[missing]      outbound to the package mirrors", out)
        self.assertIn("Without it no security updates arrive.", out)
        self.assertIn("[missing]      time: an NTP answer from ntp.ubuntu.com (UDP 123): no (185.125.190.56 timeout)", out)
        self.assertIn("[missing]      the public resolvers of the name check (UDP and TCP 53): none answers", out)
        self.assertIn("[cannot check] the name: out1.b3ap.com: no public resolver answered", out)

    def test_the_alert_mailbox_set_up_is_ok(self):
        h = base_host()
        h.files[alerts.CONFIG_FILE] = b"{}"
        h.files[alerts.PASSWORD_FILE] = b"x\n"
        run(h, "preflight", "--host", "out1.b3ap.com")
        self.assertIn("[ok]           the alert mailbox is set up on this host", text(h))
        self.assertNotIn("check these yourself", text(h))

    def test_preflight_is_root_only_and_needs_a_known_host(self):
        h = base_host()
        h.uid = 1000
        self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 1)
        self.assertIn("preflight must run as root", text(h))
        h = base_host()
        self.assertEqual(run(h, "preflight", "--host", "nope.b3ap.com"), 1)
        self.assertIn("not in the inventory", text(h))
        h = base_host()
        h.names = {"ubuntu"}
        self.assertEqual(run(h, "preflight"), 1)
        self.assertIn("Which inventory host is this?", text(h))


class MailRolesTest(unittest.TestCase):
    def test_mail_out_ready(self):
        h = mail_host()
        self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 0, text(h))
        out = text(h)
        self.assertIn("[ok]           outbound TCP 25 (mail to other servers, as root, to gmail-smtp-in.l.google.com): reachable", out)
        self.assertIn(f"[ok]           SPF of b3ap.com allows {V4}, {V6}", out)
        self.assertIn("[ok]           DMARC of b3ap.com: v=DMARC1; p=none", out)
        self.assertIn("[later]        DKIM: comes with the mail-out role", out)
        self.assertIn("[ok]           MX of b3ap.com: 10 in1.b3ap.com", out)
        self.assertIn("later, when that role goes live:\n  - DKIM: comes with the mail-out role", out)
        self.assertIn("ready to run apply", out)

    def test_mail_out_today_port_25_blocked_spf_without_ipv6_no_dmarc_mx_elsewhere(self):
        h = mail_host()
        h.probe_down[("gmail-smtp-in.l.google.com", 25)] = [["142.250.27.26", "timeout"]]
        h.dns_records[("b3ap.com", "TXT")] = [("b3ap.com", "TXT", f"v=spf1 ip4:{V4} ~ip6:{V6} -all")]
        h.dns_records[("_dmarc.b3ap.com", "TXT")] = []
        h.dns_records[("b3ap.com", "MX")] = [("b3ap.com", "MX", (0, "b3ap-com.mail.protection.outlook.com"))]
        self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 1)
        out = text(h)
        self.assertIn("[missing]      outbound TCP 25 (mail to other servers, as root, to gmail-smtp-in.l.google.com): "
                      "no connection (142.250.27.26 timeout)", out)
        self.assertIn(f"[missing]      SPF of b3ap.com does not list {V6}", out)       # ~ip6 is not a pass
        self.assertIn(f"Enter in that TXT record, before the all at the end: ip6:{V6}.", out)
        self.assertIn("[missing]      DMARC of b3ap.com: no record", out)
        self.assertIn('Enter: _dmarc.b3ap.com TXT "v=DMARC1; p=none" to start', out)
        self.assertIn("[later]        MX of b3ap.com: now 0 b3ap-com.mail.protection.outlook.com; when in1.b3ap.com "
                      "goes live it has to be b3ap.com MX 10 in1.b3ap.com", out)
        summary = out[out.index("--- preflight summary"):]
        self.assertLess(summary.index("unlock outbound TCP 25"), summary.index("SPF of b3ap.com: add"))
        self.assertIn("  - MX of b3ap.com: 10 in1.b3ap.com, when in1.b3ap.com goes live", summary)

    def test_no_spf_record_at_all(self):
        h = mail_host()
        h.dns_records[("b3ap.com", "TXT")] = [("b3ap.com", "TXT", "MS=ms1")]
        run(h, "preflight", "--host", "out1.b3ap.com")
        self.assertIn(f'Enter: b3ap.com TXT "v=spf1 ip4:{V4} ip6:{V6} -all"', text(h))

    def test_outbound_25_after_apply_cannot_be_checked_from_the_host(self):
        h = mail_host()
        h.answers[("nft", "list", "table", "inet", "hostctl")] = Result(0, "table inet hostctl {}")
        run(h, "preflight", "--host", "out1.b3ap.com")
        self.assertIn("[cannot check] outbound TCP 25 (mail to other servers, as root, to gmail-smtp-in.l.google.com): "
                      "hostctl's firewall opens outbound 25 only with the mail-out role", text(h))
        self.assertNotIn(25, [c.get("port") for _, cs in h.probe_log for c in cs])

    def test_mail_in(self):
        h = mail_host("in1.b3ap.com")
        h.dns_records[("b3ap.com", "MX")] = [("b3ap.com", "MX", (0, "b3ap-com.mail.protection.outlook.com"))]
        run(h, "preflight", "--host", "in1.b3ap.com")
        out = text(h)
        self.assertIn("[cannot check] inbound TCP 25 from outside: not checkable from this host itself", out)
        self.assertIn("Test-NetConnection in1.b3ap.com -Port 25 (Windows) or nc -vz in1.b3ap.com 25", out)
        self.assertIn("[later]        MX of b3ap.com: now 0 b3ap-com.mail.protection.outlook.com", out)
        self.assertNotIn("SPF", out)
        self.assertIn("  - the server provider's confirmation that inbound TCP 25 to in1.b3ap.com is unlocked", out)


class ReverseZoneTest(unittest.TestCase):
    """A mail host: reverse DNS is needed, and a provider zone that does not answer comes first."""

    def test_servfail_is_the_provider_zone_and_comes_first(self):
        h = mail_host()
        h.dns_records[(PTR4, "PTR")] = "SERVFAIL"
        h.dns_records[("_dmarc.b3ap.com", "TXT")] = []
        h.probe_down[("gmail-smtp-in.l.google.com", 25)] = [["142.250.27.26", "timeout"]]
        self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 1)
        out = text(h)
        self.assertIn(f"[missing]      reverse DNS of {V4}: the provider's reverse zone 32.114.37.in-addr.arpa (37.114.32.0/24) does not "
                      "answer (9.9.9.9: SERVFAIL; 1.1.1.1: SERVFAIL; 2620:fe::fe: SERVFAIL; 2606:4700:4700::1111: SERVFAIL)", out)
        self.assertIn("Only the server provider can fix this: ask their support to repair the reverse zone "
                      "32.114.37.in-addr.arpa (37.114.32.0/24), whose name servers do not answer.", out)
        summary = out[out.index("--- preflight summary"):].splitlines()
        self.assertEqual(summary[2], "  1. ask the server provider's support to repair the reverse zone 32.114.37.in-addr.arpa (37.114.32.0/24) "
                                     "(its name servers do not answer) (days: the server provider's support)")
        self.assertIn("unlock outbound TCP 25", summary[3])
        self.assertIn("DMARC", summary[4])

    def test_a_timeout_from_resolvers_that_answer_other_names_is_the_provider_zone(self):
        h = mail_host()
        h.dns_records[(PTR4, "PTR")] = "TIMEOUT"
        h.dns_records[(PTR6, "PTR")] = "TIMEOUT"
        self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 1)
        out = text(h)
        self.assertIn(f"[missing]      reverse DNS of {V4}: the provider's reverse zone 32.114.37.in-addr.arpa (37.114.32.0/24) does not answer "
                      "(the resolvers answer other names in this run, but not this one: 9.9.9.9: timed out after 8 s; "
                      "1.1.1.1: timed out after 8 s)", out)
        self.assertIn(f"[missing]      reverse DNS of {V6}: the provider's reverse zone "
                      "e.c.3.8.8.1.0.0.0.c.8.e.4.0.a.2.ip6.arpa (2a04:e8c0:18:83ce::/64) does not answer", out)
        # the longer wait, and only two resolvers per address: up to 4 x 8 s
        self.assertEqual(h.dns_timeouts, [preflight.REVERSE_TIMEOUT_S] * 4)
        summary = out[out.index("--- preflight summary"):].splitlines()
        self.assertIn("repair the reverse zone 32.114.37.in-addr.arpa (37.114.32.0/24)", summary[2])
        self.assertIn("repair the reverse zone e.c.3.8.8.1.0.0.0.c.8.e.4.0.a.2.ip6.arpa (2a04:e8c0:18:83ce::/64)", summary[3])

    def test_resolvers_that_answer_nothing_is_cannot_check(self):
        h = mail_host()
        for r in ("9.9.9.9", "1.1.1.1", "2620:fe::fe", "2606:4700:4700::1111"):
            h.dns_down[r] = TimeoutError()
        run(h, "preflight", "--host", "out1.b3ap.com")
        out = text(h)
        self.assertIn(f"[cannot check] reverse DNS of {V4}: no public resolver answered", out)
        self.assertNotIn("reverse zone", out)

    def test_mail_host_without_reverse_entry(self):
        h = mail_host()
        h.dns_records[(PTR6, "PTR")] = "NXDOMAIN"
        self.assertEqual(run(h, "preflight", "--host", "out1.b3ap.com"), 1)
        out = text(h)
        self.assertIn(f"[missing]      reverse DNS of {V6}: no entry", out)
        self.assertIn(f"  1. reverse DNS of {V6}: out1.b3ap.com (up to hours: you, in the server provider's panel)", out)


class ApplyRunsPreflightFirstTest(unittest.TestCase):
    def test_apply_shows_preflight_first_and_goes_on(self):
        h = base_host()
        h.probe_down[("smtp.mailbox.example", 465)] = [["192.0.2.25", "timeout"]]
        h.replies = [*ALERT_REPLIES, "out1.b3ap.com"]
        self.assertEqual(run(h, "apply"), 0, text(h))
        out = text(h)
        self.assertLess(out.index("--- preflight for out1.b3ap.com"), out.index("[ok]       running as root"))
        self.assertIn("preflight: 1 item(s) outside this host to do (above); apply goes on, check decides", out)
        self.assertIn("apply done", out)

    def test_an_unknown_host_or_a_broken_inventory_is_said_once_by_check(self):
        h = base_host()
        h.names = {"ubuntu"}
        h.replies = []
        self.assertEqual(run(h, "apply"), 1)
        self.assertEqual(text(h).count("Which inventory host is this?"), 1)
        self.assertNotIn("--- preflight for", text(h))
        h = base_host()
        h.files[f"{TOOL}/inventory.yaml"] = b"version: 1\n"
        self.assertEqual(run(h, "apply", "--host", "out1.b3ap.com"), 1)
        self.assertEqual(text(h), "[FAIL] inventory: missing setting(s): alerts, hosts")

    def test_dry_run_shows_it_too_and_changes_nothing(self):
        h = base_host()
        h.dry_run = True
        self.assertEqual(run(h, "apply", "--dry-run"), 0, text(h))
        self.assertIn("--- preflight summary for out1.b3ap.com", text(h))
        self.assertEqual(h.changes, [])


if __name__ == "__main__":
    unittest.main()
