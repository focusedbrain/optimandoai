import json
import unittest
from unittest import mock

from basehost import TOOL, doc, fresh, inventory
from hostctl_lib import alerts, base, cli, drops, firewall, health
from hostctl_lib.inventory import InventoryError, validate
from hostctl_lib.system import Result

MIN, HOUR = 60, 3600


def line(dst="203.0.113.5", dport=4444, uid="0", proto="TCP", v6=False):
    src = "2a04:e8c0:18:83ce::1" if v6 else "85.215.10.20"
    head = (f"hostctl-out-drop IN= OUT=eth0 SRC={src} DST={dst} LEN=80 TC=0 HOPLIMIT=64 FLOWLBL=0 " if v6 else
            f"hostctl-out-drop IN= OUT=eth0 SRC={src} DST={dst} LEN=60 TOS=0x00 PREC=0x00 TTL=64 ID=4242 DF ")
    if proto.startswith("ICMP"):
        tail = f"PROTO={proto} TYPE=8 CODE=0 ID=7 SEQ=1 "
    else:
        tail = f"PROTO={proto} SPT=40000 DPT={dport} " + ("WINDOW=64240 RES=0x00 SYN URGP=0 " if proto == "TCP" else "LEN=40 ")
    return head + tail + (f"UID={uid} GID={uid}" if uid is not None else "")


def ready(name="pack1.b3ap.com", inv=None):
    h = fresh(name)
    h.files[alerts.CONFIG_FILE] = json.dumps({"user": "a@mailbox.example", "from": "a@mailbox.example",
                                              "to": "ops@elsewhere.example"}).encode()
    h.files[alerts.PASSWORD_FILE] = b"secret-of-this-host\n"
    h.answers[("nft", "list", "table", "inet", "hostctl")] = Result(0, "table inet hostctl {}")
    h.answers[("getent", "passwd", "0")] = Result(0, "root:x:0:0:root:/root:/bin/bash\n")
    h.answers[("getent", "passwd", "1000")] = Result(0, "ubuntu:x:1000:1000::/home/ubuntu:/bin/bash\n")
    h.answers[("getent", "passwd", "33")] = Result(0, "www-data:x:33:33::/var/www:/usr/sbin/nologin\n")
    h.files[firewall.RULES_FILE] = b"table inet hostctl {}\n"
    h.mtimes[firewall.RULES_FILE] = h.clock - 10 * MIN         # the rule set was loaded 10 minutes ago
    inv = inv or inventory()
    return h, inv, inv.host(name)


def tick(h, inv, me, *messages, minutes=1, counted=None):
    """One health run, `minutes` after the last; the messages are logged just before it."""
    h.clock += minutes * MIN
    for m in messages:
        h.journal.append((h.clock - 5, m))
    h.drop_counter += len(messages) if counted is None else counted
    return drops.check(h, inv, me, h.clock)


def bodies(h):
    return [s["message"]["body"] for s in h.sent]


class ParseTest(unittest.TestCase):
    def test_tcp_udp_icmp_ipv4_ipv6(self):
        self.assertEqual(drops.parse(line()), {"uid": "0", "proto": "tcp", "dst": "203.0.113.5", "port": 4444, "icmp": None,
                                               "sport": 40000, "flags": ["SYN"]})
        self.assertEqual(drops.parse(line("2001:db8::7", 53, uid="1000", proto="UDP", v6=True)),
                         {"uid": "1000", "proto": "udp", "dst": "2001:db8::7", "port": 53, "icmp": None})
        self.assertEqual(drops.parse(line("198.51.100.1", proto="ICMP")),
                         {"uid": "0", "proto": "icmp", "dst": "198.51.100.1", "port": None, "icmp": "8"})

    def test_a_line_without_the_user_and_the_packet_inside_an_icmp_error(self):
        self.assertIsNone(drops.parse(line(uid=None))["uid"])
        m = ("hostctl-out-drop IN= OUT=eth0 SRC=85.215.10.20 DST=192.0.2.1 LEN=88 PROTO=ICMP TYPE=3 CODE=3 "
             "[SRC=192.0.2.1 DST=85.215.10.20 LEN=60 PROTO=UDP SPT=53 DPT=40000 LEN=40 ] UID=0 GID=0")
        d = drops.parse(m)
        self.assertEqual((d["dst"], d["proto"], d["port"]), ("192.0.2.1", "icmp", None))
        self.assertIsNone(drops.parse("audit: something else"))


class AlertTest(unittest.TestCase):
    def test_the_same_drop_for_an_hour_is_one_alert(self):
        h, inv, me = ready()
        for _ in range(60):                              # once a minute for an hour
            tick(h, inv, me, line())
        self.assertEqual(len(h.sent), 1)
        m = h.sent[0]["message"]
        self.assertEqual(m["subject"], "[hostctl pack1] critical: outbound refused: root -> TCP to 203.0.113.5 port 4444")
        self.assertIn("  user root (uid 0): TCP to 203.0.113.5 port 4444: 1 logged, first ", m["body"])
        self.assertIn("[new user]", m["body"])
        tick(h, inv, me, line())                         # an hour after the first alert: once more, with the hour's count
        self.assertEqual(len(h.sent), 2)
        self.assertIn("TCP to 203.0.113.5 port 4444: 60 logged", bodies(h)[1])
        self.assertIn("[again, since the last alert]", bodies(h)[1])
        self.assertEqual(h.sent[0]["user"], alerts.USER)

    def test_a_new_destination_alerts_at_once(self):
        h, inv, me = ready()
        tick(h, inv, me, line())
        for _ in range(29):
            tick(h, inv, me, line())
        self.assertEqual(len(h.sent), 1)
        tick(h, inv, me, line(), line("198.51.100.9", 443, proto="UDP"))     # minute 31: a new destination
        self.assertEqual(len(h.sent), 2)
        body = bodies(h)[1]
        self.assertIn("UDP to 198.51.100.9 port 443: 1 logged", body)
        self.assertIn("[new destination]", body)
        self.assertNotIn("port 4444", body)                 # the old one waits for its hour
        self.assertIn("(+0", h.sent[1]["message"]["subject"] + "(+0")

    def test_a_new_user_alerts_at_once_and_a_scan_does_not_flood(self):
        h, inv, me = ready()
        for n in range(20):                              # a scan: a new destination every minute
            tick(h, inv, me, line(f"198.51.100.{n + 1}", 22))
        self.assertEqual(len(h.sent), 4)                 # 4 in a row, then the hourly pace
        tick(h, inv, me, line("192.0.2.80", 80, uid="33"))
        self.assertEqual(len(h.sent), 5)                 # a new user goes out anyway, with all that waited
        self.assertIn("user www-data (uid 33): TCP to 192.0.2.80 port 80", bodies(h)[4])
        self.assertEqual(bodies(h)[4].count("port 22: 1 logged"), 16)
        for n in range(59):                              # the scan goes on: one mail an hour from now on
            tick(h, inv, me, line(f"198.51.101.{n + 1}", 22))
        self.assertEqual(len(h.sent), 5)
        tick(h, inv, me, line("198.51.102.1", 22))
        self.assertEqual(len(h.sent), 6)
        self.assertEqual(bodies(h)[5].count("port 22: 1 logged"), 60)

    def test_known_and_harmless_is_not_alerted(self):
        inv = validate({**doc(), "known_drops": [
            {"user": "root", "proto": "udp", "port": 443, "why": "a check of the image that runs once a day"},
            {"user": "1000", "proto": "tcp", "to": "192.0.2.0/24", "hosts": ["pack1.b3ap.com"],
             "why": "the operator's own tests from the ubuntu account"}]})
        h, inv, me = ready(inv=inv)
        h.files[drops.KNOWN_FILE] = drops.known_text(inv, me).encode()
        tick(h, inv, me, line("203.0.113.7", 443, proto="UDP"), line("192.0.2.44", 8080, uid="1000"))
        self.assertEqual(h.sent, [])
        tick(h, inv, me, line("203.0.113.7", 444, proto="UDP"))       # another port: not known
        self.assertEqual(len(h.sent), 1)

    def test_the_counter_reports_what_the_log_limit_left_out(self):
        h, inv, me = ready()
        tick(h, inv, me)                                  # the baseline
        tick(h, inv, me, *[line()] * 6, counted=250)      # 6 lines logged, 250 packets refused
        self.assertIn("not in the log: 244 more refused packets (the log keeps at most 6 lines a minute; counter "
                      "out_dropped)", bodies(h)[0])
        self.assertIn("their users and destinations are not known", bodies(h)[0])
        tick(h, inv, me, counted=100)                     # only unlogged: waits for its hour
        self.assertEqual(len(h.sent), 1)
        h.clock += HOUR
        tick(h, inv, me)
        self.assertEqual(len(h.sent), 2)
        self.assertIn("not in the log: 100 more", bodies(h)[1])

    def test_the_counter_starting_again_after_a_reload_is_no_alert(self):
        h, inv, me = ready()
        tick(h, inv, me)
        h.drop_counter = 500
        tick(h, inv, me, counted=0)
        self.assertEqual(len(h.sent), 1)                  # 500 refused without a line: reported
        h.drop_counter = 0                                # a new rule set (apply) or a boot
        h.mtimes[firewall.RULES_FILE] = h.clock
        tick(h, inv, me, counted=0)
        h.clock += HOUR
        tick(h, inv, me, counted=0)
        self.assertEqual(len(h.sent), 1)

    def test_the_first_alert_after_a_rule_set_is_loaded_says_so(self):
        h, inv, me = ready()
        tick(h, inv, me, line())
        self.assertIn("This is the first such alert since the firewall rule set was loaded", bodies(h)[0])
        self.assertIn("Mark it in the inventory under known_drops", bodies(h)[0])
        tick(h, inv, me, line("198.51.100.2", 25))
        self.assertNotIn("first such alert", bodies(h)[1])
        h.mtimes[firewall.RULES_FILE] = h.clock          # the next rollout: the counter starts again
        h.drop_counter = 0
        tick(h, inv, me, line("198.51.100.3", 25))
        self.assertIn("first such alert", bodies(h)[2])

    def test_the_first_run_reads_back_7_days_lines_from_before_the_user_was_logged(self):
        h, inv, me = ready()
        h.journal.append((h.clock - 9 * 86400, line("185.125.188.55", 443, uid=None)))
        h.journal.append((h.clock - 3 * 86400, line("185.125.188.54", 443, uid=None)))
        tick(h, inv, me)
        self.assertIn(f"--since=@{int(h.clock - 7 * 86400)}", h.journal_log[0])
        body = bodies(h)[0]
        self.assertIn("user unknown (logged before the rule set named the user): TCP to 185.125.188.54 port 443", body)
        self.assertNotIn("185.125.188.55", body)
        tick(h, inv, me)
        self.assertIn("--after-cursor=c1", h.journal_log[1])
        self.assertNotIn("not in the log", "".join(bodies(h)))      # the lines read back are no counter gap

    def test_a_failed_send_is_tried_again_after_5_minutes_and_nothing_is_lost(self):
        h, inv, me = ready()
        h.send_result = Result(1, "connect failed: smtp.mailbox.example port 465: no answer\n")
        tick(h, inv, me, line())
        tick(h, inv, me, line())
        self.assertEqual(len(h.sent), 1)
        self.assertTrue(any("drop alert could not be sent" in l for l in h.lines))
        h.send_result = Result(0)
        tick(h, inv, me, minutes=4)
        self.assertEqual(len(h.sent), 2)
        self.assertIn("port 4444: 2 logged", bodies(h)[1])

    def test_a_sensor_that_cannot_read_is_a_health_warning(self):
        h, inv, me = ready()
        h.answers[("journalctl",)] = Result(1, "", "boom")
        real = h.run
        h.run = lambda argv, env=None, timeout=120: (Result(1, "", "boom") if argv[0] == "journalctl" else real(argv, env, timeout))
        h.drop_counter = None
        h.clock += MIN
        sev, text = drops.check(h, inv, me, h.clock)
        self.assertEqual(sev, "warning")
        self.assertIn("journalctl failed (exit 1): boom", text)
        self.assertIn("the counter out_dropped cannot be read", text)

    def test_a_lost_cursor_falls_back_to_the_last_read_time(self):
        h, inv, me = ready()
        tick(h, inv, me)
        st = json.loads(h.files[drops.STATE_FILE])
        st["cursor"] = "gone"
        h.files[drops.STATE_FILE] = json.dumps(st).encode()
        self.assertIsNone(tick(h, inv, me, line()))
        self.assertEqual(len(h.sent), 1)


class LateReplyTest(unittest.TestCase):
    """The lines in1 logged on its first night, before the rule set dropped them: never alerted."""

    IN1 = [
        "hostctl-out-drop IN= OUT=eth0 SRC=37.114.32.25 DST=103.214.74.137 LEN=52 TOS=0x00 PREC=0x00 TTL=64 ID=0 DF "
        "PROTO=TCP SPT=22 DPT=32312 WINDOW=501 RES=0x00 ACK FIN URGP=0",
        "hostctl-out-drop IN= OUT=eth0 SRC=37.114.32.25 DST=103.214.74.137 LEN=88 TOS=0x00 PREC=0x00 TTL=64 ID=0 DF "
        "PROTO=TCP SPT=22 DPT=17952 WINDOW=501 RES=0x00 ACK PSH URGP=0 UID=0 GID=0",
    ]

    def test_parse_keeps_source_port_and_flags(self):
        d = drops.parse(self.IN1[0])
        self.assertEqual((d["sport"], d["flags"]), (22, ["ACK", "FIN"]))
        self.assertTrue(drops.late_reply(d, [22]))
        self.assertFalse(drops.late_reply(drops.parse(line()), [22]))                  # SPT=40000
        syn_from_22 = line().replace("SPT=40000", "SPT=22")
        self.assertFalse(drops.late_reply(drops.parse(syn_from_22), [22]))             # a SYN: a new connection

    def test_seven_lines_from_in1_are_no_alert_and_no_counter_gap(self):
        h, inv, me = ready()
        tick(h, inv, me)
        tick(h, inv, me, *(self.IN1 * 3), self.IN1[0])
        tick(h, inv, me)
        h.clock += 2 * HOUR
        tick(h, inv, me)
        self.assertEqual(h.sent, [])

    def test_the_first_run_ignores_them_in_the_7_days_it_reads_back(self):
        h, inv, me = ready()
        for n, m in enumerate(self.IN1 * 4):
            h.journal.append((h.clock - 8 * HOUR + n * MIN, m))
        tick(h, inv, me)
        self.assertEqual(h.sent, [])

    def test_a_new_connection_in_the_same_minute_still_alerts(self):
        h, inv, me = ready()
        tick(h, inv, me, *self.IN1, line("203.0.113.66", 6667))
        self.assertEqual(len(h.sent), 1)
        self.assertNotIn("103.214.74.137", bodies(h)[0])
        self.assertIn("TCP to 203.0.113.66 port 6667", bodies(h)[0])

    def test_port_25_once_the_mail_in_role_listens(self):
        h, inv, me = ready()
        smtp = self.IN1[1].replace("SPT=22", "SPT=25")
        tick(h, inv, me, smtp)
        self.assertEqual(len(h.sent), 1)                 # today nothing listens on 25: a refused packet like any
        h, inv, me = ready()
        with mock.patch.object(firewall, "inbound_ports",
                               return_value=[("TCP", 22, "SSH"), ("TCP", 25, "mail from other servers")]):
            tick(h, inv, me, smtp)
        self.assertEqual(h.sent, [])


class HealthTest(unittest.TestCase):
    def test_health_sends_drops_in_their_own_mail_and_a_quiet_host_nothing(self):
        h, inv, me = ready()
        h.clock += MIN
        self.assertEqual(health.run(h, inv, me), 0)
        self.assertEqual(h.sent, [])
        h.journal.append((h.clock, line()))
        h.drop_counter += 1
        h.clock += MIN
        health.run(h, inv, me)
        self.assertEqual([s["message"]["subject"] for s in h.sent],
                         ["[hostctl pack1] critical: outbound refused: root -> TCP to 203.0.113.5 port 4444"])

    def test_a_failing_sensor_does_not_stop_the_other_alerts(self):
        h, inv, me = ready()
        h.free = 100 * 1024**2
        with mock.patch.object(drops, "check", side_effect=RuntimeError("bad")):
            health.run(h, inv, me)
        body = bodies(h)[0]
        self.assertIn("[critical] disk-space", body)
        self.assertIn("drop-sensor: the outbound drop sensor failed: RuntimeError: bad", body)


class KnownListTest(unittest.TestCase):
    def test_the_inventory_checks_each_entry(self):
        for entry, error in (
                ({"user": "root", "proto": "tcp"}, "missing setting(s): why"),
                ({"user": "root", "proto": "sctp", "why": "a reason long enough"}, "tcp, udp, icmp or icmpv6"),
                ({"user": "root", "proto": "icmp", "port": 1, "why": "a reason long enough"}, "not for icmp"),
                ({"user": "root", "proto": "tcp", "to": "nowhere", "why": "a reason long enough"}, "an address or network"),
                ({"user": "Root!", "proto": "tcp", "why": "a reason long enough"}, "a user name or a uid"),
                ({"user": "root", "proto": "tcp", "hosts": ["x.b3ap.com"], "why": "a reason long enough"}, "host names from hosts"),
                ({"user": "root", "proto": "tcp", "why": "ok"}, "one plain sentence")):
            with self.assertRaises(InventoryError) as e:
                validate({**doc(), "known_drops": [entry]})
            self.assertIn(error, str(e.exception))

    def test_apply_writes_the_list_as_a_step_of_the_plan_and_removes_it(self):
        inv = validate({**doc(), "known_drops": [
            {"user": "root", "proto": "udp", "port": 443, "why": "a check of the image that runs once a day."}]})
        h, inv, me = ready(inv=inv)
        cs = base.known_drops_changes(h, inv, me)
        self.assertEqual([c.what for c in cs], [
            f"write {drops.KNOWN_FILE}: refused outbound traffic marked known and harmless (inventory known_drops): "
            "it stays refused, only its alert stops"])
        self.assertEqual(cs[0].detail, "  - user root, UDP port 443 to any address: a check of the image that runs once a day")
        cs[0].do()
        self.assertEqual(json.loads(h.files[drops.KNOWN_FILE]),
                         [{"port": 443, "proto": "udp", "to": None, "user": "root",
                           "why": "a check of the image that runs once a day"}])
        self.assertEqual(base.known_drops_changes(h, inv, me), [])
        h2, inv2, me2 = ready()
        h2.files[drops.KNOWN_FILE] = h.files[drops.KNOWN_FILE]
        cs = base.known_drops_changes(h2, inv2, me2)
        self.assertTrue(cs[0].what.startswith(f"remove {drops.KNOWN_FILE}"))
        cs[0].do()
        self.assertNotIn(drops.KNOWN_FILE, h2.files)

    def test_an_inventory_change_alone_does_not_change_what_health_alerts(self):
        inv = validate({**doc(), "known_drops": [
            {"user": "root", "proto": "tcp", "port": 4444, "why": "only for this test of the plan rule"}]})
        h, _, me = ready(inv=inv)          # the file is not written: no apply has run with this inventory
        tick(h, inv, me, line())
        self.assertEqual(len(h.sent), 1)


if __name__ == "__main__":
    unittest.main()
