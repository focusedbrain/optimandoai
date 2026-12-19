"""`hostctl health`: every minute (hostctl-health.timer), on every host with the base role.

It looks at the host's own state and hands the result to alerts.process(), which mails only on a
change (and repeats every 6 hours, then one "recovered"). Refused outbound traffic is read from the
firewall's drop log and alerted by drops.check(), in its own mail. The roles add their own checks
here when they are built.
"""

from __future__ import annotations

import calendar
import time

from . import alerts, base, drops, firewall, held, mainlink, reboot, relay, state
from .facts import REBOOT_REQUIRED, meminfo
from .inventory import HostEntry, Inventory
from .system import Host

GIB = 1024**3
REBOOT_OVERDUE_S = 26 * 3600
# apt.systemd.daily touches these only when the step succeeded: apt-get update (apt-daily.service)
# and unattended-upgrade (apt-daily-upgrade.service). Before the first touch the age counts from
# the base role's updates policy file, written on the first run.
UPDATE_STAMP = "/var/lib/apt/periodic/update-stamp"
UPGRADE_STAMP = "/var/lib/apt/periodic/upgrade-stamp"
UPDATES_LATE_S = 3 * 86400


def _mtime(host: Host, path: str) -> float | None:
    try:
        return host.mtime(path)
    except OSError:
        return None


def updates_late(host: Host, now: float) -> str | None:
    """Why the unattended security updates are late (none for 3 days), or None."""
    since = _mtime(host, base.APT_FILE)
    if since is None:
        return None
    late = []
    for path, what in ((UPDATE_STAMP, "package lists refreshed (apt-daily.service)"),
                       (UPGRADE_STAMP, "unattended-upgrade finished (apt-daily-upgrade.service)")):
        last = _mtime(host, path)
        if now - (last if last is not None else since) >= UPDATES_LATE_S:
            when = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(last)) if last is not None else "never since setup"
            late.append(f"{what}: last success {when}")
    if not late:
        return None
    return ("unattended security updates have not run successfully for 3 days or more (" + "; ".join(late)
            + "). See journalctl -u apt-daily.service -u apt-daily-upgrade.service and /var/log/unattended-upgrades/;"
            " blocked downloads show in journalctl -k -g hostctl-out-drop")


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
    late = updates_late(host, host.now())
    if late:
        cur["security-updates"] = ("warning", late)
    w = reboot.withheld(host)
    if w:
        cur["reboot-withheld"] = ("critical", f"reboot withheld: {w['reason']}; tried again every 30 minutes")
    cur.update(held.weekly(host, st))
    return cur


CERT_WARN_DAYS, CERT_CRITICAL_DAYS = 14, 7
BACKUP_LATE_S, BACKUP_CRITICAL_S = 26 * 3600, 50 * 3600
JWKS_STALE_S = 3600


def _cert_days(host: Host, path: str) -> float | None:
    r = host.run(["openssl", "x509", "-enddate", "-noout", "-in", path])
    if not r.ok or "=" not in r.out:
        return None
    try:
        end = calendar.timegm(time.strptime(r.out.strip().split("=", 1)[1].replace(" GMT", "").strip(), "%b %d %H:%M:%S %Y"))
    except ValueError:
        return None
    return (end - host.now()) / 86400


def relay_conditions(host: Host, inv: Inventory, me: HostEntry) -> dict[str, tuple[str, str]]:
    """The relay role's own conditions on the relay host."""
    cur: dict[str, tuple[str, str]] = {}
    rst = relay.state(host)
    if not rst.get("volume"):
        return cur                      # not set up yet
    now = host.now()
    db_ok = False
    if not relay.mounted(host):
        cur["relay-volume"] = ("critical", "the data volume is not open: main's key release has not unlocked it (it is "
                                           "tried every 30 s). With the recovery passphrase: hostctl relay-volume open "
                                           "--passphrase")
    elif not relay.primary_answers(host, inv):
        cur["relay-database"] = ("critical", "Patroni has no primary: PostgreSQL does not serve the relay "
                                             f"(journalctl -u {relay.UNIT_PATRONI})")
    else:
        db_ok = True
    ok, body = relay.relay_health(host, inv)
    if not ok:
        cur["relay"] = ("critical", f"the relay's /health does not answer 200 ({body if isinstance(body, str) else 'HTTP 503'}; "
                                    f"journalctl -u {relay.UNIT_RELAY})")
    m = rst.get("relay", {}).get("measured_reboot")
    if ok and isinstance(m, dict) and "seconds" not in m:
        m["seconds"] = int(now - m["from"])
        relay.save_state(host, rst)
    if isinstance(m, dict) and "seconds" in m:
        cur["relay-reboot-measured"] = ("info", f"the measured reboot: the relay answered again {m['seconds']} s after "
                                                "the reboot began")
    age = mainlink.handshake_age(host, now)
    if age is None or age > mainlink.HANDSHAKE_LATE_S:
        cur["tunnel"] = ("warning", "main does not answer through the tunnel (last handshake "
                                    f"{'never' if age is None else f'{int(age)} s ago'}): reboots are withheld, and "
                                    "after a reboot the volume would wait for it")
    why = relay.refresh_jwks(host, inv)
    if why:
        try:
            stale = now - host.mtime(relay.JWKS_FILE) > JWKS_STALE_S
        except OSError:
            stale = True
        if stale:
            cur["login-keys"] = ("warning", f"the login keys could not be renewed for an hour ({why}); a new signing key "
                                            "of the identity provider would not be accepted")
    if host.exists(relay.cert_path(inv)):
        days = _cert_days(host, relay.cert_path(inv))
        if days is None:
            cur["certificate"] = ("warning", f"the certificate of {inv.relay.name} cannot be read")
        elif days < CERT_WARN_DAYS:
            cur["certificate"] = ("critical" if days < CERT_CRITICAL_DAYS else "warning",
                                  f"the certificate of {inv.relay.name} expires in {days:.0f} days; certbot.timer "
                                  "did not renew it (journalctl -u certbot)")
    if inv.relay.backup_repository is None:
        cur["backup"] = ("info", "NO BACKUP REPOSITORY CONFIGURED: a lost disk loses every handshake registration, pairing "
                                 "code and pending capsule. Switch it on: relay.backup_repository in the inventory, one apply")
    elif relay.backup_active(host, inv) and db_ok:
        try:
            out = relay.psql(host, "SELECT coalesce(extract(epoch FROM o.last_backup_at)::bigint, 0), a.failed_count, "
                                   "coalesce(a.last_failed_time > coalesce(a.last_archived_time, 'epoch'), false) "
                                   "FROM pg_stat_archiver a LEFT JOIN relay.ops_status o ON true;\n",
                             db="relay", port=inv.relay.database.port, tuples=True).strip().split("|")
            last, failing = int(out[0]), out[2] == "t"
        except (relay.StepFailed, ValueError, IndexError):
            last, failing = None, False
        if failing:
            cur["wal-archive"] = ("critical", "WAL archiving to the backup store fails (pg_stat_archiver): the newest "
                                              "changes are not in the backup")
        if last is not None:
            late = now - last if last else None
            if late is None or late > BACKUP_LATE_S:
                cur["backup"] = ("critical" if late is None or late > BACKUP_CRITICAL_S else "warning",
                                 "no backup " + ("recorded yet" if late is None else f"for {late / 3600:.0f} h")
                                 + f" (journalctl -u 'wrdesk-relay-backup@*')")
    return cur


def run(host: Host, inv: Inventory, me: HostEntry) -> int:
    if "main-link" in me.roles:
        st = state.read(host)
        cur = mainlink.conditions(host, inv, me, st)
        state.write(host, st)
        alerts.process(host, inv, me, cur, host.now())
        return 0
    if reboot.retry_due(host):
        reboot.reboot_if_required(host, inv, me)
    st = state.read(host)
    cur = conditions(host, inv, me, st)
    state.write(host, st)
    if "relay" in me.roles:
        try:
            cur.update(relay_conditions(host, inv, me))
        except Exception as e:  # noqa: BLE001 - the other conditions must still be sent
            cur["relay-checks"] = ("warning", f"the relay's health checks failed: {type(e).__name__}: {str(e)[:200]}")
    # refused outbound traffic: its own mail, by user and destination (drops.py)
    try:
        sensor = drops.check(host, inv, me, host.now())
    except Exception as e:  # noqa: BLE001 - the other conditions must still be sent
        sensor = ("warning", f"the outbound drop sensor failed: {type(e).__name__}: {str(e)[:200]}")
    if sensor:
        cur["drop-sensor"] = sensor
    alerts.process(host, inv, me, cur, host.now())
    return 0
