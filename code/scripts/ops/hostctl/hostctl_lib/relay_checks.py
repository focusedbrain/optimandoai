"""hostctl check: read-only preflight of the relay host.

Every finding is one line: [ok], [info], [warn] or [FAIL]. Any FAIL stops apply. Nothing here
changes the host.
"""

from __future__ import annotations

import fnmatch
import json
import os
import re
from dataclasses import dataclass

from . import pins
from .relay_settings import RelaySettings as Inventory
from .system import Host

STATE_FILE = "/var/lib/hostctl/relay-state.json"
PGDG_SOURCE_FILE = "/etc/apt/sources.list.d/wrdesk-relay-pgdg.sources"

# Required now (steps 1 and 2). podman (step 5) and cryptsetup (step 3) are reported, not required.
REQUIRED_COMMANDS = (
    "apt-get", "apt-cache", "apt-mark", "dpkg", "dpkg-query", "systemctl", "systemd-detect-virt",
    "ss", "getent", "useradd", "git", "curl", "gpg", "modinfo",
)
SUPPORTED_VIRT = ("kvm", "none")  # KVM guests and bare metal


@dataclass(frozen=True)
class Finding:
    level: str  # ok | info | warn | FAIL
    text: str


class Report:
    def __init__(self) -> None:
        self.findings: list[Finding] = []

    def ok(self, t: str) -> None:
        self.findings.append(Finding("ok", t))

    def info(self, t: str) -> None:
        self.findings.append(Finding("info", t))

    def warn(self, t: str) -> None:
        self.findings.append(Finding("warn", t))

    def fail(self, t: str) -> None:
        self.findings.append(Finding("FAIL", t))

    @property
    def failures(self) -> list[Finding]:
        return [f for f in self.findings if f.level == "FAIL"]


def read_state(host: Host) -> dict:
    if not host.exists(STATE_FILE):
        return {}
    try:
        return json.loads(host.read_text(STATE_FILE))
    except (OSError, ValueError):
        return {"unreadable": True}


def os_release(host: Host) -> dict[str, str]:
    out: dict[str, str] = {}
    try:
        text = host.read_text("/etc/os-release")
    except OSError:
        return out
    for line in text.splitlines():
        m = re.match(r'^([A-Z_]+)=(.*)$', line.strip())
        if m:
            out[m.group(1)] = m.group(2).strip().strip('"')
    return out


def installed_packages(host: Host) -> dict[str, str]:
    """Installed packages of interest: name -> version."""
    r = host.run(["dpkg-query", "-W", "-f", "${Package}\t${Status}\t${Version}\n",
                  "postgresql*", "libpq5", "patroni", "pgbackrest", "etcd*"])
    pkgs: dict[str, str] = {}
    for line in r.out.splitlines():
        parts = line.split("\t")
        if len(parts) == 3 and parts[1].endswith(" installed"):
            pkgs[parts[0]] = parts[2]
    return pkgs


def listening(host: Host) -> list[tuple[str, int, str]]:
    """(address, port, process) of every listening TCP socket."""
    r = host.run(["ss", "-Hltnp"])
    found = []
    for line in r.out.splitlines():
        cols = line.split()
        if len(cols) < 4:
            continue
        local = cols[3]
        addr, _, port = local.rpartition(":")
        if not port.isdigit():
            continue
        m = re.search(r'users:\(\("([^"]+)"', line)
        found.append((addr, int(port), m.group(1) if m else "?"))
    return found


def module_available(host: Host, name: str) -> bool:
    if host.exists(f"/sys/module/{name}"):
        return True  # loaded or built in
    return host.run(["modinfo", "-F", "filename", name]).ok


def _nearest_existing(host: Host, path: str) -> str:
    p = os.path.dirname(path)
    while p and p != "/" and not host.exists(p):
        p = os.path.dirname(p)
    return p or "/"


def run_checks(host: Host, inv: Inventory, inventory_path: str, tool_dir: str) -> Report:
    rep = Report()
    state = read_state(host)

    # --- who and where -------------------------------------------------------------------
    if host.euid() != 0:
        rep.fail("hostctl must run as root")
    else:
        rep.ok("running as root")

    for what, path in (("inventory", inventory_path), ("hostctl checkout", tool_dir)):
        try:
            uid, mode = host.owner_and_mode(path)
        except OSError:
            rep.fail(f"{what} {path} cannot be read")
            continue
        if uid != 0 or mode & 0o022:
            rep.fail(f"{what} {path} must be owned by root and not writable by group or others (owner uid {uid}, mode {mode:04o})")
        else:
            rep.ok(f"{what} {path} owned by root, not writable by others")

    names = host.hostnames()
    if inv.key_release_host in names:
        rep.fail(f"this host is {inv.key_release_host}, the key release host; the relay database is never installed here")
    elif inv.relay_host in names:
        rep.ok(f"this host is the relay host named in the inventory: {inv.relay_host}")
    else:
        rep.fail(f"this host ({', '.join(sorted(names))}) is not the relay host named in the inventory ({inv.relay_host})")

    # --- operating system and platform ---------------------------------------------------
    osr = os_release(host)
    ver = osr.get("VERSION_ID", "")
    codename = osr.get("VERSION_CODENAME", "")
    if osr.get("ID") != "ubuntu" or ver not in pins.UBUNTU_CODENAMES:
        rep.fail(f"operating system {osr.get('PRETTY_NAME', 'unknown')}: hostctl supports Ubuntu {' and '.join(pins.UBUNTU_CODENAMES)}")
    elif codename != pins.UBUNTU_CODENAMES[ver]:
        rep.fail(f"Ubuntu {ver} reports codename {codename!r}, expected {pins.UBUNTU_CODENAMES[ver]!r}")
    else:
        rep.ok(f"Ubuntu {ver} ({codename})")

    missing = [c for c in REQUIRED_COMMANDS if not host.which(c)]
    if missing:
        rep.fail(f"commands not found: {', '.join(missing)}")
    else:
        rep.ok("required commands present")

    arch = host.run(["dpkg", "--print-architecture"]).out.strip()
    if arch not in pins.SUPPORTED_ARCHITECTURES:
        rep.fail(f"architecture {arch or 'unknown'}: the pins are checked for {', '.join(pins.SUPPORTED_ARCHITECTURES)} only")
    else:
        rep.ok(f"architecture {arch}")

    container = host.run(["systemd-detect-virt", "--container"]).out.strip() or "none"
    virt = host.run(["systemd-detect-virt"]).out.strip() or "none"
    if container != "none":
        rep.fail(f"running in a container ({container}): the database volume needs a full kernel (KVM or bare metal)")
    elif virt not in SUPPORTED_VIRT:
        rep.fail(f"virtualization {virt}: hostctl supports KVM guests and bare metal")
    else:
        rep.ok("bare metal" if virt == "none" else f"virtualization {virt}")

    for mod, why in (("dm_mod", "device-mapper"), ("dm_crypt", "dm-crypt (LUKS)"), ("loop", "loop devices")):
        if module_available(host, mod):
            rep.ok(f"{why} available ({mod})")
        else:
            rep.fail(f"{why} not available (kernel module {mod}): the encrypted database volume cannot be set up on this host")

    # --- space -----------------------------------------------------------------------------
    vol = inv.data_volume
    if host.exists(vol.file):
        rep.info(f"data volume file {vol.file} exists already")
    else:
        base = _nearest_existing(host, vol.file)
        need = (vol.size_gib + 2) * 1024**3
        free = host.free_bytes(base)
        if free < need:
            rep.fail(f"{base}: {free // 1024**3} GiB free, the data volume needs {vol.size_gib} GiB plus 2 GiB")
        else:
            rep.ok(f"{base}: {free // 1024**3} GiB free for a {vol.size_gib} GiB data volume")

    # --- ports -----------------------------------------------------------------------------
    socks = listening(host)
    ours = bool(state.get("volume"))     # the relay's services run here, set up by hostctl
    for name, port in inv.local_ports().items():
        users = sorted({f"{a}:{p} ({proc})" for a, p, proc in socks if p == port})
        if users and ours and all(a.startswith("127.") for a, p, _ in socks if p == port):
            rep.ok(f"port {port} ({name}): the relay's own, on loopback ({', '.join(users)})")
        elif users:
            rep.fail(f"port {port} ({name}) is in use: {', '.join(users)}")
        else:
            rep.ok(f"port {port} ({name}) is free")
    web = sorted({f"{a}:{p} ({proc})" for a, p, proc in socks if p in (80, 443)})
    rep.info(f"ports 80/443 (TLS termination, a later step): {', '.join(web) if web else 'free'}")

    # --- PostgreSQL, Patroni, pgBackRest already on the host ---------------------------------
    pkgs = installed_packages(host)
    patterns = pins.version_patterns(ver) if ver in pins.UBUNTU_CODENAMES else {}
    for name, version in sorted(pkgs.items()):
        if re.fullmatch(r"postgresql-\d+", name) and name != f"postgresql-{pins.POSTGRESQL_MAJOR}":
            rep.fail(f"{name} {version} is installed: another PostgreSQL server on this host is not supported")
        elif name in pins.SERVER_PACKAGES and patterns:
            if fnmatch.fnmatchcase(version, patterns[name]):
                rep.ok(f"{name} {version} already installed (the pinned version)")
            else:
                rep.fail(f"{name} {version} is installed, not the pinned {patterns[name]}")
        elif name.startswith("etcd"):
            rep.fail(f"package {name} {version} is installed: hostctl installs etcd {pins.ETCD_VERSION} itself")
    if host.which("pg_lsclusters"):
        clusters = [l for l in host.run(["pg_lsclusters", "--no-header"]).out.splitlines() if l.strip()]
        if clusters:
            rep.fail("PostgreSQL clusters exist (" + "; ".join(" ".join(c.split()[:2]) for c in clusters)
                     + "): the relay database is created by Patroni, nothing else may run PostgreSQL here")
        else:
            rep.ok("no PostgreSQL cluster of postgresql-common")
    if host.run(["getent", "passwd", "postgres"]).ok and "postgresql-common" not in pkgs:
        rep.fail("a user 'postgres' exists, but postgresql-common is not installed: its owner is unknown")

    # --- etcd --------------------------------------------------------------------------------
    etcd_state = state.get("etcd", {})
    if host.run(["getent", "passwd", "etcd"]).ok and not etcd_state.get("user_created"):
        rep.fail("a user 'etcd' exists that hostctl did not create")
    other = host.which("etcd")
    if other:
        rep.fail(f"an etcd binary is on the PATH ({other}): hostctl installs its own in {pins.ETCD_INSTALL_DIR}")
    if host.run(["systemctl", "cat", "etcd.service"]).ok and not etcd_state.get("unit"):
        rep.fail("a unit etcd.service exists that hostctl did not install")
    if host.exists(pins.ETCD_INSTALL_DIR) and etcd_state.get("sha256") != pins.ETCD_SHA256.get(arch):
        rep.fail(f"{pins.ETCD_INSTALL_DIR} exists but was not installed by hostctl from the pinned tarball")

    # --- apt sources -------------------------------------------------------------------------
    foreign = []
    src_files = ["/etc/apt/sources.list"]
    if host.is_dir("/etc/apt/sources.list.d"):
        src_files += [f"/etc/apt/sources.list.d/{n}" for n in host.listdir("/etc/apt/sources.list.d")]
    for path in src_files:
        if path == PGDG_SOURCE_FILE or not host.exists(path):
            continue
        try:
            text = host.read_text(path)
        except (OSError, UnicodeDecodeError):
            continue
        if any(pins.PGDG_ORIGIN in l and not l.lstrip().startswith("#") for l in text.splitlines()):
            foreign.append(path)
    if foreign:
        rep.fail(f"the PostgreSQL apt repository is already configured outside hostctl: {', '.join(foreign)}")
    else:
        rep.ok("no other definition of the PostgreSQL apt repository")

    rdeps = host.run(["apt-cache", "rdepends", "--installed", "--no-recommends", "--no-suggests", "libpq5"])
    users = sorted({l.strip().lstrip("|") for l in rdeps.out.splitlines()[2:] if l.strip()} - {"libpq5"}) if rdeps.ok else []
    rep.info(f"libpq5 will be PGDG's {pins.POSTGRESQL_VERSION} build; installed packages that use libpq5: {', '.join(users) if users else 'none'}")

    # --- Plesk (hostctl assumes a host without it; these checks are for hosts that have it) --
    if host.exists("/usr/local/psa") or host.exists("/opt/psa") or host.which("plesk"):
        rep.warn("Plesk is installed. hostctl assumes a host without Plesk. The PostgreSQL, port and "
                 "apt checks above cover Plesk's PostgreSQL component; Plesk's web server owns ports 80/443.")
        if users:
            rep.warn("on a Plesk host the libpq5 users above (for example PHP pgsql) move to PGDG's libpq5")
    else:
        rep.ok("no Plesk")

    # --- later steps -------------------------------------------------------------------------
    for cmd, step in (("cryptsetup", "step 3 (data volume)"), ("podman", "step 5 (relay unit)")):
        if host.which(cmd):
            rep.ok(f"{cmd} present")
        else:
            rep.info(f"{cmd} not installed yet; needed from {step}")
    if host.which("podman"):
        rootless = host.run(["podman", "info", "--format", "{{.Host.Security.Rootless}}"]).out.strip()
        if rootless != "false":
            rep.fail("podman does not run rootful for root; the relay's secrets must be root-only")

    # --- the relay commit ---------------------------------------------------------------------
    code = inv.code_dir
    if not host.is_dir(code):
        rep.fail(f"relay checkout {code} does not exist")
    else:
        try:
            uid, mode = host.owner_and_mode(code)
            if uid != 0 or mode & 0o022:
                rep.fail(f"relay checkout {code} must be owned by root and not writable by others")
        except OSError:
            rep.fail(f"relay checkout {code} cannot be read")
        c = inv.relay_commit
        if not host.run(["git", "-C", code, "cat-file", "-e", f"{c}^{{commit}}"]).ok:
            rep.fail(f"commit {c} is not in {code} (git fetch first)")
        else:
            needed = ("packages/coordination-service/Dockerfile", "packages/coordination-service/migrations/0001_relay_schema.sql",
                      "packages/coordination-service/db/bootstrap.sql")
            absent = [p for p in needed if not host.run(["git", "-C", code, "cat-file", "-e", f"{c}:./{p}"]).ok]
            if absent:
                rep.fail(f"commit {c[:12]} lacks {', '.join(absent)} (is relay.code_dir the code/ folder?)")
            else:
                rep.ok(f"relay commit {c[:12]} present with Dockerfile, migration and role setup")

    # --- pins: printed in full so the author can confirm them on the host before the first apply
    rep.info(f"pin: PGDG repository key, primary fingerprint {pins.PGDG_KEY_FINGERPRINT} (from {pins.PGDG_KEY_URL})")
    rep.info(f"pin: etcd {pins.ETCD_VERSION} {pins.etcd_tarball_name('amd64')} SHA-256 {pins.ETCD_SHA256['amd64']}")
    rep.info("confirm both before the first apply: "
             f"curl -fsSL {pins.PGDG_KEY_URL} | gpg --show-keys --with-fingerprint ; "
             f"curl -fsSL https://github.com/etcd-io/etcd/releases/download/v{pins.ETCD_VERSION}/SHA256SUMS | grep linux-amd64")

    # --- backups: loud, never silent -----------------------------------------------------------
    if inv.backup_repository is None:
        rep.warn("NO BACKUP REPOSITORY CONFIGURED. A lost disk or volume loses every handshake registration, "
                 "pairing code and pending capsule. The relay runs and /health says so (database.backup.note).")
    else:
        b = inv.backup_repository
        rep.ok(f"backup repository {b.signature()}: full {b.full_day} {b.time} UTC, differential the other days, "
               f"{b.retention_full} full backups kept")
    return rep


def print_report(host: Host, rep: Report) -> None:
    for f in rep.findings:
        tag = {"ok": "[ok]  ", "info": "[info]", "warn": "[WARN]", "FAIL": "[FAIL]"}[f.level]
        host.say(f"{tag} {f.text}")
    if rep.failures:
        host.say(f"check failed: {len(rep.failures)} problem(s)")
    else:
        host.say("check passed")
