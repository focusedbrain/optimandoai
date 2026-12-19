import json
import unittest
from unittest import mock

import nftsim
from basehost import SECOND_SSH, fresh, inventory, relay_inventory
from hostctl_lib import dns, firewall
from hostctl_lib.system import Result

MAIL_PORTS = (25, 465, 587, 2525)
OTHER_USERS = ("root", "0", "_apt", "systemd-resolve", "systemd-network", "systemd-timesync", "www-data",
               "nobody", "postfix", "ubuntu")
SOMEWHERE4, SOMEWHERE6 = "203.0.113.80", "2001:db8::80"


def rules(port=587, tls="starttls", cloud_init=True, name="pack1.b3ap.com"):
    inv = inventory(alerts={"smtp_host": "smtp.mailbox.example", "smtp_port": port, "tls": tls})
    return firewall.render(inv, inv.host(name), cloud_init=cloud_init)


def out(text, **packet):
    return nftsim.verdict(text, "output", **packet)


class RenderTest(unittest.TestCase):
    def test_the_rule_set(self):
        inv = inventory()
        text = firewall.render(inv, inv.host("pack1.b3ap.com"))
        self.assertTrue(text.startswith("#!/usr/sbin/nft -f\n"))
        # one atomic replace of hostctl's table only; fail2ban's is never named in a rule
        self.assertIn("table inet hostctl\ndelete table inet hostctl\ntable inet hostctl {\n", text)
        self.assertNotIn("flush ruleset", text)
        self.assertNotIn("f2b-table\n", text.split("{", 1)[1])
        self.assertIn("type filter hook input priority filter; policy drop;", text)
        # port 22 from anywhere, after loopback and replies; no forward chain (the base role does not route)
        body = text.splitlines()
        self.assertLess(body.index('\t\tct state established,related accept'),
                        body.index('\t\ttcp dport 22 accept comment "ssh: keys only, from any address"'))
        self.assertNotIn("hook forward", text)
        self.assertIn("nd-neighbor-solicit", text)
        # outbound: drop unless listed, refused at once and logged at the end
        self.assertIn("type filter hook output priority filter; policy drop;", text)
        self.assertIn('meta skuid "hostctl-alert" tcp dport 465 accept', text)
        self.assertTrue(text.endswith('\t\tlimit rate 6/minute burst 10 packets log prefix "hostctl-out-drop " level info '
                                      'flags skuid\n'
                                      '\t\tcounter name "out_dropped" reject with icmpx type admin-prohibited\n\t}\n}\n'))
        # the counter every refused packet goes through, declared before the chains that name it
        self.assertIn("table inet hostctl {\n\tcounter out_dropped {\n\t\tpackets 0 bytes 0\n\t}\n\tchain input {", text)

    def test_hosts_without_the_relay_role_get_no_role_rules(self):
        inv = inventory()
        self.assertEqual(firewall.role_rules(inv, inv.host("out1.b3ap.com")), ([], []))
        inv = relay_inventory()
        self.assertEqual(firewall.role_rules(inv, inv.host("main.invalid")), ([], []))


class RelayRulesTest(unittest.TestCase):
    """The relay role's rules (condition 1: the relay's uid sends nothing but loopback)."""
    MAIN = "198.51.100.77"

    def text(self, backup=False):
        from relayhost import BACKUP, relay_doc
        from hostctl_lib.inventory import validate
        inv = validate(relay_doc(**({"backup_repository": BACKUP} if backup else {})))
        return firewall.render(inv, inv.host("out1.b3ap.com"), cloud_init=True, local={"main_ipv4": self.MAIN})

    def test_the_relay_user_cannot_open_any_outbound_connection(self):
        for backup in (False, True):
            text = self.text(backup)
            targets = [(4, SOMEWHERE4), (4, "10.77.0.2"), (4, self.MAIN), (4, "9.9.9.9"), (4, firewall.METADATA_V4),
                       (6, SOMEWHERE6), (6, "2620:fe::fe")]
            for family, addr in targets:
                for proto in ("tcp", "udp"):
                    for port in (22, 25, 53, 67, 80, 123, 443, 465, 547, 587, 4460, 5432, 7500, 51820):
                        for state in ("new", "established", "related", "invalid"):
                            for sport in (40000, 51820, 443):
                                v = out(text, user="51249", proto=proto, dport=port, sport=sport, daddr=addr,
                                        family=family, state=state, flags={"syn"})
                                self.assertEqual(v, "reject", (backup, family, addr, proto, port, state, sport))
                for icmp, proto in (("echo-request", "icmp"), ("echo-request", "icmpv6"), ("nd-neighbor-solicit", "icmpv6")):
                    self.assertEqual(out(text, user="51249", proto=proto, icmp=icmp, daddr=addr, family=family), "reject")
            # what the relay needs: loopback, to its database, nginx and the login keys
            self.assertEqual(out(text, user="51249", proto="tcp", dport=5432, daddr="127.0.0.1", oif="lo"), "accept")
            # the one thing root may: 443, which the relay's uid may not
            self.assertEqual(out(text, user="root", proto="tcp", dport=443, daddr=SOMEWHERE4), "accept")
        # the relay's rule comes right after loopback, before every rule that names no user
        lines = [l.strip() for l in self.text().splitlines()]
        at = lines.index('oif "lo" accept')
        self.assertTrue(lines[at + 1].startswith("meta skuid 51249 limit rate 6/minute"))
        self.assertTrue(lines[at + 2].startswith('meta skuid 51249 counter name "out_dropped" reject'))

    def test_tunnel_key_release_and_backup(self):
        text = self.text()
        # inbound: HTTPS and the challenge from anywhere; the tunnel from main only
        for port in (80, 443):
            self.assertEqual(nftsim.verdict(text, "input", proto="tcp", dport=port, saddr=SOMEWHERE4), "accept")
        self.assertEqual(nftsim.verdict(text, "input", proto="udp", dport=51820, saddr=self.MAIN), "accept")
        self.assertEqual(nftsim.verdict(text, "input", proto="udp", dport=51820, saddr=SOMEWHERE4), "drop")
        # outbound: root to the key release inside the tunnel; nobody else, nowhere else
        self.assertEqual(out(text, user="root", proto="tcp", dport=7500, daddr="10.77.0.2"), "accept")
        self.assertEqual(out(text, user="www-data", proto="tcp", dport=7500, daddr="10.77.0.2"), "reject")
        self.assertEqual(out(text, user="root", proto="tcp", dport=7500, daddr=SOMEWHERE4), "reject")
        # the tunnel's own packets (no user: the kernel sends them) to main only
        self.assertEqual(out(text, proto="udp", sport=51820, dport=40001, daddr=self.MAIN), "accept")
        self.assertEqual(out(text, proto="udp", sport=51820, dport=40001, daddr=SOMEWHERE4), "reject")
        # pgBackRest (postgres) reaches 443 only with a repository in the inventory
        self.assertEqual(out(text, user="postgres", proto="tcp", dport=443, daddr=SOMEWHERE4), "reject")
        self.assertEqual(out(self.text(True), user="postgres", proto="tcp", dport=443, daddr=SOMEWHERE4), "accept")
        # nginx answers on 80 and 443, never opens a connection itself
        self.assertEqual(out(text, user="www-data", proto="tcp", dport=443, daddr=SOMEWHERE4), "reject")
        # late replies of the web server are dropped like sshd's; its first packet out (SYN) is logged
        self.assertEqual(out(text, user="root", proto="tcp", sport=443, dport=50000, daddr=SOMEWHERE4,
                             flags={"ack", "fin"}, state="invalid"), "drop")

    def test_main_address_only_with_the_answer_kept_on_the_host(self):
        from relayhost import relay_doc
        from hostctl_lib import link
        from hostctl_lib.inventory import validate
        inv = validate(relay_doc())
        me = inv.host("out1.b3ap.com")
        text = firewall.render(inv, me)
        self.assertNotIn("51820 accept", text)            # nothing to name the tunnel's source by yet
        text = firewall.render(inv, me, local={"main_ipv4": self.MAIN})
        shown = link.redact(text, inv, {"main_ipv4": self.MAIN})
        self.assertNotIn(self.MAIN, shown)
        self.assertIn(f"ip saddr {link.MAIN_IPV4_SHOWN} udp dport 51820", shown)
        lines = firewall.provider_lines(inv, me)
        self.assertIn("  UDP 51820: tunnel from main (from main's IPv4 only)", lines)
        self.assertNotIn(self.MAIN, "\n".join(lines))

    def test_every_outbound_rule_has_one_plain_sentence(self):
        inv = inventory()
        rs = firewall.output_rules(inv, inv.host("pack1.b3ap.com"), cloud_init=True)
        text = firewall.render(inv, inv.host("pack1.b3ap.com"), cloud_init=True)
        for r in rs:
            self.assertTrue(r.says.endswith(".") and "\n" not in r.says, r.says)
            for line in r.nft:
                self.assertIn(f"\t\t{line}\n", text)
        self.assertEqual(len(rs), 14)


class OutboundTest(unittest.TestCase):
    """What the output chain lets out, read from the rendered rule set."""

    def test_no_user_but_hostctl_alert_reaches_a_mail_port(self):
        for port, tls in ((587, "starttls"), (465, "implicit")):
            text = rules(port, tls)
            for user in OTHER_USERS:
                for dport in MAIL_PORTS:
                    for family, daddr in ((4, SOMEWHERE4), (6, SOMEWHERE6), (4, "9.9.9.9")):
                        self.assertEqual(out(text, user=user, proto="tcp", dport=dport, family=family, daddr=daddr),
                                         "reject", (user, dport, daddr))
            # the alert user reaches its own port only
            for dport in MAIL_PORTS:
                self.assertEqual(out(text, user="hostctl-alert", proto="tcp", dport=dport, daddr=SOMEWHERE4),
                                 "accept" if dport == port else "reject", (tls, dport))
            # nor any other port, and no DNS of its own: its lookups go through the local resolver
            self.assertEqual(out(text, user="hostctl-alert", proto="tcp", dport=443, daddr=SOMEWHERE4), "reject")
            self.assertEqual(out(text, user="hostctl-alert", proto="udp", dport=53, daddr="9.9.9.9"), "reject")
            self.assertEqual(out(text, user="hostctl-alert", proto="udp", dport=53, daddr="127.0.0.53", oif="lo"), "accept")

    def test_what_the_base_role_lets_out(self):
        text = rules()
        allowed = [
            dict(user="www-data", proto="tcp", dport=8080, daddr="127.0.0.1", oif="lo"),       # inside the host
            dict(user="root", proto="tcp", sport=22, dport=40000, daddr=SOMEWHERE4, state="established"),
            dict(user="systemd-resolve", proto="udp", dport=53, daddr=SOMEWHERE4),
            dict(user="systemd-resolve", proto="tcp", dport=53, family=6, daddr=SOMEWHERE6),
            dict(user="systemd-timesync", proto="udp", dport=123, daddr=SOMEWHERE4),
            dict(user="_chrony", proto="tcp", dport=4460, daddr=SOMEWHERE4),
            dict(user="_apt", proto="tcp", dport=80, daddr=SOMEWHERE4),
            dict(user="_apt", proto="tcp", dport=443, family=6, daddr=SOMEWHERE6),
            dict(user="root", proto="tcp", dport=443, daddr="140.82.121.3"),                  # git fetch
            dict(user="root", proto="tcp", dport=80, daddr=firewall.METADATA_V4),               # cloud-init
            dict(user="systemd-network", proto="udp", sport=68, dport=67, daddr="255.255.255.255"),
            dict(user="systemd-network", proto="udp", sport=546, dport=547, family=6, daddr="ff02::1:2"),
            dict(user=None, proto="icmpv6", icmp="nd-neighbor-solicit", family=6, daddr="ff02::1:ff00:1"),
            dict(user=None, proto="icmpv6", icmp="nd-router-solicit", family=6, daddr="ff02::2"),
            dict(user="root", proto="icmp", icmp="echo-request", daddr=SOMEWHERE4),
        ]
        allowed += [dict(user="root", proto=p, dport=53, family=6 if ":" in r else 4, daddr=r)
                    for r in dns.PUBLIC_RESOLVERS for p in ("udp", "tcp")]
        for p in allowed:
            self.assertEqual(out(text, **p), "accept", p)
        refused = [
            dict(user="root", proto="udp", dport=53, daddr="8.8.8.8"),          # DNS elsewhere: only via the resolver
            dict(user="www-data", proto="udp", dport=53, daddr="9.9.9.9"),
            dict(user="root", proto="tcp", dport=80, daddr=SOMEWHERE4),          # plain HTTP: _apt only
            dict(user="www-data", proto="tcp", dport=443, daddr=SOMEWHERE4),
            dict(user="_apt", proto="tcp", dport=21, daddr=SOMEWHERE4),
            dict(user="root", proto="tcp", dport=22, daddr=SOMEWHERE4),          # no SSH out
            dict(user="root", proto="udp", dport=51820, daddr=SOMEWHERE4),       # the tunnel comes with its role
            dict(user="www-data", proto="udp", sport=68, dport=67, daddr="255.255.255.255"),
        ]
        for p in refused:
            self.assertEqual(out(text, **p), "reject", p)

    def test_the_metadata_service_only_with_cloud_init(self):
        p = dict(user="root", proto="tcp", dport=80, daddr=firewall.METADATA_V4)
        self.assertEqual(out(rules(cloud_init=True), **p), "accept")
        self.assertEqual(out(rules(cloud_init=False), **p), "reject")


class LateReplyTest(unittest.TestCase):
    """sshd's late replies to scanners the firewall no longer tracks: dropped before the log line.
    The two kinds in1 logged on its first night: ACK FIN (conntrack: invalid) and ACK PSH (conntrack's
    loose pickup: new)."""

    SCANNER = "103.214.74.137"

    def test_the_rule_and_its_place(self):
        text = rules()
        rule = '\t\ttcp sport 22 tcp flags & (fin|syn|rst|ack) != syn ct state { new, invalid } drop'
        body = text.splitlines()
        self.assertIn(rule, body)
        output = body.index("\tchain output {")
        self.assertEqual(body.index(rule), body.index("\t\tct state established,related accept", output) + 1)
        self.assertLess(body.index(rule), next(i for i, l in enumerate(body) if "log prefix" in l))

    def test_in1s_lines_are_dropped_without_a_log_line(self):
        text = rules()
        for flags, state in (({"ack", "fin"}, "invalid"), ({"ack", "psh"}, "new"), ({"ack"}, "new"),
                             ({"ack", "rst"}, "invalid"), ({"rst"}, "invalid")):
            p = dict(user="root", proto="tcp", sport=22, dport=32312, daddr=self.SCANNER, flags=flags, state=state)
            self.assertEqual(out(text, **p), "drop", p)       # drop, not the log-and-reject at the end

    def test_a_new_connection_always_reaches_the_log(self):
        text = rules()
        for user in OTHER_USERS:
            for sport in (22, 40000):                           # even from port 22, a SYN is a new connection
                p = dict(user=user, proto="tcp", sport=sport, dport=4444, daddr=self.SCANNER, flags={"syn"}, state="new")
                self.assertEqual(out(text, **p), "reject", p)
        refused = [
            dict(user="www-data", proto="tcp", sport=40000, dport=443, daddr=SOMEWHERE4, flags={"ack", "psh"}, state="new"),
            dict(user="root", proto="tcp", sport=2222, dport=4444, daddr=SOMEWHERE4, flags={"ack"}, state="invalid"),
            dict(user="root", proto="udp", sport=22, dport=4444, daddr=SOMEWHERE4, state="new"),
            dict(user="root", proto="tcp", sport=22, dport=4444, daddr=SOMEWHERE6, family=6, flags={"syn"}, state="new"),
        ]
        for p in refused:
            self.assertEqual(out(text, **p), "reject", p)
        # replies of connections that are tracked are accepted before, as always
        self.assertEqual(out(text, user="root", proto="tcp", sport=22, dport=32312, daddr=self.SCANNER,
                             flags={"ack", "psh"}, state="established"), "accept")

    def test_a_role_that_listens_on_25_gets_the_same_rule_for_25(self):
        inv = inventory(alerts={"smtp_host": "smtp.mailbox.example", "smtp_port": 587, "tls": "starttls"})
        me = inv.host("pack1.b3ap.com")
        listening = [("TCP", 22, "SSH"), ("TCP", 25, "mail from other servers"), ("ICMP and ICMPv6", None, "ping")]
        with mock.patch.object(firewall, "inbound_ports", return_value=listening):
            text = firewall.render(inv, me)
            self.assertEqual(firewall.listening_tcp_ports(inv, me), [22, 25])
        self.assertIn("tcp sport { 22, 25 } tcp flags & (fin|syn|rst|ack) != syn ct state { new, invalid } drop", text)
        self.assertEqual(out(text, user="postfix", proto="tcp", sport=25, dport=51000, daddr=self.SCANNER,
                             flags={"ack", "psh"}, state="new"), "drop")
        self.assertEqual(out(text, user="postfix", proto="tcp", sport=40000, dport=25, daddr=self.SCANNER,
                             flags={"syn"}, state="new"), "reject")


class ProviderTest(unittest.TestCase):
    def test_the_provider_list_by_port_only(self):
        inv = inventory(alerts={"smtp_host": "smtp.mailbox.example", "smtp_port": 587, "tls": "starttls"})
        lines = firewall.provider_lines(inv, inv.host("pack1.b3ap.com"))
        text = "\n".join(lines)
        self.assertIn("hostctl never sets it. By port only:", lines[0])
        inbound = text[text.index("inbound, allow:"):text.index("outbound, allow:")]
        self.assertIn("  TCP 22: SSH", inbound)
        outbound = text[text.index("outbound, allow:"):]
        for line in ("  TCP 53: DNS", "  UDP 53: DNS", "  UDP 123: time (NTP)", "  TCP 80: updates (apt)",
                     "  TCP 443: updates (apt), git fetch of hostctl, Ubuntu Pro (root)",
                     "  TCP 587: alert mail (hostctl-alert)", "  TCP 4460: time (NTS key exchange)"):
            self.assertIn(line, outbound)
        for port in (25, 465, 2525):
            self.assertNotIn(f"TCP {port}:", text)
        self.assertIn("in particular outbound TCP 25, 465 and 2525.", text)
        self.assertNotIn(firewall.METADATA_V4, text)   # an address, and inside the provider's network
        self.assertIn("  ICMP and ICMPv6: ping, ICMP errors, IPv6 neighbour discovery", outbound)

    def test_the_last_sentence_names_the_closed_mail_ports(self):
        for port, tls, closed in ((587, "starttls", "TCP 25, 465 and 2525, and 587"), (465, "implicit", "TCP 25, 587 and 2525, and 465")):
            inv = inventory(alerts={"smtp_host": "smtp.mailbox.example", "smtp_port": port, "tls": tls})
            last = firewall.output_rules(inv, inv.host("pack1.b3ap.com"), cloud_init=False)[-1].says
            self.assertIn(f"In particular {closed} for every user except hostctl-alert.", last)


class ConfirmSshTest(unittest.TestCase):
    def waiting(self, since=1_900_000_000.0, code="0a1b2c3d"):
        h = fresh()
        h.environ["SSH_CONNECTION"] = SECOND_SSH
        h.files[firewall.WANTED_FILE] = json.dumps({"code": code, "since": since}).encode()
        h.session_start = since + 20
        return h

    def test_from_outside_in_a_new_session(self):
        h = self.waiting()
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 0)
        data = json.loads(h.files[firewall.CONFIRM_FILE])
        self.assertEqual(data["session_started"], h.session_start)
        self.assertIn("recorded: port 22 answers from 203.0.113.5 in a session opened at", "\n".join(h.lines))

    def test_a_session_opened_before_the_request_is_refused(self):
        h = self.waiting()
        h.session_start = 1_900_000_000.0 - 600
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 1)
        self.assertIn("before the confirmation was asked for", "\n".join(h.lines))
        self.assertIn("Open a new SSH session from your own computer", "\n".join(h.lines))
        self.assertNotIn(firewall.CONFIRM_FILE, h.files)

    def test_refused_when_the_session_start_cannot_be_read_or_nothing_waits(self):
        h = self.waiting()
        h.session_start = None
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 1)
        h = self.waiting()
        del h.files[firewall.WANTED_FILE]
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 1)
        self.assertIn("no hostctl apply on this host waits for this code", "\n".join(h.lines))
        h = self.waiting(code="ffffffff")
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 1)
        self.assertNotIn(firewall.CONFIRM_FILE, h.files)

    def test_refused_without_ssh_from_this_host_or_with_a_wrong_code(self):
        h = self.waiting()
        h.environ = {}
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 1)
        h.environ["SSH_CONNECTION"] = "127.0.0.1 5000 127.0.0.1 22"
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 1)
        h.environ["SSH_CONNECTION"] = "37.114.32.42 5000 37.114.32.42 22"
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 1)
        h.environ["SSH_CONNECTION"] = SECOND_SSH
        self.assertEqual(firewall.confirm_ssh(h, "not-the-code"), 1)
        self.assertNotIn(firewall.CONFIRM_FILE, h.files)

    def test_the_waiting_side_ignores_a_record_without_a_new_session(self):
        h = fresh()
        own = firewall._session(h.env("SSH_CONNECTION"))
        h.files[firewall.CONFIRM_FILE] = json.dumps({"code": "0a1b2c3d", "ssh_connection": SECOND_SSH}).encode()
        self.assertIsNone(firewall._confirmation(h, "0a1b2c3d", own, since=100.0))
        h.files[firewall.CONFIRM_FILE] = json.dumps({"code": "0a1b2c3d", "ssh_connection": SECOND_SSH,
                                                     "session_started": 50.0}).encode()
        self.assertIsNone(firewall._confirmation(h, "0a1b2c3d", own, since=100.0))
        h.files[firewall.CONFIRM_FILE] = json.dumps({"code": "0a1b2c3d", "ssh_connection": SECOND_SSH,
                                                     "session_started": 100.5}).encode()
        self.assertEqual(firewall._confirmation(h, "0a1b2c3d", own, since=100.0), "203.0.113.5")


class ServiceUsersTest(unittest.TestCase):
    def test_a_missing_rule_user_stops_check(self):
        from hostctl_lib import base_checks, facts as factsmod, base
        h = fresh()
        h.answers[("getent", "passwd", "systemd-network")] = Result(2)
        inv = inventory()
        f = factsmod.collect(h, base.PACKAGES)
        rep = base_checks.check_base(h, inv, inv.host("out1.b3ap.com"), f)
        self.assertTrue(any("systemd-network missing" in f.text for f in rep.failures), rep.failures)


if __name__ == "__main__":
    unittest.main()
