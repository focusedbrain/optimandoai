"""out1 with the relay role and main with the main-link role, for the relay tests.

main's name and address are not published: the inventory names it main.invalid with ipv4: asked.
MAIN_IP is a documentation address; the tests check that hostctl never prints it.
"""

from __future__ import annotations

import json
import re

from basehost import TOOL, BaseHost, doc
from hostctl_lib import paths, relay
from aptpolicy import ubuntu_policy
from prereq import Prerequisites
from hostctl_lib.relay_checks import STATE_FILE
from hostctl_lib.system import HostError, Result

MAIN_IP = "198.51.100.77"
MAIN_WG = "M" * 42 + "A="
OUT1_WG = "O" * 42 + "E="
TANG_THP = "T" * 43
JWKS_URL = "https://auth.optirando.com/realms/wrdesk/protocol/openid-connect/certs"
JWKS = {"keys": [{"kty": "RSA", "kid": "k1", "use": "sig", "n": "AQAB" * 8, "e": "AQAB"}]}
TREES = "".join(f"{n:040x}\n" for n in range(1, 7))
BOOTSTRAP = "-- roles\nCREATE ROLE relay_app NOLOGIN;\n"

RELAY = {
    "host": "out1.b3ap.com", "name": "relay.optirando.com", "port": 51249,
    "data_volume": {"file": "/var/lib/wrdesk-relay/pgdata.luks", "size_gib": 20},
    "database": {"port": 5432, "shared_buffers_mb": 512, "max_connections": 30, "work_mem_mb": 4},
    "replicas": [], "backup_repository": None,
}
BACKUP = {"type": "s3", "endpoint": "s3.eu-central-2.example.net", "region": "eu-central-2",
          "bucket": "wrdesk-relay-backup", "path": "/relay", "full_day": "Sun", "time": "02:30", "retention_full": 2}


def relay_doc(**relay_over) -> dict:
    return doc(
        hosts={
            "out1.b3ap.com": {"ipv4": "37.114.32.42", "ipv6": "2a04:e8c0:18:83ce::1", "roles": ["base", "relay"],
                              "reboot_window": "03:40"},
            "main.invalid": {"ipv4": "asked", "roles": ["main-link"]},
        },
        tunnel={"server": "out1.b3ap.com", "client": "main.invalid", "udp_port": 51820, "net": "10.77.0.0/30"},
        key_release={"port": 7500},
        relay={**RELAY, **relay_over},
    )


PINNED = {"postgresql-18": "18.7-1.pgdg26.04+1", "postgresql-client-18": "18.7-1.pgdg26.04+1",
          "libpq5": "18.7-1.pgdg26.04+1", "patroni": "4.1.5-1.pgdg26.04+1", "pgbackrest": "2.60.1-1.pgdg26.04+1"}


class RelayHost(Prerequisites, BaseHost):
    """out1 after the base role's packages: the pinned relay packages are in place (step 2 has its own tests)."""

    def __init__(self, inv_doc: dict | None = None):
        super().__init__("out1.b3ap.com", inv_doc or relay_doc())
        from hostctl_lib import pins
        self.commands |= {"podman", "wg", "cryptsetup", "clevis", "nginx", "certbot"}
        self.dirs |= {"/sys/module/wireguard", f"{paths.CHECKOUT}/code"}
        self.files[STATE_FILE] = json.dumps({
            "packages": PINNED, "held": list(pins.SERVER_PACKAGES),
            "etcd": {"version": pins.ETCD_VERSION, "sha256": pins.ETCD_SHA256["amd64"], "user_created": True},
        }).encode()
        self.files[relay.NGINX_DEFAULT] = b"server { listen 80 default_server; }\n"
        self.installed |= set(PINNED) | {"postgresql-common", "python3-etcd"}     # step 2 has run
        self.installed_files()
        self.dns_records[("relay.optirando.com", "A")] = [("relay.optirando.com", "A", "198.51.100.200")]
        self.input_log: list = []
        self.pg_log: list = []
        self.db_created = False
        self.archive_cmd = "/bin/true"
        self.rebooted = False
        self.clevis_failures = 0
        self.http.update({"http://10.77.0.2:7500/adv": (200, {"payload": "e30", "protected": "e30"}),
                          JWKS_URL: (200, JWKS)})
        pg_versions = "".join(f"{n}\tinstall ok installed\t{v}\n" for n, v in PINNED.items())
        self.answers.update({
            ("dpkg-query", "-W", "-f", "${Package}\t${Status}\t${Version}\n"):
                Result(0, pg_versions + "postgresql-common\tinstall ok installed\t278.pgdg26.04+1\n"),
            ("getent", "passwd", "postgres"): Result(0, "postgres:x:110:110::/var/lib/postgresql:/bin/bash\n"),
            ("getent", "passwd", "etcd"): Result(0, "etcd:x:111:111::/nonexistent:/usr/sbin/nologin\n"),
            ("getent", "passwd", "wrdesk-relay"): Result(2),
            ("getent", "passwd", "51249"): Result(2),
            ("podman", "info"): Result(0, "false\n"),
            ("git", "-C", f"{paths.CHECKOUT}/code", "cat-file", "-e"): Result(0),
            ("git", "-C", paths.CHECKOUT, "rev-parse"): Result(0, TREES),
            ("git", "-C", paths.CHECKOUT, "show"): Result(0, BOOTSTRAP),
            ("findmnt",): Result(1),
            ("podman", "image", "exists"): Result(1),
            ("podman", "secret", "inspect"): Result(1),
            ("wg", "genkey"): Result(0, "private-key-of-out1\n"),
            ("wg", "show"): Result(0, f"{MAIN_WG}\t0\n"),
            ("nginx", "-t"): Result(0),
            ("curl",): Result(0),
            ("losetup", "-j"): Result(0, ""),
            ("e2fsck",): Result(0),
            ("journalctl", "-u"): Result(0, "relay log line\n"),
            ("modinfo",): Result(1),
            ("apt-cache", "policy"): Result(0, ubuntu_policy([*relay.UBUNTU_PACKAGES, "python3-etcd"])),
        })

    # --- commands with data on stdin ------------------------------------------------------------------
    def run_input(self, argv, data, timeout=120):
        self.input_log.append((tuple(argv), data))
        if argv[:2] == ["wg", "pubkey"]:
            return Result(0, OUT1_WG + "\n")
        if argv[:2] == ["cryptsetup", "open"]:
            self.files[relay.MAPPER] = b""
        return Result(0)

    def change_input(self, argv, data, what, timeout=1800):
        self.changes.append(("input", tuple(argv)))
        stop = self._stop_here(tuple(argv))
        if stop:
            raise HostError(f"{what} failed (exit 1): {stop.err}")
        return super().change_input(argv, data, what, timeout)

    # --- a run stopped at its n-th command (stop_at = n, counted from 0; None: no stop) -----------
    stop_at: int | None = None

    def _stop_here(self, a: tuple) -> Result | None:
        if self.stop_at is None:
            return None
        if self.stop_at == 0:
            self.stop_at = None
            self.stopped_at = a
            return Result(1, "", "stopped here by the test")
        self.stop_at -= 1
        return None

    def ask_secret(self, prompt):
        if "from your paper" in prompt:
            self.lines.append(f"<ask-secret> {prompt}")
            shown = [m.group(1) for l in self.lines for m in [re.match(r"^ {8}(\S+)$", l)] if m]
            return shown[-1]
        return super().ask_secret(prompt)

    # --- the database as user postgres ----------------------------------------------------------------
    def run_as(self, user, argv, stdin, timeout=120):
        if not self._user_known(user):
            return Result(127, "", f"no user {user}")
        if user != "postgres":
            return super().run_as(user, argv, stdin, timeout)
        self.pg_log.append((list(argv), stdin))
        if "FROM pg_database" in stdin:
            return Result(0, "1\n" if self.db_created else "")
        if stdin.startswith("CREATE DATABASE"):
            self.db_created = True
        if "SHOW archive_command" in stdin:
            return Result(0, self.archive_cmd + "\n")
        if argv[0] == "pgbackrest" and "info" in argv:
            return Result(0, json.dumps([{"status": {"message": "ok"}, "backup": [{"timestamp": {"stop": 1_900_000_100}}]}]))
        return Result(0, "")

    # --- reads that depend on what was done -----------------------------------------------------------
    def run(self, argv, env=None, timeout=120):
        if list(argv[:3]) == ["clevis", "luks", "unlock"]:
            self.log.append(list(argv))
            if self.clevis_failures:
                self.clevis_failures -= 1
                return Result(1, "", "Error communicating with server http://10.77.0.2:7500")
            self.files[relay.MAPPER] = b""
            return Result(0)
        if list(argv[:1]) == ["touch"]:
            self.mtimes[argv[1]] = self.clock
            return Result(0)
        if list(argv[:5]) == ["systemctl", "show", "-p", "NeedDaemonReload", "--value"]:
            return Result(0, "yes\n" if self.need_daemon_reload(argv[5]) else "no\n")
        return super().run(argv, env, timeout)

    def _effect(self, a: tuple) -> Result:
        for n in range(len(a), 0, -1):
            if a[:n] in self.fail_changes:
                return self.fail_changes[a[:n]]
        refused = self.prerequisite_error(a) or self._stop_here(a)
        if refused:
            return refused
        if a[:2] == ("install", "-d"):
            self.dirs.add(a[-1])
        if a[0] == "useradd" and "wrdesk-relay" in a:
            self.answers[("getent", "passwd", "wrdesk-relay")] = Result(0, "wrdesk-relay:x:51249:51249::/nonexistent:/usr/sbin/nologin\n")
            self.answers[("getent", "passwd", "51249")] = self.answers[("getent", "passwd", "wrdesk-relay")]
            return Result(0)
        if a[0] == "groupadd":
            return Result(0)
        if a[:3] == ("losetup", "--find", "--show"):
            self.answers[("losetup", "-j")] = Result(0, "/dev/loop7\n")
            return Result(0, "/dev/loop7\n")
        if a[:2] == ("losetup", "-d"):
            self.answers[("losetup", "-j")] = Result(0, "")
        elif a[0] == "fallocate":
            self.files[a[-1]] = b""
        elif a[:2] == ("mv", "-T"):
            self.files[a[3]] = self.files.pop(a[2])
        elif a[0] == "mount":
            self.answers[("findmnt",)] = Result(0, relay.MOUNT + "\n")
        elif a[0] == "umount":
            self.answers[("findmnt",)] = Result(1)
        elif a[:2] == ("cryptsetup", "close"):
            self.files.pop(relay.MAPPER, None)
        elif a[:2] == ("podman", "build"):
            self.answers[("podman", "image", "exists", a[a.index("-t") + 1])] = Result(0)
        elif a[:3] == ("podman", "secret", "create"):
            self.answers[("podman", "secret", "inspect", a[3])] = Result(0)
        elif a[:2] == ("systemctl", "reboot"):
            self.rebooted = True
        elif a[0] == "certbot":
            self.files[f"{relay.LE_LIVE}/relay.optirando.com/fullchain.pem"] = b"cert"
        elif a[:2] == ("systemctl", "reload") and a[2] == relay.UNIT_PATRONI:
            self.archive_cmd = "pgbackrest --stanza=relay archive-push %p" if b"pgbackrest" in self.files.get(relay.PATRONI_CONF, b"") else "/bin/true"
        elif a[0] == "systemctl" and a[1] in ("start", "restart", "enable") and len(a) > 2:
            units = [u for u in a[2:] if u != "--now"]
            if a[1] != "enable" or "--now" in a:
                for u in units:
                    self.answers[("systemctl", "is-active", u)] = Result(0, "active\n")
                    if u == relay.UNIT_VOLUME:          # its ExecStart: hostctl relay-volume open
                        self.files[relay.MAPPER] = b""
                        self.answers[("findmnt",)] = Result(0, relay.MOUNT + "\n")
                    if u == relay.UNIT_PATRONI:
                        self.http["http://127.0.0.1:8008/primary"] = (200, {"role": "primary"})
                    if u == relay.UNIT_RELAY:
                        self.http["http://127.0.0.1:51249/health"] = (200, {"ok": True, "database": {"reachable": True}})
        return super()._effect(a)

    def write_file(self, path, content, mode, what):
        super().write_file(path, content, mode, what)
        if path == relay.JWKS_FILE:
            self.mtimes[path] = self.clock


def relay_host(**relay_over) -> RelayHost:
    return RelayHost(relay_doc(**relay_over) if relay_over else None)


class MainHost(Prerequisites, BaseHost):
    """main: Ubuntu 24.04 with Plesk, behind Cloudflare; hostctl knows it as main.invalid."""

    def __init__(self):
        super().__init__("main.invalid", relay_doc())
        self.names = {"main-server", "main-server.example"}
        self.files["/etc/os-release"] = (b'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n'
                                         b'PRETTY_NAME="Ubuntu 24.04.3 LTS"\n')
        self.dirs |= {"/usr/local/psa"}
        self.commands |= {"wg", "plesk"}
        self.input_log = []
        self.http["http://10.77.0.2:7500/adv"] = (200, {"payload": "e30"})
        self.answers.update({
            ("ss", "-Hltn"): Result(0, "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:443 0.0.0.0:*\n"),
            ("wg", "genkey"): Result(0, "private-key-of-main\n"),
            ("wg", "show"): Result(0, f"{OUT1_WG}\t0\n"),
        })

    def run_input(self, argv, data, timeout=120):
        self.input_log.append((tuple(argv), data))
        return Result(0, MAIN_WG + "\n") if argv[:2] == ["wg", "pubkey"] else Result(0)

    def _effect(self, a: tuple) -> Result:
        from hostctl_lib import mainlink
        if a[0] == mainlink.TANG_KEYGEN:
            self.dirs.add(mainlink.TANG_DIR)
            self.files[f"{mainlink.TANG_DIR}/sig.jwk"] = json.dumps(
                {"alg": "ES512", "crv": "P-521", "key_ops": ["sign", "verify"], "kty": "EC", "x": "AX", "y": "AY",
                 "d": "secret"}).encode()
            self.files[f"{mainlink.TANG_DIR}/exc.jwk"] = json.dumps(
                {"alg": "ECMR", "crv": "P-521", "key_ops": ["deriveKey"], "kty": "EC", "x": "BX", "y": "BY"}).encode()
            return Result(0)
        if a[0] == "systemctl" and a[1] in ("start", "restart") or a[:3] == ("systemctl", "enable", "--now"):
            for u in a[2:]:
                if u != "--now":
                    self.answers[("systemctl", "is-active", u)] = Result(0, "active\n")
        return super()._effect(a)


__all__ = ["TOOL"]
