import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from unittest import mock

from aptpolicy import offered_pgdg, pgdg_policy, ubuntu_policy
from fakes import FakeHost, inventory
from hostctl_lib import pins
from hostctl_lib.relay_checks import PGDG_SOURCE_FILE, STATE_FILE, run_checks
from hostctl_lib.relay_packages import (
    CREATECLUSTER_FILE, KEY_FILE, PREFERENCES_FILE, StepError, apply_step2, candidates, isolated_apt_options, offer,
    offer_problems,
    preferences_text, primary_fingerprints, review_plan, simulation, version_tables,
)
from hostctl_lib.system import Result

FPR = pins.PGDG_KEY_FINGERPRINT
GPG_OK = f"pub:-:4096:1:7FCC7D46ACCC4CF8:1:::-:::scESC::::::23::0:\nfpr:::::::::{FPR}:\nuid:-::::1::x::PostgreSQL Debian Repository::::::::::0:\n"
GPG_OTHER = "pub:-:4096:1:0000000000000000:1:::-:::scESC:\nfpr:::::::::0000000000000000000000000000000000000000:\n"

V = {"24.04": "pgdg24.04", "26.04": "pgdg26.04"}


def policy(rel):
    return pgdg_policy(rel[4:])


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
        self.assertIn("Package: postgresql-18 postgresql-client-18 libpq5\n"
                      "Pin: version /^18\\.7-[0-9]+\\.pgdg24\\.04\\+[0-9]+$/\nPin-Priority: 990", t)
        self.assertIn("Package: patroni\nPin: version /^4\\.1\\.5-[0-9]+\\.pgdg24\\.04\\+[0-9]+$/", t)
        self.assertIn("Package: pgbackrest\nPin: version /^2\\.60\\.1-[0-9]+\\.pgdg24\\.04\\+[0-9]+$/", t)
        self.assertNotIn("*", t.split("Pin-Priority: -1", 1)[1])          # no glob: apt matches none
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
        self.assertIn(b"Pin: version /^18\\.7-[0-9]+\\.pgdg26\\.04\\+[0-9]+$/", h.files[PREFERENCES_FILE])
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

    def test_the_glob_pin_file_a_stopped_run_left_is_replaced(self):
        h, sha = ready_host("26.04")
        glob = re.sub(r"/\^([0-9.\\]+)-.*\$/", lambda m: m.group(1).replace("\\", "") + "-*.pgdg26.04+*",
                      preferences_text("26.04"))
        h.files[PREFERENCES_FILE] = glob.encode()
        self.apply(h, sha)
        self.assertEqual(h.files[PREFERENCES_FILE].decode(), preferences_text("26.04"))
        self.assertIn(("write", PREFERENCES_FILE, 0o644), h.changes)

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
        offered = {**offered_pgdg("26.04"), "patroni": ["4.1.6-2.pgdg26.04+1"]}
        h.answers[("apt-cache", "policy")] = Result(0, pgdg_policy("26.04", offered))
        with self.assertRaisesRegex(StepError, r"patroni: the repository offers a newer build than the pin "
                                               r"\(4\.1\.6-2\.pgdg26\.04\+1; pinned 4\.1\.5-<n>\.pgdg26\.04\+<m>\)"):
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

# out1, 2026-12-19, after the stopped run: apt-cache policy postgresql-18 patroni pgbackrest (glob pin file).
OUT1_POLICY = """postgresql-18:
  Installed: (none)
  Candidate: 18.7-0ubuntu0.26.04.1
  Version table:
     18.7-1.pgdg26.04+5 -1
         -1 https://apt.postgresql.org/pub/repos/apt resolute-pgdg/main amd64 Packages
     18.7-1.pgdg26.04+2 -1
         -1 https://apt.postgresql.org/pub/repos/apt resolute-pgdg/main amd64 Packages
     18.7-0ubuntu0.26.04.1 500
        500 http://archive.ubuntu.com/ubuntu resolute-updates/main amd64 Packages
        500 http://security.ubuntu.com/ubuntu resolute-security/main amd64 Packages
     18.6-1.pgdg26.04+2 -1
         -1 https://apt.postgresql.org/pub/repos/apt resolute-pgdg/main amd64 Packages
     18.3-1 500
        500 http://archive.ubuntu.com/ubuntu resolute/main amd64 Packages
patroni:
  Installed: (none)
  Candidate: 4.1.0-2
  Version table:
     4.1.6-2.pgdg26.04+1 -1
         -1 https://apt.postgresql.org/pub/repos/apt resolute-pgdg/main amd64 Packages
     4.1.5-3.pgdg26.04+1 -1
         -1 https://apt.postgresql.org/pub/repos/apt resolute-pgdg/main amd64 Packages
     4.1.5-2.pgdg26.04+1 -1
         -1 https://apt.postgresql.org/pub/repos/apt resolute-pgdg/main amd64 Packages
     4.1.0-2 500
        500 http://archive.ubuntu.com/ubuntu resolute/universe amd64 Packages
pgbackrest:
  Installed: (none)
  Candidate: 2.58.0-1
  Version table:
     2.60.1-1.pgdg26.04+1 -1
         -1 https://apt.postgresql.org/pub/repos/apt resolute-pgdg/main amd64 Packages
     2.60.0-1.pgdg26.04+1 -1
         -1 https://apt.postgresql.org/pub/repos/apt resolute-pgdg/main amd64 Packages
     2.59.3-1.pgdg26.04+1 -1
         -1 https://apt.postgresql.org/pub/repos/apt resolute-pgdg/main amd64 Packages
     2.58.0-1 500
        500 http://archive.ubuntu.com/ubuntu resolute/universe amd64 Packages
"""


class OfferTest(unittest.TestCase):
    """The three reasons, each in its own words."""

    def test_out1s_output_the_pinned_builds_are_offered_and_the_pin_file_hid_them(self):
        t = version_tables(OUT1_POLICY)
        self.assertEqual(t["patroni"][1], ("4.1.5-3.pgdg26.04+1", -1, [pins.PGDG_URI]))
        self.assertEqual(t["postgresql-18"][2][2], ["http://archive.ubuntu.com/ubuntu", "http://security.ubuntu.com/ubuntu"])
        problems = offer_problems(OUT1_POLICY, "26.04", "resolute")
        for name, build, cand in (("postgresql-18", "18.7-1.pgdg26.04+5", "18.7-0ubuntu0.26.04.1"),
                                  ("patroni", "4.1.5-3.pgdg26.04+1", "4.1.0-2"),
                                  ("pgbackrest", "2.60.1-1.pgdg26.04+1", "2.58.0-1")):
            self.assertIn(f"{name}: the repository offers the pinned build {build}, but apt does not choose it "
                          f"(priority -1, candidate {cand}): the pin file does not select it, an error in hostctl, "
                          "not in the repository", problems)
        # the two packages that command did not ask for
        self.assertIn("postgresql-client-18: the repository offers nothing for this release "
                      "(resolute-pgdg has no postgresql-client-18)", problems)

    def test_the_same_offer_with_the_regex_pins_is_fine(self):
        self.assertEqual(offer_problems(pgdg_policy("26.04"), "26.04", "resolute"), [])
        self.assertEqual(offer_problems(pgdg_policy("24.04"), "24.04", "noble"), [])

    def test_nothing_for_this_release(self):
        problems = offer_problems(pgdg_policy("26.04", offered={}), "26.04", "resolute")
        self.assertEqual(problems, ["the repository offers nothing for this release: resolute-pgdg (Ubuntu 26.04) has "
                                    "none of postgresql-18, postgresql-client-18, patroni, pgbackrest, libpq5"])

    def test_a_newer_build_than_the_pin(self):
        offered = {**offered_pgdg("26.04"), "pgbackrest": ["2.61.0-1.pgdg26.04+1", "2.60.2-1.pgdg26.04+1"]}
        problems = offer_problems(pgdg_policy("26.04", offered), "26.04", "resolute")
        self.assertEqual(len(problems), 1)
        self.assertTrue(problems[0].startswith("pgbackrest: the repository offers a newer build than the pin "
                                               "(2.61.0-1.pgdg26.04+1, 2.60.2-1.pgdg26.04+1; pinned "
                                               "2.60.1-<n>.pgdg26.04+<m>)"), problems[0])

    def test_only_older_builds(self):
        offered = {**offered_pgdg("26.04"), "patroni": ["4.1.4-1.pgdg26.04+1"]}
        problems = offer_problems(pgdg_policy("26.04", offered), "26.04", "resolute")
        self.assertEqual(problems, ["patroni: the repository offers other builds than the pin (4.1.4-1.pgdg26.04+1; "
                                    "pinned 4.1.5-<n>.pgdg26.04+<m>)"])

    def test_a_build_of_another_release_is_not_the_pin(self):
        offered = {**offered_pgdg("26.04"), "patroni": ["4.1.5-3.pgdg24.04+1"]}
        problems = offer_problems(pgdg_policy("26.04", offered), "26.04", "resolute")
        self.assertTrue(problems and problems[0].startswith("patroni: the repository offers other builds"), problems)


def offer_host(policy_text=None, update=Result(0, "Hit:1 https://apt.postgresql.org/pub/repos/apt resolute-pgdg InRelease\n")):
    h = FakeHost("26.04")
    h.answers.update({
        ("curl",): Result(0),
        ("gpg",): Result(0, GPG_OK),
        ("apt-get", "-o"): update,
        ("apt-cache", "-o"): Result(0, policy_text if policy_text is not None else pgdg_policy("26.04")),
    })
    return h


class OfferCheckTest(unittest.TestCase):
    """offer(): PGDG asked with the files step 2 would write, in an apt setup of its own; nothing on the host."""

    def test_asks_in_a_temporary_apt_setup_and_changes_nothing(self):
        h = offer_host()
        problems, chosen = offer(h, "26.04", "resolute", "amd64")
        self.assertEqual(problems, [])
        self.assertEqual(chosen["patroni"], "4.1.5-3.pgdg26.04+1")
        self.assertEqual(h.changes, [("rmtree", "/tmp/hostctl-test")])
        for path in (KEY_FILE, PGDG_SOURCE_FILE, PREFERENCES_FILE, CREATECLUSTER_FILE):
            self.assertNotIn(path, h.files)
        tmp = "/tmp/hostctl-test"
        self.assertEqual(h.scratch[f"{tmp}/preferences"].decode(), preferences_text("26.04"))
        self.assertIn(f"Signed-By: {tmp}/pgdg.asc\n", h.scratch[f"{tmp}/sources.list.d/pgdg.sources"].decode())
        self.assertFalse(any(p.startswith(tmp) for p in h.files))          # removed after
        update = next(c for c in h.log if c[0] == "apt-get")
        self.assertEqual(update[-1], "update")
        for opt in ("Dir::Etc::sourcelist=/dev/null", f"Dir::Etc::sourceparts={tmp}/sources.list.d",
                    f"Dir::Etc::preferences={tmp}/preferences", f"Dir::State::lists={tmp}/lists",
                    f"Dir::Cache={tmp}/cache", "Dir::State::status=/dev/null"):
            self.assertIn(opt, update)
        curl = next(c for c in h.log if c[0] == "curl")
        self.assertEqual(curl[-3:], ["-o", f"{tmp}/pgdg.asc", pins.PGDG_KEY_URL])

    def test_a_key_already_in_place_is_used(self):
        h = offer_host()
        h.files[KEY_FILE] = b"key"
        offer(h, "26.04", "resolute", "amd64")
        self.assertFalse(any(c[0] == "curl" for c in h.log))
        self.assertIn(f"Signed-By: {KEY_FILE}\n", h.scratch["/tmp/hostctl-test/sources.list.d/pgdg.sources"].decode())

    def test_a_missing_suite_is_nothing_for_this_release(self):
        h = offer_host(update=Result(100, "Err:1 https://apt.postgresql.org/pub/repos/apt resolute-pgdg Release\n  404  Not Found\n",
                                     "E: The repository 'https://apt.postgresql.org/pub/repos/apt resolute-pgdg Release' "
                                     "does not have a Release file.\n"))
        problems, _ = offer(h, "26.04", "resolute", "amd64")
        self.assertEqual(len(problems), 1)
        self.assertTrue(problems[0].startswith("the repository offers nothing for this release: the suite resolute-pgdg "
                                               "(Ubuntu 26.04) does not exist"), problems[0])

    def test_a_refused_signature_is_its_own_reason(self):
        h = offer_host(update=Result(100, "", "W: GPG error: https://apt.postgresql.org/pub/repos/apt resolute-pgdg "
                                     "InRelease: The following signatures couldn't be verified\nE: The repository is not signed.\n"))
        problems, _ = offer(h, "26.04", "resolute", "amd64")
        self.assertTrue(problems[0].startswith("apt cannot read the repository"), problems)
        self.assertIn("GPG error", problems[0])

    def test_apt_3_long_prefixes_count_too(self):
        h = offer_host(update=Result(0, "", "Warning: Failed to fetch https://apt.postgresql.org/pub/repos/apt/dists/"
                                     "resolute-pgdg/InRelease  Could not connect to apt.postgresql.org:443\n"))
        problems, _ = offer(h, "26.04", "resolute", "amd64")
        self.assertTrue(problems[0].startswith("apt cannot read the repository"), problems)

    def test_a_key_with_another_fingerprint(self):
        h = offer_host()
        h.answers[("gpg",)] = Result(0, GPG_OTHER)
        problems, _ = offer(h, "26.04", "resolute", "amd64")
        self.assertIn("expected exactly " + FPR, problems[0])
        self.assertFalse(any(c[0] == "apt-get" for c in h.log))

    def test_the_glob_pins_would_have_been_found(self):
        h = offer_host(OUT1_POLICY)
        problems, _ = offer(h, "26.04", "resolute", "amd64")
        self.assertTrue(any("the pin file does not select it" in p for p in problems), problems)



def _packages_index(offered: dict) -> str:
    return "".join(f"Package: {n}\nVersion: {v}\nArchitecture: amd64\nFilename: pool/{n}_{i}.deb\nSize: 1\n"
                   f"Description: test\n\n" for n, vs in offered.items() for i, v in enumerate(vs))


@unittest.skipUnless(os.name == "posix" and shutil.which("apt-get") and shutil.which("apt-cache"), "needs apt")
class RealAptTest(unittest.TestCase):
    """The pin file as hostctl writes it, read by the real apt of this machine, in the same isolated setup
    offer() uses, against a local repository holding what PGDG offered on out1."""

    def policy(self, pref_text: str, offered: dict) -> str:
        d = tempfile.mkdtemp(prefix="hostctl-aptpin-")
        try:
            for sub in ("repo", "sources.list.d", "preferences.d", "lists/partial", "cache/archives/partial"):
                os.makedirs(f"{d}/{sub}")
            with open(f"{d}/repo/Packages", "w") as f:
                f.write(_packages_index(offered))
            with open(f"{d}/sources.list.d/pgdg.sources", "w") as f:
                f.write(f"Types: deb\nURIs: file:{d}/repo\nSuites: ./\nTrusted: yes\n")
            # a local repository's origin (its site) is empty: the generic rule must name it so
            with open(f"{d}/preferences", "w") as f:
                f.write(pref_text.replace(f'"{pins.PGDG_ORIGIN}"', '""'))
            opts = isolated_apt_options(d) + ["-o", "Debug::NoLocking=1"]
            names = list(pins.SERVER_PACKAGES) + ["libpq5"]
            subprocess.run(["apt-get", *opts, "-qq", "update"], check=True, capture_output=True)
            out = subprocess.run(["apt-cache", *opts, "policy", *names], check=True, capture_output=True,
                                 text=True).stdout
            return out.replace(f"file:{d}/repo", pins.PGDG_URI)
        finally:
            shutil.rmtree(d)

    def test_the_regex_pins_select_the_pinned_builds(self):
        out = self.policy(preferences_text("26.04"), offered_pgdg("26.04"))
        self.assertEqual(offer_problems(out, "26.04", "resolute"), [], out)
        self.assertEqual(candidates(out)["patroni"], "4.1.5-3.pgdg26.04+1")
        self.assertEqual(candidates(out)["postgresql-18"], "18.7-1.pgdg26.04+5")
        self.assertIn("     4.1.6-2.pgdg26.04+1 -1\n", out)                 # the newer build stays out

    def test_the_glob_pins_selected_nothing(self):
        glob = re.sub(r"Pin: version /\^([0-9.\\]+)-.*\$/", lambda m: "Pin: version " + m.group(1).replace("\\", "")
                      + "-*.pgdg26.04+*", preferences_text("26.04"))
        self.assertIn("Pin: version 4.1.5-*.pgdg26.04+*", glob)
        problems = offer_problems(self.policy(glob, offered_pgdg("26.04")), "26.04", "resolute")
        self.assertEqual(len(problems), 5, problems)
        self.assertTrue(all("the pin file does not select it" in p for p in problems), problems)

    def test_a_newer_build_only(self):
        offered = {**offered_pgdg("26.04"), "pgbackrest": ["2.61.0-1.pgdg26.04+1"]}
        problems = offer_problems(self.policy(preferences_text("26.04"), offered), "26.04", "resolute")
        self.assertEqual(len(problems), 1)
        self.assertIn("pgbackrest: the repository offers a newer build than the pin", problems[0])


if __name__ == "__main__":
    unittest.main()
