import unittest

from basehost import SECOND_SSH, fresh, inventory, relay_inventory
from hostctl_lib import firewall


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
        # outbound open, the alert user first
        self.assertIn("type filter hook output priority filter; policy accept;", text)
        self.assertIn('meta skuid "hostctl-alert" tcp dport 465 accept', text)

    def test_roles_add_no_rules_yet(self):
        inv = relay_inventory()
        self.assertEqual(firewall.role_rules(inv, inv.host("out1.b3ap.com")), ([], []))


class ConfirmSshTest(unittest.TestCase):
    def test_from_outside_in_a_new_session(self):
        h = fresh()
        h.environ["SSH_CONNECTION"] = SECOND_SSH
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 0)
        self.assertIn(firewall.CONFIRM_FILE, h.files)

    def test_refused_without_ssh_from_this_host_or_with_a_wrong_code(self):
        h = fresh()
        h.environ = {}
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 1)
        h.environ["SSH_CONNECTION"] = "127.0.0.1 5000 127.0.0.1 22"
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 1)
        h.environ["SSH_CONNECTION"] = "37.114.32.42 5000 37.114.32.42 22"
        self.assertEqual(firewall.confirm_ssh(h, "0a1b2c3d"), 1)
        h.environ["SSH_CONNECTION"] = SECOND_SSH
        self.assertEqual(firewall.confirm_ssh(h, "not-the-code"), 1)
        self.assertNotIn(firewall.CONFIRM_FILE, h.files)


if __name__ == "__main__":
    unittest.main()
