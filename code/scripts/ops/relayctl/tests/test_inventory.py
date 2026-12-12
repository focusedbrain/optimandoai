import os
import unittest

from fakes import INVENTORY_DOC, inventory
from relayctl_lib.inventory import InventoryError, load, validate

HERE = os.path.dirname(os.path.abspath(__file__))


def doc(**over):
    d = {k: (dict(v) if isinstance(v, dict) else v) for k, v in INVENTORY_DOC.items()}
    d.update(over)
    return d


class InventoryTest(unittest.TestCase):
    def test_a_complete_inventory_is_accepted(self):
        inv = inventory()
        self.assertEqual(inv.relay_host, "mail-out.example.com")
        self.assertEqual(inv.db_port, 5432)
        self.assertEqual(inv.data_volume.size_gib, 20)
        self.assertEqual(inv.relay_port, 51249)

    def test_defaults_apply_only_to_optional_ports(self):
        d = doc()
        del d["etcd"], d["patroni"]
        d["database"] = {"data_volume": {"file": "/var/lib/wrdesk-relay/x.luks", "size_gib": 5}}
        d["relay"] = {"commit": INVENTORY_DOC["relay"]["commit"], "code_dir": "/opt/c"}
        inv = validate(d)
        self.assertEqual((inv.db_port, inv.etcd_client_port, inv.etcd_peer_port, inv.patroni_rest_port, inv.relay_port),
                         (5432, 2379, 2380, 8008, 51249))

    def test_unknown_settings_are_refused(self):
        with self.assertRaisesRegex(InventoryError, "unknown setting"):
            validate(doc(databse={}))
        d = doc()
        d["relay"] = dict(d["relay"], comit="x")
        with self.assertRaisesRegex(InventoryError, "relay: unknown setting"):
            validate(d)

    def test_missing_settings_are_refused(self):
        d = doc()
        del d["key_release_host"]
        with self.assertRaisesRegex(InventoryError, "missing setting"):
            validate(d)

    def test_relay_and_key_release_host_must_differ(self):
        with self.assertRaisesRegex(InventoryError, "different hosts"):
            validate(doc(key_release_host="MAIL-OUT.example.com"))

    def test_commit_must_be_a_full_hash(self):
        d = doc()
        d["relay"] = dict(d["relay"], commit="3f2689ec")
        with self.assertRaisesRegex(InventoryError, "40-character"):
            validate(d)

    def test_an_unquoted_numeric_hash_is_refused_with_a_hint(self):
        d = doc()
        d["relay"] = dict(d["relay"], commit=0)
        with self.assertRaisesRegex(InventoryError, "in quotes"):
            validate(d)
        try:
            import yaml
        except ImportError:
            self.skipTest("PyYAML not installed here")
        text = "relay:\n  commit: 1234567890123456789012345678901234567890\n"
        self.assertIsInstance(yaml.safe_load(text)["relay"]["commit"], int)

    def test_ports_must_be_distinct_and_valid(self):
        with self.assertRaisesRegex(InventoryError, "own port"):
            validate(doc(etcd={"client_port": 5432}))
        with self.assertRaisesRegex(InventoryError, "port number"):
            validate(doc(patroni={"rest_port": 70000}))
        with self.assertRaisesRegex(InventoryError, "port number"):
            validate(doc(patroni={"rest_port": True}))

    def test_paths_must_be_absolute(self):
        d = doc()
        d["relay"] = dict(d["relay"], code_dir="opt/code")
        with self.assertRaisesRegex(InventoryError, "absolute"):
            validate(d)
        d = doc(database={"data_volume": {"file": "/var/lib/../x", "size_gib": 1}})
        with self.assertRaisesRegex(InventoryError, "absolute"):
            validate(d)

    def test_replicas_and_backup_repository_are_not_built_yet(self):
        with self.assertRaisesRegex(InventoryError, "replicas are not built yet"):
            validate(doc(replicas=[{"host": "r1"}]))
        with self.assertRaisesRegex(InventoryError, "backup_repository: not built yet"):
            validate(doc(backup_repository={"type": "s3"}))

    def test_the_example_file_is_valid(self):
        try:
            import yaml  # noqa: F401
        except ImportError:
            self.skipTest("PyYAML not installed here (python3-yaml on the relay host)")
        path = os.path.join(os.path.dirname(HERE), "inventory.example.yaml")
        with open(path, encoding="utf-8") as f:
            text = f.read()
        inv = load(path, lambda p: text)
        self.assertEqual(inv.key_release_host, "main.example.com")


if __name__ == "__main__":
    unittest.main()
