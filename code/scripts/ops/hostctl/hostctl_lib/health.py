"""`hostctl health`: every minute (hostctl-health.timer), on every host with the base role.

It looks at the host's own state and hands the result to alerts.process(), which mails only on a
change (and repeats every 6 hours, then one "recovered"). The roles add their own checks here when
they are built.
"""

from __future__ import annotations

from . import alerts, firewall, held, reboot, state
from .facts import REBOOT_REQUIRED, meminfo
from .inventory import HostEntry, Inventory
from .system import Host

GIB = 1024**3
REBOOT_OVERDUE_S = 26 * 3600


def conditions(host: Host, inv: Inventory, me: HostEntry, st: dict) -> dict[str, tuple[str, str]]:
    cur: dict[str, tuple[str, str]] = {}
    total, free = host.disk_usage("/")
    if total:
        share = free / total
        if free < GIB or share < 0.05:
            cur["disk-space"] = ("critical", f"disk /: {free / GIB:.1f} GiB free ({share:.0%})")
        elif free < 5 * GIB or share < 0.20:
            cur["disk-space"] = ("warning", f"disk /: {free / GIB:.1f} GiB free ({share:.0%})")
    mem = meminfo(host)
    if mem.get("MemTotal"):
        share = mem.get("MemAvailable", 0) / mem["MemTotal"]
        if share < 0.10:
            cur["memory"] = ("critical", f"{share:.0%} of memory available")
        elif share < 0.25:
            cur["memory"] = ("warning", f"{share:.0%} of memory available")
    failed = [l.split()[0] for l in host.run(["systemctl", "--failed", "--plain", "--no-legend", "--no-pager"]).out.splitlines() if l.strip()]
    if failed:
        cur["failed-units"] = ("warning", "failed units: " + ", ".join(failed[:10]))
    if not firewall.table_loaded(host):
        cur["firewall"] = ("critical", "the firewall table inet hostctl is not loaded")
    td = dict(l.partition("=")[::2] for l in host.run(["timedatectl", "show", "-p", "NTPSynchronized"]).out.splitlines())
    if td.get("NTPSynchronized") == "no":
        cur["time-sync"] = ("warning", "the clock is not synchronized")
    if host.exists(REBOOT_REQUIRED):
        try:
            age = host.now() - host.mtime(REBOOT_REQUIRED)
        except OSError:
            age = 0
        if age > REBOOT_OVERDUE_S:
            cur["reboot-pending"] = ("warning", f"a reboot has been pending for {age / 3600:.0f} h; the window "
                                                f"{me.reboot_window} UTC did not take it")
    w = reboot.withheld(host)
    if w:
        cur["reboot-withheld"] = ("critical", f"reboot withheld: {w['reason']}; tried again every 30 minutes")
    cur.update(held.weekly(host, st))
    return cur


def run(host: Host, inv: Inventory, me: HostEntry) -> int:
    if reboot.retry_due(host):
        reboot.reboot_if_required(host, inv, me)
    st = state.read(host)
    cur = conditions(host, inv, me, st)
    state.write(host, st)
    alerts.process(host, inv, me, cur, host.now())
    return 0
