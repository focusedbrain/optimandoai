import unittest
from unittest import mock

from fakes import inventory
from relayctl_lib import cli, pins
from test_packages import ready_host


@mock.patch.object(cli, "TOOL_DIR", "/tool")
class CliTest(unittest.TestCase):
    def test_apply_stops_on_a_failed_check_and_changes_nothing(self):
        h, _ = ready_host()
        h.uid = 1000
        with mock.patch.object(cli.inventory, "load", return_value=inventory()):
            self.assertEqual(cli.main(["apply"], host=h), 1)
        self.assertEqual(h.changes, [])
        self.assertIn("apply stopped: the check failed; nothing was changed", h.lines)

    def test_apply_runs_step_2_and_names_what_is_not_built(self):
        h, sha = ready_host()
        with mock.patch.object(cli.inventory, "load", return_value=inventory()), mock.patch.dict(pins.ETCD_SHA256, {"amd64": sha}):
            self.assertEqual(cli.main(["apply"], host=h), 0)
        out = "\n".join(h.lines)
        self.assertIn("step 2 done", out)
        self.assertIn("not built yet in this version of relayctl: data volume (step 3)", out)
        self.assertIn("NO BACKUP REPOSITORY CONFIGURED", out)

    def test_a_step_failure_is_reported_and_exits_1(self):
        h, _ = ready_host()
        with mock.patch.object(cli.inventory, "load", return_value=inventory()), mock.patch.dict(pins.ETCD_SHA256, {"amd64": "0" * 64}):
            self.assertEqual(cli.main(["apply"], host=h), 1)
        self.assertIn("apply stopped", h.lines)
        self.assertTrue(any("does not match the pin" in l for l in h.lines))


if __name__ == "__main__":
    unittest.main()
