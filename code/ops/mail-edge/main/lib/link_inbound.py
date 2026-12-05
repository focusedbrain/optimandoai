"""Inbound: pull sealed items from intake and keep them sealed until the
conversion stage takes them. The link never decrypts (it has no private key).

Queue under /var/lib/mail-edge-main/inbound (contract in INTERFACE.md):
  tmp/                      being written by the pull
  new/<item>.b3mi           pulled, digest verified, durable; for the conversion stage
  cur/<item>.b3mi           claimed by the conversion stage (it renames from new/)
  held/<address>/<item>.b3mi   kept for a suspended address (placed by the conversion stage)
  released/<address>/<item>.b3mi  held items of an address that is active again;
                            the conversion stage delivers them to that address only

Pull loop: list -> get -> check size and SHA-256 of the sealed file -> check
the cleartext header (format version, item id, a key id we hold) -> write to
tmp, fsync, rename into new/, fsync -> record -> ack.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import time

import link_common as C
import link_edges as E
import link_store as S
from edge_alerts import active_alerts, clear_alert, raise_alert
from edge_config import Config

ITEM_ID = re.compile(r"^[0-9A-HJKMNP-TV-Z]{26}$")
ADDRESS_DIR = re.compile(r"^[a-z0-9][a-z0-9.-]{0,63}@[a-z0-9.-]{1,253}$")
SEALED_OVERHEAD = 64 * 1024 + 16


def known_kids() -> set[str]:
    try:
        return {n[:-4] for n in os.listdir(C.PREP_PUBLIC) if n.endswith(".pub")}
    except FileNotFoundError:
        return set()


def check_header(blob: bytes, item_id: str, kids: set[str]) -> str:
    """Validate the cleartext header line; return the key id. Raises ValueError."""
    line, sep, _ = blob.partition(b"\n")
    if not sep or len(line) > 4096:
        raise ValueError("no header line")
    header = json.loads(line.decode("ascii"))
    if header.get("v") != 1 or header.get("alg") != "X25519-HKDF-SHA256-AES-256-GCM":
        raise ValueError("unknown format version or algorithm")
    if header.get("id") != item_id:
        raise ValueError("header item id differs from the listed id")
    kid = header.get("kid")
    if kid not in kids:
        raise LookupError(str(kid)[:64])
    return kid


def pull_once(cfg: Config, limit: int = 200) -> dict:
    """One pull round. Serialised by a lock: 'pull-now' waits for a running
    scheduled pull instead of writing the same items next to it."""
    with C.file_lock("pull"):
        return _pull_once(cfg, limit)


def _pull_once(cfg: Config, limit: int) -> dict:
    stats = {"listed": 0, "stored": 0, "acked": 0, "skipped": 0}
    free = shutil.disk_usage(C.VAR).free
    if free < cfg.int("INBOUND_MIN_FREE_BYTES", 2 * 1024**3):
        raise_alert("inbound-disk", f"only {free // 1024**2} MB free under {C.VAR}; pulling is paused", "critical", base=C.ALERTS)
        return stats
    clear_alert("inbound-disk", base=C.ALERTS)
    rc, line, rest = E.call(cfg, "intake", "pull", ["list", "--limit", str(limit)], timeout=60)
    if rc != 0 or not line.startswith("ok "):
        raise_alert("pull", f"list failed: {line[:150]}", "warning", base=C.ALERTS)
        return stats
    clear_alert("pull", base=C.ALERTS)
    kids = known_kids()
    max_size = cfg.int("MESSAGE_SIZE_LIMIT", 41943040) * 2 + SEALED_OVERHEAD
    conn = S.connect()
    try:
        for entry in rest.decode("ascii", "replace").splitlines():
            parts = entry.split()
            if len(parts) != 3 or not ITEM_ID.match(parts[0]) or not parts[1].isdigit() or not re.fullmatch(r"[0-9a-f]{64}", parts[2]):
                continue
            stats["listed"] += 1
            item_id, size, digest = parts[0], int(parts[1]), parts[2]
            known = conn.execute("SELECT sha256 FROM inbound_items WHERE item_id = ?", (item_id,)).fetchone()
            if known is None:
                if size > max_size:
                    raise_alert(f"pull-item-{item_id.lower()}", f"item {item_id} is {size} bytes, over the limit; not pulled", "critical", base=C.ALERTS)
                    stats["skipped"] += 1
                    continue
                if not _fetch(cfg, conn, item_id, size, digest, kids):
                    stats["skipped"] += 1
                    continue
                stats["stored"] += 1
            elif known["sha256"] != digest:
                raise_alert(f"pull-item-{item_id.lower()}", f"item {item_id} listed with a different digest than the stored copy; not acknowledged", "critical", base=C.ALERTS)
                stats["skipped"] += 1
                continue
            rc, line, _ = E.call(cfg, "intake", "pull", ["ack", item_id, digest], timeout=60)
            if rc == 0:
                conn.execute("UPDATE inbound_items SET acked_at = ? WHERE item_id = ?", (C.now(), item_id))
                stats["acked"] += 1
            else:
                C.log(f"ack {item_id} failed: {line[:120]}")
    finally:
        conn.close()
    listed = {e.split()[0].lower() for e in rest.decode("ascii", "replace").splitlines() if e.split()}
    for alert in active_alerts(base=C.ALERTS):
        key = alert.get("key", "")
        if key.startswith("pull-item-") and key[len("pull-item-"):] not in listed:
            clear_alert(key, base=C.ALERTS)
    if stats["stored"] or stats["skipped"]:
        C.log(f"pull: listed {stats['listed']}, stored {stats['stored']}, acked {stats['acked']}, skipped {stats['skipped']}")
    return stats


def _fetch(cfg: Config, conn, item_id: str, size: int, digest: str, kids: set[str]) -> bool:
    rc, line, blob = E.call(cfg, "intake", "pull", ["get", item_id], timeout=600)
    if rc == 3:
        return False
    if rc != 0 or line != f"ok {size}" or len(blob) != size or hashlib.sha256(blob).hexdigest() != digest:
        C.log(f"get {item_id}: transfer incomplete or digest mismatch; will retry")
        return False
    try:
        kid = check_header(blob, item_id, kids)
    except LookupError as exc:
        raise_alert("pull-unknown-key", f"intake seals with key id {exc} which this server does not hold; items stay on "
                    "intake. Check PREP_KEY_ID / PREP_PUBLIC_KEY in intake's config", "critical", base=C.ALERTS)
        return False
    except ValueError as exc:
        raise_alert(f"pull-item-{item_id.lower()}", f"item {item_id} has an invalid header ({exc}); not acknowledged", "critical", base=C.ALERTS)
        return False
    clear_alert("pull-unknown-key", base=C.ALERTS)
    name = f"{item_id}.b3mi"
    tmp = os.path.join(C.INBOUND, "tmp", name)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        view = memoryview(blob)
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, os.path.join(C.INBOUND, "new", name))
    C.fsync_dir(os.path.join(C.INBOUND, "new"))
    C.fsync_dir(os.path.join(C.INBOUND, "tmp"))
    conn.execute("INSERT OR REPLACE INTO inbound_items (item_id, sha256, size, kid, pulled_at) VALUES (?, ?, ?, ?, ?)",
                 (item_id, digest, size, kid, C.now()))
    return True


# ================================================================ queue care


def _files(path: str) -> list[tuple[str, float]]:
    out = []
    try:
        for name in os.listdir(path):
            if name.endswith(".b3mi"):
                try:
                    out.append((name, os.stat(os.path.join(path, name)).st_mtime))
                except FileNotFoundError:
                    pass
    except FileNotFoundError:
        pass
    return out


def care(cfg: Config) -> dict:
    """Stall alerts, release of held items, retention of held items."""
    now = time.time()
    report = {}
    for sub, key, minutes in (("new", "inbound-stalled", cfg.int("INBOUND_STALL_MINUTES", 60)),
                              ("cur", "inbound-stuck", cfg.int("INBOUND_STUCK_MINUTES", 120))):
        files = _files(os.path.join(C.INBOUND, sub))
        oldest = min((m for _, m in files), default=now)
        report[sub] = {"items": len(files), "oldest_age_seconds": int(now - oldest)}
        if now - oldest > minutes * 60:
            raise_alert(key, f"{len(files)} items in inbound/{sub}, oldest {int((now - oldest) // 60)} min: "
                        "the conversion stage is not taking them", "warning", base=C.ALERTS)
        else:
            clear_alert(key, base=C.ALERTS)

    conn = S.connect()
    try:
        status = {r["address"]: r["status"] for r in conn.execute("SELECT address, status FROM addresses")}
    finally:
        conn.close()
    retention = cfg.int("SUSPENDED_RETENTION_DAYS", 60) * 86400
    warn = cfg.int("SUSPENDED_ALERT_DAYS", 14) * 86400
    held_total, expiring, expired = 0, 0, 0
    first_expiry = None
    held_root = os.path.join(C.INBOUND, "held")
    for address in sorted(os.listdir(held_root)) if os.path.isdir(held_root) else []:
        folder = os.path.join(held_root, address)
        if not ADDRESS_DIR.match(address) or not os.path.isdir(folder):
            continue
        files = _files(folder)
        if status.get(address) == "active" and files:
            target = os.path.join(C.INBOUND, "released", address)
            os.makedirs(target, mode=0o700, exist_ok=True)
            for name, _ in files:
                os.replace(os.path.join(folder, name), os.path.join(target, name))
            C.fsync_dir(target)
            C.log(f"released {len(files)} held items of {address} (account active again)")
            continue
        for name, mtime in files:
            age = now - mtime
            if age >= retention:
                os.unlink(os.path.join(folder, name))
                expired += 1
            else:
                held_total += 1
                if age >= retention - warn:
                    expiring += 1
                    expiry = mtime + retention
                    first_expiry = expiry if first_expiry is None else min(first_expiry, expiry)
    if expiring:
        raise_alert("held-expiring", f"{expiring} held items of suspended addresses expire from "
                    f"{C.iso(first_expiry)} (SUSPENDED_RETENTION_DAYS); re-enable the accounts or accept the loss",
                    "critical", base=C.ALERTS)
    else:
        clear_alert("held-expiring", base=C.ALERTS)
    if expired:
        C.log(f"deleted {expired} held items after SUSPENDED_RETENTION_DAYS")
        raise_alert("held-expired", f"{expired} held items of suspended addresses were deleted after the retention period",
                    "critical", base=C.ALERTS)
    else:
        clear_alert("held-expired", base=C.ALERTS)
    report["held"] = {"items": held_total, "expiring": expiring}
    return report
