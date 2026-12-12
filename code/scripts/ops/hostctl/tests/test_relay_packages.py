import hashlib
import io
import json
import tarfile
import unittest
from unittest import mock

from fakes import FakeHost, inventory
from hostctl_lib import pins
from hostctl_lib.relay_checks import PGDG_SOURCE_FILE, STATE_FILE, run_checks
from hostctl_lib.relay_packages import (
    CREATECLUSTER_FILE, KEY_FILE, PREFERENCES_FILE, StepError, apply_step2, candidates, preferences_text,
    primary_fingerprints, review_plan, simulation,
)
from hostctl_lib.system import Result

FPR = pins.PGDG_KEY_FINGERPRINT
GPG_OK = f"pub:-:4096:1:7FCC7D46ACCC4CF8:1:::-:::scESC::::::23::0:\nfpr:::::::::{FPR}:\nuid:-::::1::x::PostgreSQL Debian Repository::::::::::0:\n"
GPG_OTHER = "pub:-:4096:1:0000000000000000:1:::-:::scESC:\nfpr:::::::::0000000000000000000000000000000000000000:\n"

V = {"24.04": "pgdg24.04", "26.04": "pgdg26.04"}


def policy(rel):
    return "\n".join([
        f"postgresql-18:\n  Installed: (none)\n  Candidate: 18.7-1.{rel}+5",
        f"postgresql-client-18:\n  Installed: (none)\n  Candidate: 18.7-1.{rel}+5",
        f"patroni:\n  Installed: (none)\n  Candidate: 4.1.5-3.{rel}+1",
        f"pgbackrest:\n  Installed: (none)\n  Candidate: 2.60.1-1.{rel}+1",
        f"libpq5:\n  Installed: 18.1-1\n  Candidate: 18.7-1.{rel}+2",
    ]) + "\n"


def sim(rel, extra=""):
    return (
        f"Inst libpq5 [18.1-1] (18.7-1.{rel}+2 apt.postgresql.org:resolute-pgdg [amd64])\n"
        f"Inst postgresql-common (297.{rel}+1 apt.postgresql.org:resolute-pgdg [all])\n"
        f"Inst postgresql-18 (18.7-1.{rel}+5 apt.postgresql.org:resolute-pgdg [amd64])\n"
        "Inst python3-etcd (0.4.5-6 Ubuntu:26.04/resolute [all])\n"
        f"Inst patroni (4.1.5-3.{rel}+1 apt.postgresql.org:resolute-pgdg [all])\n"
        "Conf postgresql-18 (x)\n" + extra
    )


def etcd_tarball(arch="amd64", extra=None, link_etcd=False):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for b in pins.ETCD_BINARIES:
            name = f"etcd-v{pins.ETCD_VERSION}-linux-{arch}/{b}"
            if b == "etcd" and link_etcd:
                ti = tarfile.TarInfo(name)
                ti.type = tarfile.SYMTYPE
                ti.linkname = "/bin/sh"
                tf.addfile(ti)
                continue
            data = f"binary {b}".encode()
            ti = tarfile.TarInfo(name)
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
        for name, data in (extra or {}).items():
            ti = tarfile.TarInfo(name)
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
    return buf.getvalue()


def ready_host(ubuntu="26.04", tar=None, dry_run=False):
    rel = V[ubuntu]
    h = FakeHost(ubuntu, dry_run=dry_run)
    tar = tar if tar is not None else etcd_tarball()
    h.downloads[pins.PGDG_KEY_URL] = b"-----BEGIN PGP PUBLIC KEY BLOCK-----\nfake\n"
    h.downloads[pins.etcd_url("amd64")] = tar
    h.answers.update({
        ("gpg",): Result(0, GPG_OK),
        ("apt-get", "update"): Result(0),
        ("apt-cache", "policy"): Result(0, policy(rel)),
        ("apt-get", "install", "-s"): Result(0, sim(rel)),
        ("apt-get", "install", "-y"): Result(0),
        ("apt-mark", "hold"): Result(0),
        ("dpkg-query", "-W", "-f", "${Package}\t${Version}\n"): Result(0, (
            f"postgresql-18\t18.7-1.{rel}+5\npostgresql-client-18\t18.7-1.{rel}+5\npatroni\t4.1.5-3.{rel}+1\n"
            f"pgbackrest\t2.60.1-1.{rel}+1\nlibpq5\t18.7-1.{rel}+2\n")),
        ("pg_lsclusters", "--no-header"): Result(0, ""),
        ("systemctl", "is-active"): Result(3),
        (f"{pins.ETCD_INSTALL_DIR}/etcd", "--version"): Result(0, f"etcd Version: {pins.ETCD_VERSION}\nGit SHA: x\n"),
        ("useradd",): Result(0),
    })
    return h, hashlib.sha256(tar).hexdigest()


def runs(h):
    return [c[1] for c in h.changes if c[0] == "run"]


class ParsingTest(unittest.TestCase):
    def test_primary_fingerprint_is_the_fpr_after_pub_only(self):
        colons = GPG_OK + "sub:-:4096:1:AAAA:1:::::e:\nfpr:::::::::AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA:\n"
        self.assertEqual(primary_fingerprints(colons), [FPR])
        self.assertEqual(primary_fingerprints(GPG_OK + GPG_OTHER), [FPR, "0" * 40])

    def test_candidates(self):
        c = candidates(policy("pgdg26.04"))
        self.assertEqual(c["patroni"], "4.1.5-3.pgdg26.04+1")
        self.assertEqual(c["libpq5"], "18.7-1.pgdg26.04+2")

    def test_simulation_and_review(self):
        inst, remv = simulation(sim("pgdg26.04") + "Remv postgresql-16 [16.4]\n"
                                "Inst openssl [3.0.1] (3.0.2 Ubuntu:26.04/resolute-updates [amd64])\n"
                                "Inst pgdg-keyring (2018.2 apt.postgresql.org:resolute-pgdg [all])\n")
        self.assertIn(("libpq5", "18.1-1", "18.7-1.pgdg26.04+2", "apt.postgresql.org:resolute-pgdg [amd64]"), inst)
        problems = review_plan(inst, remv)
        self.assertIn("apt would remove postgresql-16", problems)
        self.assertTrue(any("upgrade openssl" in p for p in problems))
        self.assertTrue(any("pgdg-keyring" in p and "from PGDG" in p for p in problems))
        self.assertFalse(any("libpq5" in p for p in problems))

    def test_preferences_take_nothing_from_pgdg_but_the_pins(self):
        t = preferences_text("24.04")
        self.assertIn('Package: *\nPin: origin "apt.postgresql.org"\nPin-Priority: -1', t)
        self.assertIn("Package: postgresql-18 postgresql-client-18 libpq5\nPin: version 18.7-*.pgdg24.04+*\nPin-Priority: 990", t)
        self.assertIn("Package: patroni\nPin: version 4.1.5-*.pgdg24.04+*", t)
        self.assertIn("Package: pgbackrest\nPin: version 2.60.1-*.pgdg24.04+*", t)
        self.assertIn("Package: postgresql-common postgresql-client-common postgresql-common-dev\n", t)
        self.assertNotIn("1001", t)


class StepTwoTest(unittest.TestCase):
    def apply(self, h, sha):
        with mock.patch.dict(pins.ETCD_SHA256, {"amd64": sha}):
            apply_step2(h)

    def test_installs_the_pinned_set_on_26_04(self):
        h, sha = ready_host("26.04")
        self.apply(h, sha)
        self.assertEqual(h.files[KEY_FILE][:10], b"-----BEGIN")
        self.assertIn(b"Suites: resolute-pgdg\n", h.files[PGDG_SOURCE_FILE])
        self.assertIn(f"Signed-By: {KEY_FILE}".encode(), h.files[PGDG_SOURCE_FILE])
        self.assertIn(b"create_main_cluster = false", h.files[CREATECLUSTER_FILE])
        self.assertIn(b"pgdg26.04+*", h.files[PREFERENCES_FILE])
        install = [r for r in runs(h) if r[:3] == ("apt-get", "install", "-y")][0]
        self.assertIn("postgresql-18=18.7-1.pgdg26.04+5", install)
        self.assertIn("patroni=4.1.5-3.pgdg26.04+1", install)
        self.assertIn("pgbackrest=2.60.1-1.pgdg26.04+1", install)
        self.assertIn("python3-etcd", install)
        self.assertIn(("apt-mark", "hold", *pins.SERVER_PACKAGES), runs(h))
        for b in pins.ETCD_BINARIES:
            self.assertEqual(h.files[f"{pins.ETCD_INSTALL_DIR}/{b}"], f"binary {b}".encode())
            self.assertIn(("write", f"{pins.ETCD_INSTALL_DIR}/{b}", 0o755), h.changes)
        self.assertTrue(any(r[0] == "useradd" and r[-1] == "etcd" for r in runs(h)))
        self.assertIn(("write", STATE_FILE, 0o600), h.changes)
        state = json.loads(h.files[STATE_FILE])
        self.assertEqual(state["etcd"], {"version": pins.ETCD_VERSION, "sha256": sha, "dir": pins.ETCD_INSTALL_DIR, "user_created": True})
        self.assertEqual(state["packages"]["patroni"], "4.1.5-3.pgdg26.04+1")
        self.assertIn(("rmtree", "/tmp/hostctl-test"), h.changes)

    def test_works_on_24_04(self):
        h, sha = ready_host("24.04")
        self.apply(h, sha)
        self.assertIn(b"Suites: noble-pgdg\n", h.files[PGDG_SOURCE_FILE])

    def test_check_passes_again_after_the_step(self):
        h, sha = ready_host("26.04")
        self.apply(h, sha)
        h.answers[("getent", "passwd", "etcd")] = Result(0, "etcd:x:997:\n")
        h.answers[("getent", "passwd", "postgres")] = Result(0, "postgres:x:110:\n")
        h.answers[("dpkg-query", "-W", "-f", "${Package}\t${Status}\t${Version}\n")] = Result(0, (
            "postgresql-18\tinstall ok installed\t18.7-1.pgdg26.04+5\npostgresql-common\tinstall ok installed\t297.pgdg26.04+1\n"
            "patroni\tinstall ok installed\t4.1.5-3.pgdg26.04+1\npgbackrest\tinstall ok installed\t2.60.1-1.pgdg26.04+1\n"))
        h.commands.add("pg_lsclusters")
        h.dirs.add(pins.ETCD_INSTALL_DIR)
        with mock.patch.dict(pins.ETCD_SHA256, {"amd64": sha}):
            rep = run_checks(h, inventory(), "/etc/wrdesk-relay/inventory.yaml", "/tool")
        self.assertEqual([f.text for f in rep.failures], [])

    def test_a_second_run_changes_nothing_but_the_package_lists(self):
        h, sha = ready_host("26.04")
        self.apply(h, sha)
        h.answers[("getent", "passwd", "etcd")] = Result(0, "etcd:x:997:\n")
        h.changes.clear()
        self.apply(h, sha)
        kinds = {c[0] for c in h.changes}
        self.assertNotIn("download", kinds)
        self.assertFalse(any(c[0] == "write" and c[1] != STATE_FILE for c in h.changes))
        self.assertFalse(any(r[0] == "useradd" for r in runs(h)))

    def test_a_key_with_another_fingerprint_installs_nothing(self):
        h, sha = ready_host()
        h.answers[("gpg",)] = Result(0, GPG_OTHER)
        with self.assertRaisesRegex(StepError, "expected exactly " + FPR):
            self.apply(h, sha)
        self.assertNotIn(KEY_FILE, h.files)
        self.assertEqual(runs(h), [])

    def test_a_key_file_with_two_primary_keys_is_refused(self):
        h, sha = ready_host()
        h.answers[("gpg",)] = Result(0, GPG_OK + GPG_OTHER)
        with self.assertRaises(StepError):
            self.apply(h, sha)
        self.assertNotIn(KEY_FILE, h.files)

    def test_versions_the_repository_no_longer_offers_stop_before_install(self):
        h, sha = ready_host()
        h.answers[("apt-cache", "policy")] = Result(0, policy("pgdg26.04").replace("4.1.5-3", "4.1.6-1"))
        with self.assertRaisesRegex(StepError, "patroni: candidate 4.1.6-1"):
            self.apply(h, sha)
        self.assertFalse(any(r[:3] == ("apt-get", "install", "-y") for r in runs(h)))

    def test_a_plan_that_removes_or_upgrades_other_packages_is_refused(self):
        h, sha = ready_host()
        h.answers[("apt-get", "install", "-s")] = Result(0, sim("pgdg26.04", "Remv postgresql-16 [16.4]\n"))
        with self.assertRaisesRegex(StepError, "apt would remove postgresql-16"):
            self.apply(h, sha)
        self.assertFalse(any(r[:3] == ("apt-get", "install", "-y") for r in runs(h)))

    def test_a_created_cluster_or_a_running_patroni_stops(self):
        h, sha = ready_host()
        h.answers[("pg_lsclusters", "--no-header")] = Result(0, "18 main 5432 online postgres /var/lib/postgresql/18/main\n")
        with self.assertRaisesRegex(StepError, "cluster was created"):
            self.apply(h, sha)
        h, sha = ready_host()
        h.answers[("systemctl", "is-active")] = Result(0)
        with self.assertRaisesRegex(StepError, "patroni.service is running"):
            self.apply(h, sha)

    def test_an_etcd_tarball_with_another_checksum_installs_nothing(self):
        h, _ = ready_host()
        with self.assertRaisesRegex(StepError, "does not match the pin"):
            self.apply(h, "0" * 64)
        self.assertFalse(any(p.startswith(pins.ETCD_INSTALL_DIR) for p in h.files))

    def test_only_regular_files_are_taken_from_the_tarball(self):
        tar = etcd_tarball(link_etcd=True)
        h, sha = ready_host(tar=tar)
        with self.assertRaisesRegex(StepError, "not a regular file"):
            self.apply(h, sha)
        tar = etcd_tarball(extra={"../../etc/cron.d/x": b"evil", f"etcd-v{pins.ETCD_VERSION}-linux-amd64/README.md": b"r"})
        h, sha = ready_host(tar=tar)
        self.apply(h, sha)
        self.assertFalse(any("cron" in p or p.endswith("README.md") for p in h.files))

    def test_dry_run_changes_nothing_and_shows_the_files(self):
        h, sha = ready_host(dry_run=True)
        self.apply(h, sha)
        # Only its own temporary directory is removed.
        self.assertEqual([c for c in h.changes if c != ("rmtree", "/tmp/hostctl-test")], [])
        out = "\n".join(h.lines)
        self.assertIn(f"{PREFERENCES_FILE}: Pin-Priority: -1", out)
        self.assertIn("would download PGDG signing key", out)
        self.assertIn(f"would download etcd {pins.ETCD_VERSION}", out)
        self.assertIn("would create the system user etcd", out)


if __name__ == "__main__":
    unittest.main()
