"""The relay role in an order a real host accepts, and a stopped run finished by the next one.

Sitting 4 on out1 (c38c4955) stopped at step 7: it enabled wrdesk-relay-patroni.service before
any step had written it. The relay test host now refuses what a real Ubuntu refuses (prereq.py),
so every relay test checks the order; the tests here also stop the run at each of its commands
in turn and check that the next run ends where an uninterrupted run ends, without a second
volume and without a second passphrase once the volume is complete.
"""

import json
import unittest
from unittest import mock

from basehost import ALERT_REPLIES, TOOL
from hostctl_lib import cli, paths, relay, services
from hostctl_lib.relay_checks import STATE_FILE
from hostctl_lib.system import Result
from relayhost import MAIN_IP, MAIN_WG, RelayHost

MAIN_BLOCK = f"hostctl-link main wg={MAIN_WG} tang={'T' * 43}"
VOL = "/var/lib/wrdesk-relay/pgdata.luks"


class Out1(RelayHost):
    """Answers each question by what it asks, so a run may stop anywhere and be run again."""

    def ask(self, prompt):
        self.lines.append(f"<ask> {prompt}")
        if self.replies:
            return super()._reply()
        if "public block" in prompt:
            return MAIN_BLOCK
        if "Type the host name" in prompt:
            return "out1.b3ap.com"
        if relay.NEW_VOLUME_ANSWER in prompt:
            self.asked_new_volume += 1
            return relay.NEW_VOLUME_ANSWER
        if "written down" in prompt:
            return "written down"
        return ""

    asked_new_volume = 0


def run(h, *argv):
    with mock.patch.object(cli, "TOOL_DIR", TOOL):
        return cli.main(list(argv), host=h)


def text(h):
    return "\n".join(h.lines)


def after_first_run() -> Out1:
    """out1 after sittings 1-3: packages, user, tunnel key and firewall; main's block not yet given."""
    h = Out1()
    h.replies = [*ALERT_REPLIES, MAIN_IP, "", "out1.b3ap.com"]
    assert run(h, "apply") == 0, text(h)
    h.lines.clear()
    h.changes.clear()
    return h


def units(h, verb):
    return {k[2] for k, r in h.answers.items() if k[:2] == ("systemctl", verb) and len(k) == 3
            and r.out.strip() == ("enabled" if verb == "is-enabled" else "active")}


def end_state(h) -> dict:
    st = relay.state(h)
    return {
        "enabled": units(h, "is-enabled"), "active": units(h, "is-active"),
        "files": sorted(p for p in h.files if not p.startswith("/tmp/") and p != services.PENDING_FILE),
        "pending": services._read(h),
        "volume": bool(st.get("volume")), "database": sorted(st.get("database", {})),
        "relay": sorted(st.get("relay", {})), "rebooted": h.rebooted, "mounted": relay.mounted(h),
    }


class OrderTest(unittest.TestCase):
    def test_every_unit_exists_before_it_is_enabled_or_started(self):
        h = after_first_run()
        self.assertEqual(run(h, "apply"), 0, text(h))
        enables = [c[1] for c in h.changes if c[0] == "run" and c[1][:2] == ("systemctl", "enable")]
        self.assertIn(("systemctl", "enable", relay.UNIT_PATRONI), enables)
        plan = text(h).split("after port 22 is confirmed from outside:")[1]
        self.assertLess(plan.index(f"write unit {relay.UNIT_PATRONI}"), plan.index(relay.PATRONI_CONF))
        self.assertLess(plan.index(relay.PATRONI_CONF), plan.index(f"({relay.UNIT_PATRONI}): enable it at boot and start"))

    def test_the_fake_refuses_what_out1_refused(self):
        h = after_first_run()
        r = h.prerequisite_error(("systemctl", "enable", relay.UNIT_PATRONI))
        self.assertEqual(r.err, f"Failed to enable unit: Unit {relay.UNIT_PATRONI} does not exist")
        h.files[f"{paths.UNIT_DIR}/{relay.UNIT_PATRONI}"] = relay.patroni_unit().encode()
        h.prerequisite_error(("systemctl", "daemon-reload"))
        self.assertIn(f"Requires={relay.UNIT_VOLUME}: no such unit",
                      h.prerequisite_error(("systemctl", "start", relay.UNIT_PATRONI)).err)
        h.files[f"{paths.UNIT_DIR}/{relay.UNIT_VOLUME}"] = b"[Service]\nExecStart=/usr/local/sbin/hostctl relay-volume open\n"
        h.prerequisite_error(("systemctl", "daemon-reload"))
        self.assertIn(f"EnvironmentFile {relay.PATRONI_ENV} does not exist",
                      h.prerequisite_error(("systemctl", "start", relay.UNIT_PATRONI)).err)


class Out1AfterSitting4Test(unittest.TestCase):
    """What sitting 4 left on out1: steps 1-6 done, patroni.yml written, no Patroni unit."""

    def setUp(self):
        h = self.h = after_first_run()
        h.stop_at = None
        # stop where c38c4955 stopped: at the first systemctl call after patroni.yml
        real = h.prerequisite_error

        def stop_after_patroni_yml(a):
            if relay.PATRONI_CONF in h.files and a[0] == "systemctl" and relay.UNIT_PATRONI in a:
                return Result(1, "", f"Failed to enable unit: Unit {relay.UNIT_PATRONI} does not exist")
            return real(a)
        h.prerequisite_error = stop_after_patroni_yml
        # the old order: patroni.yml before its unit
        def old_order(host, inv, me):
            conf = services.settings_file(host, relay.UNIT_PATRONI, relay.PATRONI_CONF,
                                          relay.patroni_conf(inv, me, False), 0o644, "Patroni settings")
            return conf + services.ensure(host, relay.UNIT_PATRONI, "Patroni and PostgreSQL", planned=conf)
        with mock.patch.object(relay, "patroni_changes", old_order):
            self.assertEqual(run(h, "apply"), 1)
        self.assertIn(f"Unit {relay.UNIT_PATRONI} does not exist", text(h))
        del h.prerequisite_error
        self.made = json.loads(h.files[STATE_FILE])["volume"]
        h.lines.clear()
        h.changes.clear()
        h.asked_new_volume = 0

    def test_the_next_run_writes_the_unit_and_starts_patroni_and_reuses_the_volume(self):
        h = self.h
        self.assertTrue(relay.mounted(h))
        self.assertEqual(run(h, "apply"), 0, text(h))
        out = text(h)
        self.assertIn(f"write unit {relay.UNIT_PATRONI}", out)
        self.assertNotIn(f"write {relay.PATRONI_CONF}", out)        # in place, unchanged
        self.assertIn(("systemctl", "enable", relay.UNIT_PATRONI), [c[1] for c in h.changes if c[0] == "run"])
        self.assertIn(relay.UNIT_PATRONI, units(h, "is-enabled"))
        # the volume: reused, not formatted, no new passphrase, no question
        self.assertEqual(h.asked_new_volume, 0)
        self.assertFalse([c for c in h.changes if c[0] == "input" and c[1][:2] == ("cryptsetup", "luksFormat")])
        self.assertFalse([c for c in h.changes if c[0] == "run" and c[1][0] in ("fallocate", "mkfs.ext4")])
        self.assertNotIn("RECOVERY PASSPHRASE", out)
        self.assertEqual(json.loads(h.files[STATE_FILE])["volume"], self.made)
        # etcd: running, left as it is
        self.assertFalse([c for c in h.changes if c[0] == "run" and relay.UNIT_ETCD in c[1]])

    def test_a_missing_volume_stops_before_any_change(self):
        h = self.h
        del h.files[VOL]
        self.assertEqual(run(h, "apply"), 1)
        self.assertIn(f"the data volume {VOL}, created by hostctl on", text(h))
        self.assertIn("hostctl makes no new, empty volume over it", text(h))
        self.assertIn("apply stopped before any change", text(h))
        self.assertEqual(h.changes, [])
        self.assertEqual(h.asked_new_volume, 0)


class StoppedRunTest(unittest.TestCase):
    """Sitting 4 stopped at each of its commands in turn; the next run must end where an
    uninterrupted run ends."""

    def test_every_stop_is_finished_by_the_next_run(self):
        ref = after_first_run()
        self.assertEqual(run(ref, "apply"), 0, text(ref))
        want = end_state(ref)
        self.assertEqual(want["pending"], {})
        commands = len([c for c in ref.changes if c[0] in ("run", "input")])
        self.assertGreater(commands, 40)
        stops = []
        for n in range(commands):
            with self.subTest(stop_at=n):
                h = after_first_run()
                h.stop_at = n
                self.assertEqual(run(h, "apply"), 1, text(h))
                where = h.stopped_at
                stops.append(where)
                complete = VOL in h.files
                formats = lambda: len([c for c in h.changes if c[0] == "input" and c[1][:2] == ("cryptsetup", "luksFormat")])
                before = formats()
                asked = h.asked_new_volume
                for _ in range(3):
                    h.lines.clear()
                    if run(h, "apply") == 0:
                        break
                else:
                    self.fail(f"stopped at {where}: the next runs do not finish:\n{text(h)[-3000:]}")
                got = end_state(h)
                self.assertEqual(got, want, f"stopped at {where}")
                if complete:      # a complete volume is never made again, and nothing asks for one
                    self.assertEqual(formats(), before, f"stopped at {where}")
                    self.assertEqual(h.asked_new_volume, asked, f"stopped at {where}")
                else:             # a volume is made again only after the question
                    self.assertEqual(formats() - before, h.asked_new_volume - asked, f"stopped at {where}")
                self.assertNotIn(VOL + ".partial", h.files, f"stopped at {where}")
        self.assertEqual(len(stops), commands)
        for step in [("systemctl", "enable", relay.UNIT_PATRONI), ("systemctl", "start", relay.UNIT_PATRONI),
                     ("mv", "-T", VOL + ".partial", VOL), ("systemctl", "reboot")]:
            self.assertIn(step, stops)


if __name__ == "__main__":
    unittest.main()
