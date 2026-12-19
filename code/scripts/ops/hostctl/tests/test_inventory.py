import os
import unittest

try:
    import yaml
except ImportError:  # the hosts have python3-yaml; a dev machine may run the tests without it
    yaml = None

from basehost import RELAY_DOC, doc, inventory, relay_inventory
from hostctl_lib.inventory import InventoryError, validate

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def refused(d) -> str:
    with self_raises() as ctx:
        validate(d)
    return str(ctx.exception)


class self_raises:
    def __enter__(self):
        return self

    def __exit__(self, kind, exc, tb):
        if kind is None:
            raise AssertionError("the inventory was accepted")
        self.exception = exc
        return issubclass(kind, InventoryError)


class InventoryTest(unittest.TestCase):
    @unittest.skipIf(yaml is None, "PyYAML not installed")
    def test_the_example_holds_every_section(self):
        inv = validate(yaml.safe_load(open(os.path.join(HERE, "inventory.example.yaml"), encoding="utf-8")))
        self.assertEqual(inv.relay.host, "out1.example.com")
        self.assertEqual(inv.key_release_url(), "http://10.77.0.2:7500")
        self.assertEqual(inv.relay.database.shared_buffers_mb, 512)

    @unittest.skipIf(yaml is None, "PyYAML not installed")
    def test_the_live_inventory_is_valid_and_asks_when_the_smtp_host_is_missing(self):
        d = yaml.safe_load(open(os.path.join(HERE, "inventory.yaml"), encoding="utf-8"))
        inv = validate(d)
        self.assertEqual((inv.alerts.smtp_host, inv.alerts.smtp_port, inv.alerts.tls), ("smtp.web.de", 587, "starttls"))
        self.assertEqual(sorted(inv.hosts), ["in1.b3ap.com", "main.invalid", "out1.b3ap.com", "pack1.b3ap.com"])
        self.assertEqual({n: h.roles for n, h in inv.hosts.items()},
                         {"pack1.b3ap.com": ("base",), "in1.b3ap.com": ("base", "mail-in"),
                          "out1.b3ap.com": ("base", "relay", "mail-out"), "main.invalid": ("main-link",)})
        self.assertEqual(inv.host("out1.b3ap.com").ipv4, "37.114.32.42")
        # main is published by placeholder only; its address is asked on out1
        self.assertTrue(inv.host("main.invalid").ipv4_asked)
        self.assertIsNone(inv.host("main.invalid").ipv4)
        self.assertEqual((inv.relay.host, inv.relay.name, inv.relay.backup_repository),
                         ("out1.b3ap.com", "relay.optirando.com", None))
        d["alerts"]["smtp_host"] = None
        with self.assertRaises(InventoryError) as ctx:
            validate(d)
        self.assertIn("Which SMTP submission host", str(ctx.exception))

    def test_the_mail_roles_need_the_base_role(self):
        d = doc()
        d["hosts"]["in1.b3ap.com"] = {"roles": ["mail-in"]}
        self.assertIn("the mail-in role needs the base role", refused(d))
        d["hosts"]["in1.b3ap.com"] = {"roles": ["base", "mail-in"], "reboot_window": "04:10"}
        self.assertEqual(validate(d).host("in1.b3ap.com").roles, ("base", "mail-in"))

    def test_unknown_settings_and_old_versions_are_refused(self):
        d = doc()
        d["hosts"]["pack1.b3ap.com"]["ssh"] = "from-main"
        self.assertIn("unknown setting(s): ssh", refused(d))
        self.assertIn("version: must be 2", refused(doc(version=1)))

    def test_role_rules(self):
        d = doc()
        d["hosts"]["pack1.b3ap.com"]["roles"] = ["base", "main-link"]
        self.assertIn("Plesk", refused(d))
        d["hosts"]["pack1.b3ap.com"] = {"roles": ["relay"]}
        self.assertIn("needs the base role", refused(d))
        d["hosts"]["pack1.b3ap.com"] = {"roles": ["mail"], "reboot_window": "04:40"}
        self.assertIn("unknown role(s) mail", refused(d))

    def test_the_base_role_needs_a_reboot_window_in_utc(self):
        d = doc()
        del d["hosts"]["pack1.b3ap.com"]["reboot_window"]
        self.assertIn("reboot time", refused(d))
        d["hosts"]["pack1.b3ap.com"]["reboot_window"] = "4:40"
        self.assertIn("reboot time", refused(d))

    def test_exactly_one_relay_host_with_a_main_link(self):
        inv = relay_inventory()
        self.assertEqual(inv.tunnel.client_address, "10.77.0.2")
        self.assertEqual(inv.relay_settings("c" * 40, "/opt/hostctl/checkout/code").key_release_host, "main.invalid")
        d = doc(**RELAY_DOC)
        d["hosts"]["pack1.b3ap.com"] = {"roles": ["base", "relay"], "reboot_window": "04:40"}
        self.assertIn("exactly one relay host", refused(d))
        d = doc(**RELAY_DOC)
        del d["hosts"]["main.invalid"]["ipv4"]
        self.assertIn("accepts the tunnel from it only", refused(d))

    def test_relay_sections_without_a_relay_host_are_refused(self):
        self.assertIn("no host has the relay role", refused(doc(key_release={"port": 7500})))

    def test_addresses_and_alert_ports(self):
        d = doc()
        d["hosts"]["pack1.b3ap.com"]["ipv4"] = "10.1.2.3"
        self.assertIn("public address", refused(d))
        self.assertIn("587 with tls: starttls", refused(doc(alerts={"smtp_host": "smtp.x.example", "smtp_port": 587, "tls": "implicit"})))

    def test_main_is_a_placeholder_and_its_address_is_asked(self):
        from relayhost import BACKUP, relay_doc
        inv = validate(relay_doc())
        main = inv.host("main.invalid")
        self.assertTrue(main.placeholder and main.ipv4_asked)
        self.assertIsNone(main.ipv4)
        self.assertEqual(inv.own_domains(), {"b3ap.com", "optirando.com"})
        # only main may stay unnamed, and only main's address may be asked
        d = relay_doc()
        d["hosts"]["other.invalid"] = {"roles": ["base"]}
        self.assertIn(".invalid", refused(d))
        d = relay_doc()
        d["hosts"]["out1.b3ap.com"]["ipv4"] = "asked"
        self.assertIn("asked", refused(d))
        d = relay_doc()
        d["hosts"]["main.invalid"]["ipv4"] = "10.0.0.5"
        self.assertIn("main.invalid", refused(d))

    def test_backup_repository_and_login_keys(self):
        from relayhost import BACKUP, relay_doc
        self.assertIsNone(validate(relay_doc()).relay.backup_repository)
        r = validate(relay_doc(backup_repository=BACKUP)).relay
        self.assertEqual(r.backup_repository.signature(), "s3://s3.eu-central-2.example.net/wrdesk-relay-backup/relay")
        self.assertEqual(r.oidc.jwks_url, "https://auth.optirando.com/realms/wrdesk/protocol/openid-connect/certs")
        self.assertEqual(r.oidc.audience, "wrdesk-orchestrator")
        for key, bad in (("type", "gcs"), ("full_day", "Sunday"), ("time", "2:30"), ("retention_full", 0),
                         ("path", "relay"), ("bucket", "")):
            self.assertIn("backup_repository", refused(relay_doc(backup_repository={**BACKUP, key: bad})), key)
        self.assertIn("backup_repository", refused(relay_doc(backup_repository={**BACKUP, "secret": "x"})))

    def test_own_domains(self):
        self.assertEqual(inventory().own_domains(), {"b3ap.com"})
        self.assertEqual(relay_inventory().own_domains(), {"b3ap.com", "optirando.com"})


if __name__ == "__main__":
    unittest.main()
