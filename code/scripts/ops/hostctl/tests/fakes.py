"""A host that answers from tables and records every change, for the hostctl tests."""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from hostctl_lib.relay_settings import DataVolume, RelaySettings  # noqa: E402
from hostctl_lib.system import Host, HostError, Result  # noqa: E402

GOOD_COMMIT = "3f2689ec07e3bcd6e84055c37bfc6a8dd5b54da7"

RELAY_SETTINGS = dict(
    relay_host="mail-out.example.com",
    key_release_host="main.example.com",
    db_port=5432,
    data_volume=DataVolume(file="/var/lib/wrdesk-relay/pgdata.luks", size_gib=20),
    relay_commit=GOOD_COMMIT,
    code_dir="/opt/wrdesk-relay/code",
    relay_port=51249,
    etcd_client_port=2379,
    etcd_peer_port=2380,
    patroni_rest_port=8008,
)


def inventory(**over):
    """The relay role's settings (relay_checks, relay_packages)."""
    return RelaySettings(**{**RELAY_SETTINGS, **over})


OS_RELEASE = {
    "24.04": 'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\nPRETTY_NAME="Ubuntu 24.04.3 LTS"\n',
    "26.04": 'ID=ubuntu\nVERSION_ID="26.04"\nVERSION_CODENAME=resolute\nPRETTY_NAME="Ubuntu 26.04 LTS"\n',
}

ALL_COMMANDS = {
    "apt-get", "apt-cache", "apt-mark", "dpkg", "dpkg-query", "systemctl", "systemd-detect-virt", "ss",
    "getent", "useradd", "git", "curl", "gpg", "modinfo", "cryptsetup",
}


class FakeHost(Host):
    def __init__(self, ubuntu: str = "26.04", dry_run: bool = False):
        super().__init__(dry_run=dry_run, out=self._collect)
        self.lines: list[str] = []
        self.changes: list[tuple] = []
        self.files: dict[str, bytes] = {
            "/etc/os-release": OS_RELEASE[ubuntu].encode(),
            "/etc/wrdesk-relay/inventory.yaml": b"",
            "/etc/apt/sources.list": b"",
        }
        self.dirs: set[str] = {"/", "/var", "/var/lib", "/etc", "/etc/apt", "/etc/apt/sources.list.d",
                               "/opt", "/opt/wrdesk-relay", "/opt/wrdesk-relay/code", "/tool", "/sys/module/dm_mod",
                               "/sys/module/dm_crypt", "/sys/module/loop"}
        self.owners: dict[str, tuple[int, int]] = {}
        self.commands = set(ALL_COMMANDS)
        self.uid = 0
        self.names = {"mail-out", "mail-out.example.com"}
        self.free = 100 * 1024**3
        # argv tuple (or prefix tuple) -> Result
        self.answers: dict[tuple, Result] = {
            ("dpkg", "--print-architecture"): Result(0, "amd64\n"),
            ("systemd-detect-virt", "--container"): Result(1, "none\n"),
            ("systemd-detect-virt",): Result(0, "kvm\n"),
            ("ss", "-Hltnp"): Result(0, 'LISTEN 0 100 0.0.0.0:25 0.0.0.0:* users:(("master",pid=900,fd=13))\n'),
            ("getent", "passwd", "postgres"): Result(2),
            ("getent", "passwd", "etcd"): Result(2),
            ("systemctl", "cat", "etcd.service"): Result(1),
            ("git", "-C", "/opt/wrdesk-relay/code", "cat-file", "-e"): Result(0),
            ("apt-cache", "rdepends"): Result(0, "libpq5\nReverse Depends:\n"),
            ("dpkg-query", "-W"): Result(1, ""),
        }
        self.log: list[list[str]] = []
        self.downloads: dict[str, bytes] = {}

    def _collect(self, line: str) -> None:
        self.lines.append(line)

    # reads
    def run(self, argv, env=None, timeout=120):
        self.log.append(list(argv))
        key = tuple(argv)
        for n in range(len(key), 0, -1):
            if key[:n] in self.answers:
                return self.answers[key[:n]]
        return Result(127, "", f"unexpected command {argv}")

    def which(self, cmd):
        return f"/usr/bin/{cmd}" if cmd in self.commands else None

    def exists(self, path):
        return path in self.files or path in self.dirs

    def is_dir(self, path):
        return path in self.dirs

    def listdir(self, path):
        pre = path.rstrip("/") + "/"
        return sorted({p[len(pre):].split("/")[0] for p in list(self.files) + list(self.dirs) if p.startswith(pre)})

    def read_text(self, path):
        if path not in self.files:
            raise FileNotFoundError(path)
        return self.files[path].decode()

    def read_bytes(self, path):
        if path not in self.files:
            raise FileNotFoundError(path)
        return self.files[path]

    def owner_and_mode(self, path):
        if not self.exists(path):
            raise FileNotFoundError(path)
        return self.owners.get(path, (0, 0o755))

    def free_bytes(self, path):
        return self.free

    def euid(self):
        return self.uid

    def hostnames(self):
        return set(self.names)

    def dns_exchange(self, server, query, tcp, timeout):
        raise OSError("no network in the tests")

    # changes
    def change(self, argv, what, env=None, timeout=1800):
        if self.dry_run:
            self.say(f"[dry-run] would {what}: {' '.join(argv)}")
            return Result(0)
        self.changes.append(("run", tuple(argv)))
        r = self.run(argv, env=env)
        if not r.ok:
            raise HostError(f"{what} failed (exit {r.rc}): {(r.err or r.out).strip()}")
        return r

    def write_file(self, path, content, mode, what):
        if self.dry_run:
            self.say(f"[dry-run] would write {path}")
            return
        self.changes.append(("write", path, mode))
        self.files[path] = content

    def make_dir(self, path, mode, what):
        if self.dry_run:
            return
        self.changes.append(("mkdir", path, mode))
        self.dirs.add(path)

    def temp_dir(self):
        self.dirs.add("/tmp/hostctl-test")
        return "/tmp/hostctl-test"

    def write_scratch(self, path, content):
        assert path.startswith("/tmp/hostctl-test/"), path
        self.__dict__.setdefault("scratch", {})[path] = content
        if content is None:
            self.dirs.add(path)
        else:
            self.files[path] = content

    def remove_tree(self, path):
        self.changes.append(("rmtree", path))
        for p in [p for p in self.files if p.startswith(path + "/")]:
            del self.files[p]

    def download(self, url, dest, what):
        if self.dry_run:
            self.say(f"[dry-run] would download {what}: {url}")
            return
        self.changes.append(("download", url))
        if url not in self.downloads:
            raise HostError(f"download of {url} failed")
        self.files[dest] = self.downloads[url]
