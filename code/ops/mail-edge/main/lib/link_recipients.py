"""Recipient table: push the hosted addresses to intake (put-recipients).

The list is every active and suspended address (suspended addresses keep
receiving; only retired ones leave). The version is computed exactly as
intake computes it, so comparing it with intake's `status` shows whether a
push is needed: any change here, and a rebuilt intake, are picked up on the
next check.

Guards against pushing a damaged list:
- an empty list is pushed only if intake's table is empty too, or the
  operator forces it;
- a push that would remove more than RECIPIENTS_MAX_DROP addresses compared
  with the last confirmed push waits for the operator (alert).
"""

from __future__ import annotations

import fcntl
import hashlib

import link_addresses as A
import link_common as C
import link_edges as E
import link_store as S
from edge_alerts import clear_alert, raise_alert
from edge_config import Config


def encode(addresses: list[str]) -> tuple[bytes, str]:
    """Body for put-recipients and the version intake will report."""
    source = ("\n".join(addresses) + "\n").encode() if addresses else b""
    return source, hashlib.sha256(source).hexdigest()


def push(cfg: Config, force: bool = False, allow_empty: bool = False) -> tuple[bool, str]:
    with open(f"{C.STATE}/recipients.lock", "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return _push(cfg, force, allow_empty)


def _push(cfg: Config, force: bool, allow_empty: bool) -> tuple[bool, str]:
    conn = S.connect()
    try:
        addresses = A.recipient_list(conn)
    finally:
        conn.close()
    body, version = encode(addresses)
    status = E.status(cfg, "intake", "recipients")
    if status is None:
        return False, "intake status not available"
    current = (status.get("recipients") or {})
    if current.get("version") == version and current.get("applied") == version:
        clear_alert("recipients-push", base=C.ALERTS)
        return True, f"intake has version {version[:12]} ({len(addresses)} addresses)"

    pushed_before = set(_read_pushed())
    dropped = pushed_before - set(addresses)
    max_drop = cfg.int("RECIPIENTS_MAX_DROP", 20)
    if not force and len(dropped) > max_drop:
        raise_alert("recipients-push", f"push held: it would remove {len(dropped)} addresses at once "
                    f"(RECIPIENTS_MAX_DROP={max_drop}); check, then run 'mail-edge-main push-recipients --force'",
                    "critical", base=C.ALERTS)
        return False, f"held: {len(dropped)} addresses would be removed"
    command = ["put-recipients", hashlib.sha256(body).hexdigest()]
    if not addresses:
        intake_empty = current.get("version") in (None, "", hashlib.sha256(b"").hexdigest())
        if not (allow_empty or intake_empty):
            raise_alert("recipients-push", "push held: the address list is empty but intake has addresses; "
                        "check the database, then run 'mail-edge-main push-recipients --allow-empty'",
                        "critical", base=C.ALERTS)
            return False, "held: empty list"
        command.append("--allow-empty")
    rc, line, _ = E.call(cfg, "intake", "recipients", command, data=body, timeout=180)
    if rc != 0:
        raise_alert("recipients-push", f"put-recipients failed: {line[:150]}", "warning", base=C.ALERTS)
        return False, line
    _write_pushed(addresses)
    conn = S.connect()
    try:
        S.set_meta(conn, "recipients_pushed", f"{version} {C.now()}")
    finally:
        conn.close()
    clear_alert("recipients-push", base=C.ALERTS)
    C.log(f"recipient table pushed: {line}")
    return True, line


def _read_pushed() -> list[str]:
    try:
        with open(f"{C.STATE}/recipients.pushed", encoding="utf-8") as fh:
            return [line.strip() for line in fh if line.strip()]
    except FileNotFoundError:
        return []


def _write_pushed(addresses: list[str]) -> None:
    C.write_atomic(f"{C.STATE}/recipients.pushed", ("\n".join(addresses) + "\n").encode() if addresses else b"")


def pushed_count() -> int:
    return len(_read_pushed())
