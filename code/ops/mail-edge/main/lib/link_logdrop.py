"""Daily log copy to out1 (put-log): the link's own log and the address
audit log of each finished UTC day. Both hold metadata only (no message
content, no subjects, no secrets). Missed days are caught up (30 at most).
Local link logs are kept LOG_KEEP_DAYS (30); the audit log is never pruned.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os

import link_common as C
import link_edges as E
from edge_config import Config


def _day(offset: int) -> dt.date:
    return (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=offset)).date()


def _audit_lines(day: dt.date) -> bytes:
    start = int(dt.datetime(day.year, day.month, day.day, tzinfo=dt.timezone.utc).timestamp())
    out = []
    try:
        with open(C.AUDIT, "rb") as fh:
            for raw in fh:
                try:
                    ts = json.loads(raw)["ts"]
                except (ValueError, KeyError):
                    continue
                if start <= ts < start + 86400:
                    out.append(raw)
    except FileNotFoundError:
        pass
    return b"".join(out)


def _put(cfg: Config, name: str, data: bytes) -> bool:
    rc, line, _ = E.call(cfg, "sender", "logdrop", ["put-log", name, hashlib.sha256(data).hexdigest()], data=data, timeout=300)
    if rc != 0:
        C.log(f"log copy {name} failed: {line[:120]}")
    return rc == 0


def run(cfg: Config) -> None:
    state = C.read_json(f"{C.STATE}/logdrop.json", {})
    last = state.get("last_day")
    for offset in range(30, 0, -1):
        day = _day(offset)
        if last and day.isoformat() <= last:
            continue
        log_path = f"{C.LOGDIR}/link-{day.isoformat()}.log"
        try:
            with open(log_path, "rb") as fh:
                log_data = fh.read()
        except FileNotFoundError:
            log_data = b""
        audit = _audit_lines(day)
        ok = (not log_data or _put(cfg, f"link-{day.isoformat()}", log_data)) and \
             (not audit or _put(cfg, f"address-audit-{day.isoformat()}", audit))
        if not ok:
            break
        state["last_day"] = day.isoformat()
        C.write_json(f"{C.STATE}/logdrop.json", state)
    keep = cfg.int("LOG_KEEP_DAYS", 30)
    cutoff = _day(keep).isoformat()
    for name in os.listdir(C.LOGDIR):
        if name.startswith("link-") and name.endswith(".log") and name[5:15] < cutoff:
            os.unlink(os.path.join(C.LOGDIR, name))
