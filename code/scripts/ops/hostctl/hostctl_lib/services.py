"""Services that hostctl writes and starts (relay role on out1, main-link role on main).

One service is one step in three kinds of changes, always in this order:
  1. its unit file (unit_file) and its settings files (settings_file): written, and before the
     write a record that the service must be restarted (unit, settings that need it) or reloaded
     (settings it re-reads) is kept in PENDING_FILE;
  2. ensure: daemon-reload, enable at boot, then start it, or restart / reload it as recorded, and
     clear the record. Nothing is enabled or started before its unit file exists.
A run that stops between 1 and 2 leaves the record, so the next run finishes the step although
the files are in place; ensure is planned too when the service is not enabled, not running, or
systemd still has an older copy of the unit (NeedDaemonReload).
"""

from __future__ import annotations

import json
import posixpath

from . import paths
from .plan import Change
from .system import Host

PENDING_FILE = f"{paths.STATE_DIR}/pending-restarts.json"
_STRENGTH = {None: 0, "reload": 1, "restart": 2}


def _read(host: Host) -> dict:
    try:
        d = json.loads(host.read_text(PENDING_FILE)) if host.exists(PENDING_FILE) else {}
    except (OSError, ValueError):
        return {}
    return d if isinstance(d, dict) else {}


def _save(host: Host, d: dict) -> None:
    host.make_dir(paths.STATE_DIR, 0o700, "hostctl state")
    host.write_file(PENDING_FILE, (json.dumps(d, indent=2, sort_keys=True) + "\n").encode(), 0o600,
                    "services to restart or reload (cleared once done)")


def pending(host: Host, unit: str) -> str | None:
    a = _read(host).get(unit)
    return a if a in ("reload", "restart") else None


def mark(host: Host, unit: str, action: str) -> None:
    d = _read(host)
    if _STRENGTH[action] > _STRENGTH[d.get(unit) if d.get(unit) in _STRENGTH else None]:
        d[unit] = action
        _save(host, d)


def clear(host: Host, unit: str) -> None:
    d = _read(host)
    if unit in d:
        del d[unit]
        _save(host, d)


def stronger(a: str | None, b: str | None) -> str | None:
    return a if _STRENGTH[a] >= _STRENGTH[b] else b


def current(host: Host, path: str) -> str | None:
    try:
        return host.read_text(path) if host.exists(path) else None
    except OSError:
        return None


def is_active(host: Host, unit: str) -> bool:
    return host.run(["systemctl", "is-active", unit]).out.strip() == "active"


def is_enabled(host: Host, unit: str) -> bool:
    return host.run(["systemctl", "is-enabled", unit]).out.strip() == "enabled"


def needs_daemon_reload(host: Host, unit: str) -> bool:
    return host.run(["systemctl", "show", "-p", "NeedDaemonReload", "--value", unit]).out.strip() == "yes"


def unit_file(host: Host, name: str, text: str, what: str, action: str | None = "restart") -> list[Change]:
    """Write /etc/systemd/system/<name>. action: what the service needs once it is written
    (None: nothing, as for the data volume, which a restart would close under the database)."""
    path = f"{paths.UNIT_DIR}/{name}"
    cur = current(host, path)
    if cur == text:
        return []

    def do() -> None:
        if action:
            mark(host, name, action)
        host.write_file(path, text.encode(), 0o644, f"unit {name}")
        host.change(["systemctl", "daemon-reload"], "reload systemd")

    return [Change(f"{'write' if cur is None else 'update'} unit {name}: {what}", do,
                   restarts=(name,) if action == "restart" and cur is not None else ())]


def settings_file(host: Host, unit: str, path: str, text: str, mode: int, what: str, action: str = "reload",
                  owner: str | None = None, detail: bool = True, dir_mode: int = 0o755) -> list[Change]:
    """A file the service reads; action: what it needs after a change (only when it runs)."""
    cur = current(host, path)
    if cur == text:
        return []

    def do() -> None:
        mark(host, unit, action)
        host.make_dir(posixpath.dirname(path), dir_mode, what)
        host.write_file(path, text.encode(), mode, what)
        if owner:
            host.change(["chown", f"{owner}:{owner}", path], f"{path} belongs to {owner}")

    return [Change(f"{'write' if cur is None else 'update'} {path}: {what}", do,
                   detail=text.rstrip("\n") if detail else "",
                   restarts=(f"{unit}{' (reload)' if action == 'reload' else ''}",) if cur is not None else ())]


def ensure(host: Host, unit: str, what: str, planned: list[Change] = (), start: bool = True,
           reload_cmd: str = "reload", before=None, after=None) -> list[Change]:
    """The last change of a service's step: enabled at boot; with start, running, restarted or
    reloaded as recorded (or as the changes planned before it in this run will record).
    planned: this run's file changes of the service. before/after: callables run first / last."""
    changed = bool(planned)
    enabled, active = is_enabled(host, unit), is_active(host, unit)
    rec = pending(host, unit)
    if not changed and enabled and (active or not start) and rec is None and not needs_daemon_reload(host, unit):
        return []

    def do() -> None:
        if before:
            before()
        host.change(["systemctl", "daemon-reload"], "reload systemd")
        if not is_enabled(host, unit):
            host.change(["systemctl", "enable", unit], f"start {what} at boot")
        if start:
            act = pending(host, unit)
            if not is_active(host, unit):
                host.change(["systemctl", "start", unit], f"start {what}", timeout=600)
            elif act == "restart":
                host.change(["systemctl", "restart", unit], f"restart {what}", timeout=600)
            elif act == "reload":
                host.change(["systemctl", reload_cmd, unit], f"reload {what}'s settings")
        if after:
            after()
        clear(host, unit)               # only now: a failed check in after() is tried again by the next run

    if not start:
        verb = "enable it at boot"
    elif not active:
        verb = "enable it at boot and start it"
    elif rec == "restart" or any(unit in c.restarts for c in planned):
        verb = "restart it"
    elif rec == "reload" or changed:
        verb = "reload its settings"
    else:
        verb = "enable it at boot" if not enabled else "reload systemd's copy of its unit"
    return [Change(f"{what} ({unit}): {verb}", do)]
