"""check for the core (which host, which checkout) and the base role. Read-only."""

from __future__ import annotations

import os
import posixpath

from . import paths, ssh
from .facts import Facts, resolve
from .inventory import HostEntry, Inventory
from .report import Report
from .system import Host

BASE_UBUNTU = ("26.04", "resolute")
SUPPORTED_VIRT = ("kvm", "none")
GIB = 1024**3
MEM_WARN = 0.25
DISK_WARN_SHARE, DISK_WARN_BYTES = 0.20, 5 * GIB
KNOWN_TABLES = {"inet hostctl": "hostctl's own table", "inet f2b-table": "fail2ban's table: left as it is"}


def identify(host: Host, inv: Inventory, facts: Facts, requested: str | None) -> tuple[HostEntry | None, Report]:
    """Which inventory host this is, and a guard against running on the wrong server."""
    rep = Report()
    if requested:
        entry = inv.host(requested)
        if entry is None:
            rep.fail(f"--host {requested}: not in the inventory (hosts: {', '.join(sorted(inv.hosts))})")
            return None, rep
    else:
        names = {n for n in host.hostnames() | {facts.static_hostname} if n}
        matches = {inv.host(n).name for n in names if inv.host(n)}
        if len(matches) != 1:
            rep.question(f"Which inventory host is this? It calls itself {', '.join(sorted(names)) or '(no name)'} "
                         f"and has the addresses {', '.join(sorted(facts.addresses)) or '(none)'}. Run again with "
                         f"--host NAME, NAME one of: {', '.join(sorted(inv.hosts))}.")
            return None, rep
        entry = inv.host(matches.pop())
    resolved = resolve(host, entry.name)
    if not resolved:
        rep.question(f"{entry.name} does not resolve. Is its DNS record in place? hostctl checks that the name "
                     "points to this host before it changes anything.")
    elif not resolved & facts.addresses:
        rep.fail(f"{entry.name} resolves to {', '.join(sorted(resolved))}, none of which is an address of this host "
                 f"({', '.join(sorted(facts.addresses))}): the wrong host, or its DNS record is not corrected yet")
    else:
        rep.ok(f"this host is {entry.name} (roles: {', '.join(entry.roles)}); the name resolves to this host")
    for label, addr in (("ipv4", entry.ipv4), ("ipv6", entry.ipv6)):
        if addr and addr not in facts.addresses:
            rep.fail(f"the inventory gives {entry.name} the {label} address {addr}, which is not on this host")
    return entry, rep


def check_core(host: Host, facts: Facts, tool_dir: str) -> Report:
    rep = Report()
    if host.euid() != 0:
        rep.fail("hostctl must run as root")
    else:
        rep.ok("running as root")
    expected = posixpath.join(paths.CHECKOUT, paths.TOOL_SUBDIR)
    if posixpath.normpath(tool_dir) != posixpath.normpath(expected):
        rep.fail(f"hostctl runs from {tool_dir}; it must run from its checkout {expected} (the bootstrap line)")
        return rep
    try:
        uid, mode = host.owner_and_mode(paths.CHECKOUT)
        if uid != 0 or mode & 0o022:
            rep.fail(f"{paths.CHECKOUT} must be owned by root and not writable by group or others")
        else:
            rep.ok(f"checkout {paths.CHECKOUT} owned by root, not writable by others")
    except OSError:
        rep.fail(f"{paths.CHECKOUT} cannot be read")
    if not facts.checkout_commit:
        rep.fail(f"{paths.CHECKOUT} is not a git checkout")
    elif facts.checkout_dirty:
        rep.fail(f"{paths.CHECKOUT} has local changes: a host runs a pinned commit only (git -C {paths.CHECKOUT} status)")
    else:
        rep.ok(f"tool commit {facts.checkout_commit}")
    return rep


def check_base(host: Host, inv: Inventory, me: HostEntry, facts: Facts) -> Report:
    rep = Report()
    osr = facts.os_release
    if (osr.get("ID"), osr.get("VERSION_ID"), osr.get("VERSION_CODENAME")) != ("ubuntu", *BASE_UBUNTU):
        rep.fail(f"operating system {osr.get('PRETTY_NAME', 'unknown')}: the base role sets up Ubuntu "
                 f"{BASE_UBUNTU[0]} ({BASE_UBUNTU[1]}) only")
    else:
        rep.ok(f"Ubuntu {BASE_UBUNTU[0]} ({BASE_UBUNTU[1]})")
    if facts.arch != "amd64":
        rep.fail(f"architecture {facts.arch or 'unknown'}: amd64 only")
    if facts.container != "none":
        rep.fail(f"running in a container ({facts.container}): the base role needs the host itself")
    elif facts.virt not in SUPPORTED_VIRT:
        rep.fail(f"virtualization {facts.virt}: KVM guests and bare metal only")
    else:
        rep.ok("bare metal" if facts.virt == "none" else f"virtualization {facts.virt}, amd64")

    # --- memory and disk -----------------------------------------------------------------------
    if facts.mem_total:
        share = facts.mem_available / facts.mem_total
        line = (f"memory {facts.mem_total / GIB:.1f} GiB, {facts.mem_available / GIB:.1f} GiB available, "
                + (f"swap {facts.swap_total / GIB:.1f} GiB" if facts.swap_total else "no swap"))
        (rep.warn if share < MEM_WARN else rep.ok)(line + (" (below 25 % available)" if share < MEM_WARN else ""))
    if facts.disk_total:
        tight = facts.disk_free < DISK_WARN_BYTES or facts.disk_free / facts.disk_total < DISK_WARN_SHARE
        line = f"disk /: {facts.disk_free / GIB:.1f} GiB free of {facts.disk_total / GIB:.1f} GiB"
        (rep.warn if tight else rep.ok)(line + (" (below 20 % or 5 GiB)" if tight else ""))

    # --- firewall: one owner -------------------------------------------------------------------
    if facts.nft_tables is None:
        rep.info("nftables is not installed yet; apply installs it (no other nftables table can exist without it)")
    else:
        for t in facts.nft_tables:
            if t in KNOWN_TABLES:
                rep.info(f"nftables table {t}: {KNOWN_TABLES[t]}")
            else:
                rep.question(f"nftables table {t} is neither hostctl's nor fail2ban's. The base role is this host's "
                             "only firewall owner: who set it up? Remove it (nft delete table " + t + ") and run "
                             "again, or tell the tool's author which role should own it.")
    if facts.ufw_active:
        rep.question("ufw is active. The base role is this host's only firewall owner: turn ufw off "
                     "(ufw disable) and run again?")
    if facts.nftables_service_enabled:
        rep.question("nftables.service is enabled: at boot it loads /etc/nftables.conf, which on Ubuntu starts "
                     "with 'flush ruleset' and would remove hostctl's and fail2ban's tables. Disable it "
                     "(systemctl disable nftables) and run again?")

    # --- SSH -------------------------------------------------------------------------------------
    rep.extend(ssh.check(facts))

    # --- the rest ----------------------------------------------------------------------------------
    if facts.static_hostname != me.name:
        rep.info(f"host name is {facts.static_hostname or '(none)'}; apply sets it to {me.name}")
    if facts.ntp != "yes":
        rep.info("time sync is off; apply turns it on")
    elif facts.ntp_synchronized != "yes":
        rep.warn("time sync is on but the clock is not synchronized yet")
    else:
        rep.ok("time synchronized")
    if facts.reboot_required:
        rep.info(f"a reboot is pending; hostctl-reboot.timer takes it at {me.reboot_window} UTC")
    if facts.failed_units:
        rep.warn(f"failed units: {', '.join(facts.failed_units)}")
    if facts.cloud_init:
        rep.info("cloud-init is installed; apply tells it to keep the host name and /etc/hosts")
    ports = sorted({f"{a}:{p} ({proc})" for a, p, proc in facts.listening})
    rep.info(f"listening TCP: {', '.join(ports) if ports else 'nothing'}")
    return rep
