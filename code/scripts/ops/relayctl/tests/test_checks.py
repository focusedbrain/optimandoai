import unittest

from fakes import FakeHost, inventory
from relayctl_lib.checks import run_checks
from relayctl_lib.system import Result

INV_PATH = "/etc/wrdesk-relay/inventory.yaml"


def check(host, inv=None):
    return run_checks(host, inv or inventory(), INV_PATH, "/tool")


def fails(rep):
    return [f.text for f in rep.failures]


def has(rep, level, fragment):
    return any(f.level == level and fragment in f.text for f in rep.findings)


class ChecksTest(unittest.TestCase):
    def test_a_clean_ubuntu_26_04_kvm_host_passes(self):
        h = FakeHost("26.04")
        rep = check(h)
        self.assertEqual(fails(rep), [])
        self.assertTrue(has(rep, "ok", "Ubuntu 26.04 (resolute)"))
        self.assertTrue(has(rep, "ok", "virtualization kvm"))

    def test_ubuntu_24_04_and_bare_metal_pass(self):
        h = FakeHost("24.04")
        h.answers[("systemd-detect-virt",)] = Result(1, "none\n")
        rep = check(h)
        self.assertEqual(fails(rep), [])
        self.assertTrue(has(rep, "ok", "bare metal"))

    def test_other_ubuntu_releases_stop(self):
        h = FakeHost("24.04")
        h.files["/etc/os-release"] = b'ID=ubuntu\nVERSION_ID="22.04"\nVERSION_CODENAME=jammy\nPRETTY_NAME="Ubuntu 22.04"\n'
        self.assertTrue(any("relayctl supports Ubuntu" in t for t in fails(check(h))))

    def test_containers_and_other_hypervisors_stop(self):
        h = FakeHost()
        h.answers[("systemd-detect-virt", "--container")] = Result(0, "lxc\n")
        self.assertTrue(any("container (lxc)" in t for t in fails(check(h))))
        h = FakeHost()
        h.answers[("systemd-detect-virt",)] = Result(0, "openvz\n")
        self.assertTrue(any("virtualization openvz" in t for t in fails(check(h))))

    def test_no_device_mapper_stops(self):
        h = FakeHost()
        h.dirs.discard("/sys/module/dm_crypt")
        h.answers[("modinfo", "-F", "filename", "dm_crypt")] = Result(1, "", "not found")
        self.assertTrue(any("dm-crypt" in t and "cannot be set up" in t for t in fails(check(h))))

    def test_a_module_that_can_be_loaded_counts_as_available(self):
        h = FakeHost()
        h.dirs.discard("/sys/module/loop")
        h.answers[("modinfo", "-F", "filename", "loop")] = Result(0, "/lib/modules/x/loop.ko\n")
        self.assertEqual(fails(check(h)), [])

    def test_runs_only_on_the_relay_host_never_on_the_key_release_host(self):
        h = FakeHost()
        h.names = {"main", "main.example.com"}
        self.assertTrue(any("key release host" in t for t in fails(check(h))))
        h.names = {"other.example.com"}
        self.assertTrue(any("not the relay host" in t for t in fails(check(h))))

    def test_must_be_root_and_files_root_owned(self):
        h = FakeHost()
        h.uid = 1000
        h.owners[INV_PATH] = (1000, 0o644)
        h.owners["/tool"] = (0, 0o777)
        f = fails(check(h))
        self.assertIn("relayctl must run as root", f)
        self.assertTrue(any("inventory" in t and "owned by root" in t for t in f))
        self.assertTrue(any("relayctl checkout" in t for t in f))

    def test_a_used_port_stops_and_names_the_process(self):
        h = FakeHost()
        h.answers[("ss", "-Hltnp")] = Result(0, 'LISTEN 0 244 127.0.0.1:5432 0.0.0.0:* users:(("postgres",pid=1,fd=5))\n')
        self.assertTrue(any("port 5432 (PostgreSQL) is in use: 127.0.0.1:5432 (postgres)" in t for t in fails(check(h))))

    def test_another_postgresql_or_a_cluster_stops(self):
        h = FakeHost()
        h.answers[("dpkg-query", "-W")] = Result(0, "postgresql-16\tinstall ok installed\t16.4-0ubuntu1\n"
                                                    "postgresql-common\tinstall ok installed\t257\n")
        h.commands.add("pg_lsclusters")
        h.answers[("pg_lsclusters", "--no-header")] = Result(0, "16  main    5432 online postgres /var/lib/postgresql/16/main\n")
        h.answers[("getent", "passwd", "postgres")] = Result(0, "postgres:x:110:\n")
        f = fails(check(h))
        self.assertTrue(any("postgresql-16" in t for t in f))
        self.assertTrue(any("clusters exist (16 main)" in t for t in f))
        self.assertFalse(any("owner is unknown" in t for t in f))

    def test_the_pinned_packages_already_installed_pass_others_stop(self):
        h = FakeHost("26.04")
        h.answers[("dpkg-query", "-W")] = Result(0, "postgresql-18\tinstall ok installed\t18.7-1.pgdg26.04+5\n"
                                                    "patroni\tinstall ok installed\t4.0.4-1\n"
                                                    "postgresql-common\tinstall ok installed\t297.pgdg26.04+1\n")
        rep = check(h)
        self.assertTrue(has(rep, "ok", "postgresql-18 18.7-1.pgdg26.04+5 already installed"))
        self.assertTrue(any("patroni 4.0.4-1 is installed, not the pinned" in t for t in fails(rep)))

    def test_a_postgres_user_of_unknown_origin_stops(self):
        h = FakeHost()
        h.answers[("getent", "passwd", "postgres")] = Result(0, "postgres:x:999:\n")
        self.assertTrue(any("owner is unknown" in t for t in fails(check(h))))

    def test_a_foreign_etcd_stops(self):
        h = FakeHost()
        h.answers[("getent", "passwd", "etcd")] = Result(0, "etcd:x:998:\n")
        h.commands.add("etcd")
        f = fails(check(h))
        self.assertTrue(any("user 'etcd'" in t for t in f))
        self.assertTrue(any("etcd binary is on the PATH" in t for t in f))

    def test_an_existing_pgdg_source_outside_relayctl_stops(self):
        h = FakeHost()
        h.files["/etc/apt/sources.list.d/pgdg.list"] = b"deb https://apt.postgresql.org/pub/repos/apt resolute-pgdg main\n"
        h.files["/etc/apt/sources.list.d/old.list"] = b"# deb https://apt.postgresql.org/pub/repos/apt x main\n"
        f = fails(check(h))
        self.assertTrue(any("pgdg.list" in t for t in f))
        self.assertFalse(any("old.list" in t for t in f))

    def test_plesk_is_reported_not_assumed(self):
        h = FakeHost()
        self.assertTrue(has(check(h), "ok", "no Plesk"))
        h.dirs.add("/usr/local/psa")
        rep = check(h)
        self.assertTrue(has(rep, "warn", "Plesk is installed"))
        self.assertEqual(fails(rep), [])

    def test_not_enough_space_stops(self):
        h = FakeHost()
        h.free = 10 * 1024**3
        self.assertTrue(any("needs 20 GiB" in t for t in fails(check(h))))

    def test_the_relay_commit_must_be_in_the_checkout(self):
        h = FakeHost()
        h.answers[("git", "-C", "/opt/wrdesk-relay/code", "cat-file", "-e")] = Result(1)
        self.assertTrue(any("is not in /opt/wrdesk-relay/code" in t for t in fails(check(h))))

    def test_rootless_podman_stops(self):
        h = FakeHost()
        h.commands.add("podman")
        h.answers[("podman", "info")] = Result(0, "true\n")
        self.assertTrue(any("rootful" in t for t in fails(check(h))))

    def test_the_missing_backup_repository_is_always_loud(self):
        self.assertTrue(has(check(FakeHost()), "warn", "NO BACKUP REPOSITORY CONFIGURED"))

    def test_both_pins_are_printed_in_full(self):
        from relayctl_lib import pins
        rep = check(FakeHost())
        self.assertTrue(has(rep, "info", f"primary fingerprint {pins.PGDG_KEY_FINGERPRINT}"))
        self.assertTrue(has(rep, "info", f"SHA-256 {pins.ETCD_SHA256['amd64']}"))
        self.assertEqual(len(pins.PGDG_KEY_FINGERPRINT), 40)
        self.assertEqual(len(pins.ETCD_SHA256["amd64"]), 64)

    def test_check_changes_nothing(self):
        h = FakeHost()
        check(h)
        self.assertEqual(h.changes, [])


if __name__ == "__main__":
    unittest.main()
