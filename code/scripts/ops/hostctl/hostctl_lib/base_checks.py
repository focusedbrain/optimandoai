"""check for the core (which host, which checkout) and the base role. Read-only."""

from __future__ import annotations

import ipaddress
import posixpath

from . import dns, firewall, paths, ssh
from .facts import Facts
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
    if "main-link" in entry.roles:
        rep.ok(f"this host is {entry.name} (roles: {', '.join(entry.roles)}); its name is not checked in public DNS "
               "(main is reached through Cloudflare, its own address is not published)")
        return entry, rep
    check_public_name(rep, host, entry, facts)
    for label, addr in (("ipv4", entry.ipv4), ("ipv6", entry.ipv6)):
        if addr and addr not in facts.addresses:
            rep.fail(f"the inventory gives {entry.name} the {label} address {addr}, which is not on this host")
    return entry, rep


def global_addresses(addresses) -> set[str]:
    """The host's own addresses that the internet can reach: no loopback, link-local or private."""
    return {a for a in addresses if ipaddress.ip_address(a).is_global}


def check_public_name(rep: Report, host: Host, entry: HostEntry, facts: Facts) -> None:
    """The name must point to this host in public DNS: every A record (at least one) and every
    AAAA record (none is fine) is one of this host's global addresses. /etc/hosts and the local
    resolver are not asked (dns.py says which resolvers are)."""
    look = dns.public_lookup(host, entry.name)
    own = global_addresses(facts.addresses)
    own_text = ", ".join(sorted(own)) or "none"
    if look.answer is None:
        rep.fail(f"{entry.name}: no public resolver answered ({'; '.join(look.tried)}). hostctl asks public DNS "
                 "directly over port 53, never /etc/hosts or the local resolver; it does not go on without an "
                 "answer. Check that this host reaches the internet, then run again")
        return
    ans = look.answer
    where = f"public DNS ({ans.server})"
    if ans.nxdomain or not ans.a:
        rep.fail(f"{entry.name} has no A record in {where}" + (" (the name does not exist)" if ans.nxdomain else "")
                 + ": is its DNS record in place? hostctl checks that the name points to this host before it "
                 "changes anything")
        return
    bad = False
    if ans.a - own:
        rep.fail(f"{entry.name}: the A record in {where} is {', '.join(sorted(ans.a))}, not this host's address "
                 f"(global addresses here: {own_text}): the wrong host, or its DNS record is not corrected yet")
        bad = True
    if ans.aaaa - own:
        rep.fail(f"{entry.name}: the AAAA record in {where} is {', '.join(sorted(ans.aaaa))}, not this host's "
                 f"address (global addresses here: {own_text}): correct or remove the AAAA record")
        bad = True
    if not bad:
        v6 = f"AAAA {', '.join(sorted(ans.aaaa))}" if ans.aaaa else "no AAAA record"
        rep.ok(f"this host is {entry.name} (roles: {', '.join(entry.roles)}); {where}: "
               f"A {', '.join(sorted(ans.a))}, {v6}: this host")


def hosts_file_lines(text: str, me: HostEntry) -> list[tuple[str, str]]:
    """(address, line) of every /etc/hosts line that names this host (full or short name)."""
    out = []
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].split()
        if len(line) >= 2 and {n.lower() for n in line[1:]} & {me.name, me.short}:
            out.append((line[0], " ".join(line)))
    return out


def check_hosts_file(rep: Report, host: Host, me: HostEntry, facts: Facts) -> None:
    """/etc/hosts is local only and is not the name check. A loopback line for the host's name is
    the Ubuntu convention (apply writes 127.0.1.1 NAME SHORT); a line that sends the name to an
    address that is not this host's misleads local programs."""
    try:
        text = host.read_text("/etc/hosts")
    except OSError:
        return
    for addr, line in hosts_file_lines(text, me):
        try:
            ip = ipaddress.ip_address(addr)
        except ValueError:
            continue
        if ip.is_loopback:
            rep.info(f"/etc/hosts: '{line}' (loopback, local only; the name check asks public DNS); "
                     f"apply keeps one such line: 127.0.1.1 {me.name} {me.short}")
        elif str(ip) not in facts.addresses:
            rep.warn(f"/etc/hosts: '{line}' sends the name to {ip}, which is not on this host; local programs "
                     "reach that address for it. apply leaves this line as it is")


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
    missing = [u for u in firewall.SERVICE_USERS if not host.run(["getent", "passwd", u]).ok]
    if missing:
        rep.fail(f"system user(s) {', '.join(missing)} missing: the outbound firewall rules let them through by "
                 "name (apt, the local resolver, DHCP), and nft refuses rules that name a missing user")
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
    check_hosts_file(rep, host, me, facts)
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
