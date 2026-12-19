"""The base role: what every fresh host gets, in this order.

host name, time sync, packages (and the first security updates), the alert sender's user and
mailbox, journald, the updates policy, SSH, the hostctl command and its units, the firewall (with
it, the image's units that only fetch from the internet are switched off: SWITCHED_OFF).
Every item compares what is on the host with what it should be and becomes a change only where
they differ; a second run on a set-up host plans nothing.
"""

from __future__ import annotations

import dataclasses
import os
import posixpath

from . import alerts, drops, firewall, paths, ssh
from .facts import Facts
from .inventory import HostEntry, Inventory
from .plan import Change
from .system import Host

PACKAGES = ("nftables", "unattended-upgrades", "git", "python3-yaml")
APT_ENV = {"DEBIAN_FRONTEND": "noninteractive"}

APT_FILE = "/etc/apt/apt.conf.d/52hostctl-updates"
APT_TEXT = (
    "// Written by hostctl (base role). Security updates are installed unattended; apt never reboots\n"
    "// by itself: hostctl-reboot.timer reboots in this host's window when an update needs it.\n"
    'APT::Periodic::Update-Package-Lists "1";\n'
    'APT::Periodic::Unattended-Upgrade "1";\n'
    'Unattended-Upgrade::Automatic-Reboot "false";\n'
)
JOURNALD_FILE = "/etc/systemd/journald.conf.d/50-hostctl.conf"
JOURNALD_TEXT = "# Written by hostctl (base role).\n[Journal]\nStorage=persistent\nSystemMaxUse=500M\n"
CLOUD_FILE = "/etc/cloud/cloud.cfg.d/99-hostctl.cfg"
CLOUD_TEXT = ("# Written by hostctl (base role): the host name and /etc/hosts are set by hostctl.\n"
              "preserve_hostname: true\nmanage_etc_hosts: false\n")
# Units of the Ubuntu image that only fetch from the internet and have no use on these hosts: the
# outbound rules give them nothing to reach. Masked, so no package update starts them again.
SWITCHED_OFF = {
    "fwupd-refresh": ("fwupd-refresh.timer", "fwupd-refresh.service"),   # firmware metadata
    "motd-news": ("motd-news.timer", "motd-news.service"),               # news in the login message
    "pollinate": ("pollinate.service",),                                 # random seed from the network
}


def units(me: HostEntry) -> dict[str, str]:
    return {
        "hostctl-firewall.service": (
            "[Unit]\nDescription=hostctl: load the firewall table inet hostctl\n"
            "DefaultDependencies=no\nAfter=local-fs.target\nBefore=network-pre.target shutdown.target\n"
            "Wants=network-pre.target\nConflicts=shutdown.target\n\n"
            f"[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/usr/sbin/nft -f {firewall.RULES_FILE}\n\n"
            "[Install]\nWantedBy=sysinit.target\n"),
        "hostctl-health.service": (
            "[Unit]\nDescription=hostctl: health check and alerts\n\n"
            f"[Service]\nType=oneshot\nExecStart={paths.BIN_LINK} health\nTimeoutStartSec=300\n"),
        "hostctl-health.timer": (
            "[Unit]\nDescription=hostctl: health check every minute\n\n"
            "[Timer]\nOnBootSec=2min\nOnUnitActiveSec=1min\nAccuracySec=10s\n\n[Install]\nWantedBy=timers.target\n"),
        "hostctl-reboot.service": (
            "[Unit]\nDescription=hostctl: reboot when an update needs it\n\n"
            f"[Service]\nType=oneshot\nExecStart={paths.BIN_LINK} reboot-if-required\n"),
        "hostctl-reboot.timer": (
            f"[Unit]\nDescription=hostctl: reboot window {me.reboot_window} UTC\n\n"
            f"[Timer]\nOnCalendar=*-*-* {me.reboot_window}:00 UTC\nAccuracySec=1min\n\n[Install]\nWantedBy=timers.target\n"),
    }


def _file_change(host: Host, path: str, text: str, mode: int, what: str, after=None, restarts=()) -> list[Change]:
    try:
        current = host.read_text(path) if host.exists(path) else None
    except OSError:
        current = None
    if current == text:
        return []

    def do() -> None:
        host.make_dir(posixpath.dirname(path), 0o755, what)
        host.write_file(path, text.encode(), mode, what)
        if after:
            after()

    return [Change(f"{'write' if current is None else 'update'} {path}: {what}", do, restarts=tuple(restarts))]


def units_to_switch_off(host: Host) -> list[str]:
    """The units of SWITCHED_OFF this host has and that are not masked yet."""
    out = []
    for units in SWITCHED_OFF.values():
        for u in units:
            state = host.run(["systemctl", "show", "-p", "LoadState", "--value", u]).out.strip()
            if state and state not in ("masked", "not-found"):
                out.append(u)
    return out


def switch_off_change(host: Host) -> Change | None:
    units = units_to_switch_off(host)
    if not units:
        return None
    names = [n for n, us in SWITCHED_OFF.items() if any(u in units for u in us)]

    def do() -> None:
        host.change(["systemctl", "mask", "--now", *units], "switch off " + ", ".join(names))
        host.run(["systemctl", "reset-failed", *units])

    return Change(f"switch off {', '.join(names)} (mask {', '.join(units)}): they only fetch from the internet, "
                  "which the outbound rules do not allow them", do)


def known_drops_changes(host: Host, inv: Inventory, me: HostEntry) -> list[Change]:
    text = drops.known_text(inv, me)
    what = "refused outbound traffic marked known and harmless (inventory known_drops): it stays refused, only its alert stops"
    if text is None:
        if not host.exists(drops.KNOWN_FILE):
            return []
        return [Change(f"remove {drops.KNOWN_FILE}: no refused outbound traffic is marked known any more; every "
                       "line alerts again", lambda: host.remove_file(drops.KNOWN_FILE, "the known refused traffic"))]
    return [dataclasses.replace(c, detail="\n".join(drops.known_lines(inv, me)))
            for c in _file_change(host, drops.KNOWN_FILE, text, 0o600, what)]


def _hosts_text(current: str, me: HostEntry) -> str:
    line = f"127.0.1.1\t{me.name} {me.short}"
    lines = [l for l in current.splitlines() if not l.startswith("127.0.1.1")]
    at = next((i + 1 for i, l in enumerate(lines) if l.startswith("127.0.0.1")), 0)
    lines.insert(at, line)
    return "\n".join(lines) + "\n"


def changes(host: Host, inv: Inventory, me: HostEntry, facts: Facts, tool_entry: str,
            alert_answers: dict | None, firewall_pending: list, first_run: bool,
            role_changes: list[Change] | None = None, local: dict | None = None) -> list[Change]:
    """role_changes: the other roles' steps that come before the firewall (their users exist when
    the rules name them). local: answers kept on this host that the rules need (link.py)."""
    out: list[Change] = []

    # host name, /etc/hosts, cloud-init
    if facts.static_hostname != me.name:
        out.append(Change(f"set the host name to {me.name} (now {facts.static_hostname or '(none)'})",
                          lambda: host.change(["hostnamectl", "set-hostname", me.name], "set the host name")))
    try:
        hosts_now = host.read_text("/etc/hosts")
    except OSError:
        hosts_now = "127.0.0.1\tlocalhost\n"
    out += _file_change(host, "/etc/hosts", _hosts_text(hosts_now, me), 0o644, f"127.0.1.1 is {me.name}")
    if facts.cloud_init:
        out += _file_change(host, CLOUD_FILE, CLOUD_TEXT, 0o644, "cloud-init keeps the host name and /etc/hosts")

    # time
    if facts.ntp != "yes":
        out.append(Change("turn time sync on (systemd-timesyncd)",
                          lambda: host.change(["timedatectl", "set-ntp", "true"], "turn time sync on")))

    # packages
    missing = [p for p in PACKAGES if p not in facts.installed]
    if missing:
        def install() -> None:
            host.change(["apt-get", "update"], "refresh the package lists", env=APT_ENV)
            host.change(["apt-get", "install", "-y", "--no-install-recommends", *missing], "install packages", env=APT_ENV)
        out.append(Change(f"install packages: {', '.join(missing)}", install))
    if first_run:
        def upgrade() -> None:
            host.change(["apt-get", "update"], "refresh the package lists", env=APT_ENV)
            host.change(["unattended-upgrade", "-v"], "install pending security updates", env=APT_ENV, timeout=3600)
        out.append(Change("install pending security updates now (first run; afterwards unattended, daily)", upgrade,
                          restarts=("services the updates restart (needrestart)",)))

    # the alert sender's own user and the mailbox
    if not host.run(["getent", "passwd", alerts.USER]).ok:
        out.append(Change(f"create the system user {alerts.USER} (sends this host's alerts; the firewall lets it "
                          "reach the submission port)",
                          lambda: host.change(["useradd", "--system", "--no-create-home", "--home-dir", "/nonexistent",
                                               "--shell", "/usr/sbin/nologin", alerts.USER], "create the alert user")))
    if alert_answers:
        out += alerts.config_changes(host, alert_answers)

    # journald, updates policy
    out += _file_change(host, JOURNALD_FILE, JOURNALD_TEXT, 0o644, "journal kept on disk, at most 500 MB",
                        after=lambda: host.change(["systemctl", "restart", "systemd-journald"], "restart journald"),
                        restarts=("systemd-journald",))
    out += _file_change(host, APT_FILE, APT_TEXT, 0o644, "security updates unattended, apt never reboots by itself")

    # SSH
    out += ssh.changes(host, facts)

    # the command and its units
    link = host.readlink(paths.BIN_LINK)
    if link != tool_entry:
        out.append(Change(f"link {paths.BIN_LINK} -> {tool_entry}",
                          lambda: host.change(["ln", "-sfn", tool_entry, paths.BIN_LINK], "link the hostctl command")))
    unit_changes: list[Change] = []
    for name, text in units(me).items():
        unit_changes += _file_change(host, f"{paths.UNIT_DIR}/{name}", text, 0o644, f"unit {name}")
    out += unit_changes
    timers = [t for t in ("hostctl-health.timer", "hostctl-reboot.timer")
              if host.run(["systemctl", "is-enabled", t]).out.strip() != "enabled"
              or host.run(["systemctl", "is-active", t]).out.strip() != "active"]
    if unit_changes or timers:
        def enable() -> None:
            host.change(["systemctl", "daemon-reload"], "reload systemd")
            host.change(["systemctl", "enable", "--now", "hostctl-health.timer", "hostctl-reboot.timer"], "start the timers")
            host.change(["systemctl", "restart", "hostctl-health.timer", "hostctl-reboot.timer"], "apply the timer settings")
        out.append(Change(f"systemd: reload units; health check every minute, reboot window {me.reboot_window} UTC",
                          enable, restarts=("hostctl timers",)))
    if host.exists(firewall.RULES_FILE) and host.run(["systemctl", "is-enabled", "hostctl-firewall.service"]).out.strip() != "enabled":
        out.append(Change("load the firewall rule set at boot (hostctl-firewall.service)",
                          lambda: host.change(["systemctl", "enable", "hostctl-firewall.service"], "enable at boot")))

    # refused outbound traffic known and harmless: read by the health check, so only through a plan
    out += known_drops_changes(host, inv, me)

    # the other roles' steps that the rules need (their packages, users, the tunnel)
    out += role_changes or []

    # firewall last: everything it names exists by now
    out += firewall.changes(host, inv, me, "nftables" in facts.installed and host.which("nft") is not None, firewall_pending,
                            cloud_init=facts.cloud_init, before=switch_off_change(host), local=local)
    return out
