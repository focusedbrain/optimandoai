"""Read-only facts about this host, collected once by check and used by the plan.

Nothing here changes the host. Every reader tolerates a missing tool: a fresh Ubuntu may lack one
until apply installs it, and the check says so.
"""

from __future__ import annotations

import ipaddress
import re
from dataclasses import dataclass, field

from . import paths
from .system import Host

REBOOT_REQUIRED = "/run/reboot-required"


@dataclass
class Facts:
    os_release: dict = field(default_factory=dict)
    arch: str = ""
    virt: str = ""
    container: str = ""
    addresses: set = field(default_factory=set)        # every address on this host's interfaces
    static_hostname: str = ""
    mem_total: int = 0
    mem_available: int = 0
    swap_total: int = 0
    disk_total: int = 0
    disk_free: int = 0
    listening: list = field(default_factory=list)        # (address, port, process)
    nft_tables: list | None = None                       # ["inet f2b-table", ...]; None: nft missing
    ufw_active: bool = False
    nftables_service_enabled: bool = False
    sshd: dict = field(default_factory=dict)             # sshd -T, key -> list of values
    sshd_error: str = ""
    root_keys: int = 0                                   # count only; keys are never changed or printed
    reboot_required: bool = False
    ntp: str = ""
    ntp_synchronized: str = ""
    failed_units: list = field(default_factory=list)
    installed: set = field(default_factory=set)          # installed package names (of those asked)
    cloud_init: bool = False
    checkout_commit: str = ""
    checkout_dirty: bool = False


def os_release(host: Host) -> dict:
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


def local_addresses(host: Host) -> set[str]:
    out = set()
    for line in host.run(["ip", "-o", "addr", "show"]).out.splitlines():
        m = re.search(r"\binet6? ([0-9a-fA-F.:]+)/\d+", line)
        if m:
            try:
                out.add(str(ipaddress.ip_address(m.group(1))))
            except ValueError:
                pass
    return out


def resolve(host: Host, name: str) -> set[str]:
    out = set()
    for line in host.run(["getent", "ahosts", name]).out.splitlines():
        cols = line.split()
        if cols:
            try:
                out.add(str(ipaddress.ip_address(cols[0])))
            except ValueError:
                pass
    return out


def meminfo(host: Host) -> dict[str, int]:
    out = {}
    try:
        for line in host.read_text("/proc/meminfo").splitlines():
            m = re.match(r"^(\w+):\s+(\d+) kB", line)
            if m:
                out[m.group(1)] = int(m.group(2)) * 1024
    except OSError:
        pass
    return out


def listening(host: Host) -> list[tuple[str, int, str]]:
    found = []
    for line in host.run(["ss", "-Hltnp"]).out.splitlines():
        cols = line.split()
        if len(cols) < 4:
            continue
        addr, _, port = cols[3].rpartition(":")
        if not port.isdigit():
            continue
        m = re.search(r'users:\(\("([^"]+)"', line)
        found.append((addr, int(port), m.group(1) if m else "?"))
    return found


def sshd_effective(host: Host) -> tuple[dict, str]:
    r = host.run(["/usr/sbin/sshd", "-T"])
    if not r.ok:
        return {}, (r.err or r.out).strip()[-300:] or f"exit {r.rc}"
    conf: dict[str, list[str]] = {}
    for line in r.out.splitlines():
        key, _, value = line.strip().partition(" ")
        if key:
            conf.setdefault(key.lower(), []).append(value.strip())
    return conf, ""


def count_keys(host: Host, path: str = "/root/.ssh/authorized_keys") -> int:
    try:
        text = host.read_text(path)
    except (OSError, UnicodeDecodeError):
        return 0
    return sum(1 for l in text.splitlines() if l.strip() and not l.lstrip().startswith("#"))


def installed_packages(host: Host, names) -> set[str]:
    r = host.run(["dpkg-query", "-W", "-f", "${Package}\t${Status}\n", *names])
    out = set()
    for line in r.out.splitlines():
        name, _, status = line.partition("\t")
        if status.endswith(" installed"):
            out.add(name)
    return out


def collect(host: Host, packages=()) -> Facts:
    f = Facts()
    f.os_release = os_release(host)
    f.arch = host.run(["dpkg", "--print-architecture"]).out.strip()
    f.container = host.run(["systemd-detect-virt", "--container"]).out.strip() or "none"
    f.virt = host.run(["systemd-detect-virt"]).out.strip() or "none"
    f.addresses = local_addresses(host)
    try:
        f.static_hostname = host.read_text("/etc/hostname").strip().lower()
    except OSError:
        f.static_hostname = ""
    mem = meminfo(host)
    f.mem_total, f.mem_available, f.swap_total = mem.get("MemTotal", 0), mem.get("MemAvailable", 0), mem.get("SwapTotal", 0)
    f.disk_total, f.disk_free = host.disk_usage("/")
    f.listening = listening(host)
    if host.which("nft"):
        r = host.run(["nft", "list", "tables"])
        f.nft_tables = [l.strip()[len("table "):] for l in r.out.splitlines() if l.strip().startswith("table ")]
    if host.which("ufw"):
        f.ufw_active = "Status: active" in host.run(["ufw", "status"]).out
    f.nftables_service_enabled = host.run(["systemctl", "is-enabled", "nftables.service"]).out.strip() == "enabled"
    f.sshd, f.sshd_error = sshd_effective(host)
    f.root_keys = count_keys(host)
    f.reboot_required = host.exists(REBOOT_REQUIRED)
    td = dict(l.partition("=")[::2] for l in host.run(["timedatectl", "show", "-p", "NTP", "-p", "NTPSynchronized"]).out.splitlines())
    f.ntp, f.ntp_synchronized = td.get("NTP", ""), td.get("NTPSynchronized", "")
    f.failed_units = [l.split()[0] for l in host.run(["systemctl", "--failed", "--plain", "--no-legend", "--no-pager"]).out.splitlines() if l.strip()]
    f.installed = installed_packages(host, packages) if packages else set()
    f.cloud_init = host.exists("/etc/cloud/cloud.cfg")
    f.checkout_commit = host.run(["git", "-C", paths.CHECKOUT, "rev-parse", "HEAD"]).out.strip()
    f.checkout_dirty = bool(host.run(["git", "-C", paths.CHECKOUT, "status", "--porcelain", "--untracked-files=no"]).out.strip())
    return f
