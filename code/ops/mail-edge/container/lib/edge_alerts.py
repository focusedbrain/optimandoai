"""File-based alert state shared by the container services and host tools.

Each active alert is one JSON file in ALERT_DIR named after its key. The
health check copies active alerts into status.json; the main server reads
them through the gate's `status` command and raises them. On the sender,
alerts are also mailed (see mail-edge alert-mail).

Alert texts never contain message content, subjects or secrets.
"""

from __future__ import annotations

import json
import os
import re
import time

ALERT_DIR = "/var/lib/mail-edge/state/alerts"
_KEY = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")


def _path(key: str, base: str) -> str:
    if not _KEY.match(key):
        raise ValueError(f"invalid alert key: {key!r}")
    return os.path.join(base, key + ".json")


def raise_alert(key: str, text: str, severity: str = "warning", base: str = ALERT_DIR) -> None:
    path = _path(key, base)
    now = int(time.time())
    record = {"key": key, "severity": severity, "text": text[:500], "first_seen": now, "last_seen": now, "count": 1}
    try:
        with open(path, encoding="utf-8") as fh:
            old = json.load(fh)
        record["first_seen"] = int(old.get("first_seen", now))
        record["count"] = int(old.get("count", 0)) + 1
    except (OSError, ValueError):
        pass
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(record, fh, sort_keys=True)
    os.replace(tmp, path)


def clear_alert(key: str, base: str = ALERT_DIR) -> None:
    try:
        os.unlink(_path(key, base))
    except FileNotFoundError:
        pass


def active_alerts(base: str = ALERT_DIR) -> list[dict]:
    out = []
    try:
        names = sorted(os.listdir(base))
    except FileNotFoundError:
        return out
    for name in names:
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(base, name), encoding="utf-8") as fh:
                out.append(json.load(fh))
        except (OSError, ValueError):
            continue
    return out
