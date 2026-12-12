"""Held packages must not go stale unnoticed.

The database packages are held (they never update unattended), and etcd is installed from its
upstream release. Once a week the health check looks whether a held package has a newer build in
the configured repositories, or whether a newer etcd release exists, and sends one information
alert naming it (once per version). A failed lookup is tried again the next day.
"""

from __future__ import annotations

import json

from . import paths, pins
from .system import Host

WEEK_S = 7 * 86400
DAY_S = 86400
ETCD_LATEST = "https://api.github.com/repos/etcd-io/etcd/releases/latest"
RELAY_STATE = f"{paths.STATE_DIR}/relay-state.json"


def _newer(host: Host, a: str, b: str) -> bool:
    return host.run(["dpkg", "--compare-versions", a, "gt", b]).ok


def held_updates(host: Host) -> list[tuple[str, str, str]]:
    """(package, installed, newest available) for every held package with a newer build."""
    out = []
    for name in sorted(set(host.run(["apt-mark", "showhold"]).out.split())):
        installed = host.run(["dpkg-query", "-W", "-f", "${Version}", name]).out.strip()
        if not installed:
            continue
        newest = installed
        for line in host.run(["apt-cache", "madison", name]).out.splitlines():
            cols = [c.strip() for c in line.split("|")]
            if len(cols) >= 2 and cols[1] and _newer(host, cols[1], newest):
                newest = cols[1]
        if newest != installed:
            out.append((name, installed, newest))
    return out


def _version_tuple(v: str) -> tuple:
    return tuple(int(p) if p.isdigit() else 0 for p in v.lstrip("v").split("."))


def etcd_update(host: Host) -> tuple[str, str] | None:
    """(installed, latest) when hostctl installed etcd and a newer release exists. Raises on lookup failure."""
    try:
        installed = json.loads(host.read_text(RELAY_STATE)).get("etcd", {}).get("version") if host.exists(RELAY_STATE) else None
    except (OSError, ValueError):
        installed = None
    if not installed:
        return None
    status, body = host.http_get_json(ETCD_LATEST, timeout=20)
    tag = body.get("tag_name", "") if isinstance(body, dict) else ""
    if status != 200 or not tag:
        raise ValueError(f"unexpected answer (HTTP {status})")
    latest = tag.lstrip("v")
    return (installed, latest) if _version_tuple(latest) > _version_tuple(installed) else None


def weekly(host: Host, st: dict) -> dict[str, tuple[str, str]]:
    """Info alerts (key -> (severity, text)); runs the lookup when it is due, else repeats the last result."""
    h = st.setdefault("held", {})
    now = host.now()
    if now >= h.get("next", 0):
        found: dict[str, str] = {}
        ok = True
        for name, inst, new in held_updates(host):
            found[f"held-{name}-{new}"] = (f"held package {name}: {new} is available, {inst} is installed; held "
                                           "packages never update unattended, update them in an attended run")
        try:
            e = etcd_update(host)
            if e:
                found[f"etcd-{e[1]}"] = (f"etcd {e[1]} is released, {e[0]} is installed (pinned {pins.ETCD_VERSION}); "
                                         "update the pin in an attended run")
        except (OSError, ValueError) as exc:
            ok = False
            host.say(f"etcd release lookup failed ({type(exc).__name__}); tried again tomorrow")
        h["found"] = found
        h["next"] = now + (WEEK_S if ok else DAY_S)
    return {k: ("info", t) for k, t in h.get("found", {}).items()}
