"""A fresh Ubuntu 26.04 host for the core and base-role tests, and inventories for it.

The fake answers commands from tables and applies the effect of the commands apply runs (the host
name, the command link, the alert user, installed packages, enabled timers, the loaded table), so
a second run sees what the first one did.
"""

from __future__ import annotations

import json
import re

import dnsfake
from fakes import FakeHost
from hostctl_lib import firewall, paths
from hostctl_lib.inventory import validate
from hostctl_lib.system import HostError, Result

COMMIT = "57ec3f4b42e028641828363b8cc7807517ab7bb7"
TOOL = f"{paths.CHECKOUT}/{paths.TOOL_SUBDIR}"
OWN_SSH = "203.0.113.5 40000 37.114.32.42 22"
SECOND_SSH = "203.0.113.5 50000 37.114.32.42 22"
KEYS = "ssh-ed25519-sk AAAAkey1 author-key-1\nsk-ssh-ed25519@openssh.com AAAAkey2 author-key-2\n"
SSHD_OK = ("port 22\npermitrootlogin without-password\npubkeyauthentication yes\npasswordauthentication no\n"
           "kbdinteractiveauthentication no\nauthorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2\n")

INVENTORY_DOC = {
    "version": 2,
    "hosts": {
        "pack1.b3ap.com": {"roles": ["base"], "reboot_window": "04:40"},
        "out1.b3ap.com": {"ipv4": "37.114.32.42", "ipv6": "2a04:e8c0:18:83ce::1", "roles": ["base"], "reboot_window": "03:40"},
    },
    "alerts": {"smtp_host": "smtp.mailbox.example", "smtp_port": 465, "tls": "implicit"},
}

RELAY_DOC = {
    "hosts": {
        "out1.b3ap.com": {"ipv4": "37.114.32.42", "roles": ["base", "relay"], "reboot_window": "03:40"},
        "main.invalid": {"ipv4": "198.51.100.7", "roles": ["main-link"]},
    },
    "tunnel": {"server": "out1.b3ap.com", "client": "main.invalid", "udp_port": 51820, "net": "10.77.0.0/30"},
    "key_release": {"port": 7500},
    "relay": {
        "host": "out1.b3ap.com", "name": "relay.optirando.com", "port": 51249,
        "data_volume": {"file": "/var/lib/wrdesk-relay/pgdata.luks", "size_gib": 20},
        "database": {"port": 5432, "shared_buffers_mb": 512, "max_connections": 30, "work_mem_mb": 4},
        "replicas": [], "backup_repository": None,
    },
}


def doc(**over) -> dict:
    d = json.loads(json.dumps(INVENTORY_DOC))
    d.update(json.loads(json.dumps(over)))
    return d


def inventory(**over):
    return validate(doc(**over))


def relay_inventory():
    return validate(doc(**RELAY_DOC))


class BaseHost(FakeHost):
    def __init__(self, name: str = "out1.b3ap.com", inv_doc: dict | None = None):
        super().__init__("26.04")
        self.tty = True
        self.replies: list[str] = []
        self.clock = 1_900_000_000.0
        self.environ = {"SSH_CONNECTION": OWN_SSH}
        self.links: dict[str, str] = {}
        self.mtimes: dict[str, float] = {}
        self.http: dict[str, object] = {}
        self.sent: list[dict] = []
        self.send_result = Result(0)
        self.disk_total = 48 * 1024**3
        self.free = 40 * 1024**3
        self.confirm_from: str | None = SECOND_SSH   # what the author's second session sends; None: nothing
        self.confirm_session_age = 0.0     # how long before its confirm-ssh that session was opened
        self.session_start: float | None = None   # session_started() of this process
        self.probe_down: dict = {}
        self.probe_log: list = []
        self.installed = {"git", "python3-yaml", "unattended-upgrades"}
        self.names = {name.split(".")[0], name}
        self.commands |= {"nft", "ip", "timedatectl", "hostnamectl", "systemd-run", "ln", "unattended-upgrade", "ufw"}
        addr4 = "37.114.32.42" if name.startswith("out1") else "85.215.10.20"
        self.files.update({
            "/etc/hostname": f"{name.split('.')[0]}\n".encode(),
            "/etc/hosts": b"127.0.0.1\tlocalhost\n127.0.1.1\tubuntu\n::1\tlocalhost ip6-localhost\n",
            "/proc/meminfo": b"MemTotal:        4002816 kB\nMemAvailable:    3500000 kB\nSwapTotal:             0 kB\n",
            "/root/.ssh/authorized_keys": KEYS.encode(),
            "/etc/cloud/cloud.cfg": b"",
            f"{TOOL}/inventory.yaml": json.dumps(inv_doc or doc()).encode()  # YAML reads JSON,
        })
        self.dirs |= {paths.CHECKOUT, TOOL}
        # public DNS: (name, "A"|"AAAA") -> records, or "NXDOMAIN"; a resolver in dns_down raises
        # its exception, one in dns_rcode answers that code. Default: an A record, no AAAA record.
        self.dns_records: dict = {(name, "A"): [(name, "A", addr4)]}
        self.dns_down: dict = {}
        self.dns_rcode: dict = {}
        self.dns_truncate_udp: set = set()
        self.dns_log: list = []
        self.dns_timeouts: list = []
        # the kernel log (journalctl _TRANSPORT=kernel): (time, message); the drop counter of the rule set
        self.journal: list = []
        self.journal_log: list = []
        self.drop_counter: int | None = 0
        self.answers.update({
            ("ip", "-o", "addr", "show"): Result(0, f"1: lo    inet 127.0.0.1/8 scope host lo\n2: eth0    inet {addr4}/22 scope global eth0\n"
                                                   "2: eth0    inet6 2a04:e8c0:18:83ce::1/64 scope global\n"),
            ("getent", "passwd", "hostctl-alert"): Result(2),
            ("ss", "-Hltnp"): Result(0, 'LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))\n'
                                        'LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:* users:(("systemd-resolve",pid=2,fd=14))\n'),
            ("nft", "list", "tables"): Result(0, "table inet f2b-table\n"),
            ("nft", "list", "table", "inet", "hostctl"): Result(1, "", "No such file or directory"),
            ("ufw", "status"): Result(0, "Status: inactive\n"),
            ("systemctl", "is-enabled"): Result(1, "disabled\n"),
            ("systemctl", "is-active"): Result(3, "inactive\n"),
            ("/usr/sbin/sshd", "-T"): Result(0, SSHD_OK),
            ("/usr/sbin/sshd", "-t"): Result(0),
            ("timedatectl", "show"): Result(0, "NTP=yes\nNTPSynchronized=yes\n"),
            ("systemctl", "--failed"): Result(0, ""),
            ("git", "-C", paths.CHECKOUT, "rev-parse", "HEAD"): Result(0, COMMIT + "\n"),
            ("git", "-C", paths.CHECKOUT, "status"): Result(0, ""),
            ("apt-mark", "showhold"): Result(0, ""),
            ("nft", "-c", "-f"): Result(0),
            ("systemctl", "stop"): Result(0),
            ("systemctl", "reset-failed"): Result(0),
            # the image's units that only fetch from the internet: present, not masked
            ("systemctl", "show", "-p", "LoadState", "--value"): Result(0, "loaded\n"),
            **{("getent", "passwd", u): Result(0, f"{u}:x:100:100::/:/usr/sbin/nologin\n")
               for u in ("_apt", "systemd-resolve", "systemd-network")},
        })

    # --- answers that depend on state -----------------------------------------------------------
    def run(self, argv, env=None, timeout=120):
        key = tuple(argv)
        if key[:1] == ("journalctl",) and "_TRANSPORT=kernel" in key:
            return self._journal(key)
        if key[:3] == ("nft", "list", "counter"):
            self.log.append(list(argv))
            if self.drop_counter is None:
                return Result(1, "", "Error: No such file or directory")
            return Result(0, f"table inet hostctl {{\n\tcounter out_dropped {{\n\t\tpackets {self.drop_counter} "
                             f"bytes {self.drop_counter * 60}\n\t}}\n}}\n")
        if key[:4] == ("dpkg-query", "-W", "-f", "${Package}\t${Status}\n"):
            self.log.append(list(argv))
            return Result(0, "".join(f"{n}\tinstall ok installed\n" for n in key[4:] if n in self.installed))
        return super().run(argv, env, timeout)

    def _journal(self, key: tuple):
        self.journal_log.append(key)
        start = 0
        for a in key:
            if a.startswith("--after-cursor="):
                c = a.split("=", 1)[1]
                if not c.startswith("c") or not c[1:].isdigit():
                    return Result(1, "", "Failed to seek to cursor: Invalid argument")
                start = int(c[1:]) + 1
            elif a.startswith("--since=@"):
                since = float(a.split("@", 1)[1])
                start = next((i for i, (t, _) in enumerate(self.journal) if t >= since), len(self.journal))
        return Result(0, "".join(json.dumps({"__CURSOR": f"c{i}", "__REALTIME_TIMESTAMP": str(int(t * 1e6)),
                                              "MESSAGE": m}) + "\n"
                                  for i, (t, m) in enumerate(self.journal) if i >= start))

    def change(self, argv, what, env=None, timeout=1800):
        if self.dry_run:
            return super().change(argv, what, env, timeout)
        self.changes.append(("run", tuple(argv)))
        r = self._effect(tuple(argv))
        if not r.ok:
            raise HostError(f"{what} failed (exit {r.rc}): {(r.err or r.out).strip()}")
        return r

    def _effect(self, a: tuple) -> Result:
        for n in range(len(a), 0, -1):
            if a[:n] in self.fail_changes:
                return self.fail_changes[a[:n]]
        if a[:2] == ("hostnamectl", "set-hostname"):
            self.files["/etc/hostname"] = (a[2] + "\n").encode()
            self.names = {a[2], a[2].split(".")[0]}
        elif a[:2] == ("ln", "-sfn"):
            self.links[a[3]] = a[2]
        elif a[0] == "useradd":
            self.answers[("getent", "passwd", "hostctl-alert")] = Result(0, "hostctl-alert:x:998:998::/nonexistent:/usr/sbin/nologin\n")
        elif a[:2] == ("apt-get", "install"):
            self.installed |= {p for p in a[2:] if not p.startswith("-")}
        elif a[:3] == ("systemctl", "enable", "--now"):
            for t in a[3:]:
                self.answers[("systemctl", "is-enabled", t)] = Result(0, "enabled\n")
                self.answers[("systemctl", "is-active", t)] = Result(0, "active\n")
        elif a[:2] == ("systemctl", "enable"):
            for t in a[2:]:
                self.answers[("systemctl", "is-enabled", t)] = Result(0, "enabled\n")
        elif a[:2] == ("nft", "-f"):
            text = self.files.get(a[2], b"").decode()
            self.answers[("nft", "list", "table", "inet", "hostctl")] = (
                Result(0, text) if "{" in text else Result(1, "", "No such file or directory"))
        elif a[:3] == ("systemctl", "mask", "--now"):
            for u in a[3:]:
                self.answers[("systemctl", "show", "-p", "LoadState", "--value", u)] = Result(0, "masked\n")
        elif a[:2] == ("timedatectl", "set-ntp"):
            self.answers[("timedatectl", "show")] = Result(0, "NTP=yes\nNTPSynchronized=yes\n")
        return Result(0)

    @property
    def fail_changes(self) -> dict:
        return self.__dict__.setdefault("_fail_changes", {})

    # --- the rest of Host ------------------------------------------------------------------------
    def remove_file(self, path, what):
        if self.dry_run:
            return
        self.changes.append(("remove", path))
        self.files.pop(path, None)

    def interactive(self):
        return self.tty

    def _reply(self):
        """The next reply; a KeyboardInterrupt in the list is Ctrl+C at that question."""
        r = self.replies.pop(0) if self.replies else ""
        if isinstance(r, BaseException):
            raise r
        return r

    def ask(self, prompt):
        self.lines.append(f"<ask> {prompt}")
        return self._reply()

    def ask_secret(self, prompt):
        self.lines.append(f"<ask-secret> {prompt}")
        return self._reply()

    def now(self):
        return self.clock

    def sleep(self, seconds):
        self.clock += seconds
        if self.confirm_from:
            code = next((m.group(1) for l in reversed(self.lines) for m in [re.search(r"confirm-ssh ([0-9a-f]{8})$", l)] if m), None)
            if code:
                self.files[firewall.CONFIRM_FILE] = json.dumps({
                    "code": code, "ssh_connection": self.confirm_from,
                    "session_started": self.clock - self.confirm_session_age}).encode()

    def env(self, name):
        return self.environ.get(name, "")

    def session_started(self):
        return self.session_start

    def run_as(self, user, argv, stdin, timeout=120):
        if argv[-1].endswith("probe.py"):
            checks = json.loads(stdin)
            self.probe_log.append((user, checks))
            return Result(0, json.dumps([self._probe(user, c) for c in checks]))
        self.sent.append({"user": user, "argv": list(argv), "message": json.loads(stdin)})
        return self.send_result

    def _probe(self, user, c):
        """preflight's probes: every target answers unless probe_down names it, (host, port) or
        ("ntp", host) -> [[address, why], ...], or "lookup: ..." for a failed name lookup."""
        key = ("ntp", c["host"]) if c["kind"] == "ntp" else (c["host"], c["port"])
        down = self.probe_down.get(key)
        if down is None:
            return {"ok": True, "addr": "192.0.2.99", "tried": [], "lookup": "", "seconds": 0.1}
        if isinstance(down, str):
            return {"ok": False, "addr": "", "tried": [], "lookup": down, "seconds": 0.1}
        return {"ok": False, "addr": "", "tried": down, "lookup": "", "seconds": 10.0}

    def http_get_json(self, url, timeout=10):
        answer = self.http.get(url)
        if answer is None:
            raise OSError("no route to host")
        if isinstance(answer, Exception):
            raise answer
        return answer

    def dns_exchange(self, server, query, tcp, timeout):
        _, name, qtype = dnsfake.read_query(query)
        kind = dnsfake.NAMES[qtype]
        self.dns_log.append((server, name, kind, "tcp" if tcp else "udp"))
        if server in self.dns_down:
            raise self.dns_down[server]
        if server in self.dns_rcode:
            return dnsfake.reply(query, rcode=self.dns_rcode[server])
        if not tcp and server in self.dns_truncate_udp:
            return dnsfake.reply(query, truncated=True)
        records = self.dns_records.get((name, kind), [])
        if records == "NXDOMAIN":
            return dnsfake.reply(query, rcode=3)
        if records == "SERVFAIL":            # the zone's own servers do not answer
            return dnsfake.reply(query, rcode=2)
        if records == "TIMEOUT":             # ... and the resolver is still waiting for them
            self.dns_timeouts.append(timeout)
            raise TimeoutError()
        return dnsfake.reply(query, records)

    def disk_usage(self, path):
        return self.disk_total, self.free

    def mtime(self, path):
        if path not in self.mtimes:
            raise FileNotFoundError(path)
        return self.mtimes[path]

    def readlink(self, path):
        return self.links.get(path)

    def exists(self, path):
        return super().exists(path) or path in self.links


def fresh(name: str = "out1.b3ap.com", inv_doc: dict | None = None) -> BaseHost:
    return BaseHost(name, inv_doc)


# login, "only for alerts?", sender (Enter: the login), receiving address, password twice
ALERT_REPLIES = ["alerts-out1@mailbox.example", "yes", "", "ops@elsewhere.example", "pw-for-this-host", "pw-for-this-host"]
