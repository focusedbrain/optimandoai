"""Hosted addresses: the only code that writes the addresses table.

Entry points:
  assign(token, local_part, client_ip)
                                a user adds an address (step-up token); a
                                keyed hash of the client's network prefix is
                                kept for the cohort rule
  retire(token, address)        a user retires one of their addresses (step-up token)
  sync_accounts()               Keycloak sync: an account that is disabled or
                                deleted suspends its addresses, enabled again
                                resumes them. Nothing is retired or closed
                                automatically; a deleted account alerts the
                                operator.
  close_account()               operator only: retires every address of one
                                account (mail-edge-main account close) and
                                deletes its contact hashes
  expire_prefixes()             deletes prefix hashes after
                                CONTACT_PREFIX_RETENTION_DAYS
  unpause_assignments()         operator lifts the global daily-cap pause

Every action and every refusal is appended to the audit log
(/var/lib/mail-edge-main/audit/address-audit.jsonl): time, account, action,
address, result. Each line carries the SHA-256 of the previous line, so a
removed or edited line breaks the chain (`mail-edge-main audit-verify`).

States: active (receives and sends), suspended (account disabled or
deleted in Keycloak: still in the recipient table, mail is kept sealed,
delivery to the user and sending stop), retired (the user retired it or the
operator closed the account: leaves the recipient table, never assigned
again).
"""

from __future__ import annotations

import fcntl
import hashlib
import ipaddress
import json
import os
import re
import sqlite3

import link_common as C
import link_store as S
from edge_alerts import clear_alert, raise_alert
from edge_config import Config
from link_keycloak import Keycloak, KeycloakError, TokenRejected, token_fingerprint

LOCAL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$")
DAY = 86400


class Refused(Exception):
    """The action is refused; `code` is a stable word for the API, `text` explains."""

    def __init__(self, code: str, text: str):
        super().__init__(text)
        self.code = code
        self.text = text


class Temporary(Exception):
    """Keycloak or the database is unavailable; try again later."""


# ================================================================ audit log


def audit(action: str, result: str, iss: str = "", sub: str = "", address: str = "", reason: str = "",
          actor: str = "user", path: str | None = None) -> None:
    path = path or C.AUDIT
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        prev = _last_line_hash(path)
        # Bounded fields: no caller can write an oversized line.
        record = {"time": C.iso(), "ts": C.now(), "actor": actor[:20], "action": action[:40], "result": result[:40],
                  "iss": iss[:300], "sub": sub[:100], "address": address[:320], "reason": reason[:300], "prev": prev}
        line = (json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=True) + "\n").encode()
        os.write(fd, line)
        os.fsync(fd)
    finally:
        os.close(fd)


def _last_line_hash(path: str) -> str:
    """Hash of the last complete line, read backwards in blocks until its start."""
    try:
        fh = open(path, "rb")
    except FileNotFoundError:
        return ""
    with fh:
        pos = fh.seek(0, os.SEEK_END)
        tail = b""
        while pos > 0:
            step = min(8192, pos)
            pos -= step
            fh.seek(pos)
            tail = fh.read(step) + tail
            if b"\n" in tail.rstrip(b"\n"):
                break
    last = tail.rstrip(b"\n").rsplit(b"\n", 1)[-1]
    return hashlib.sha256(last).hexdigest() if last else ""


def verify_audit(path: str | None = None) -> tuple[bool, int, str]:
    """Check the hash chain. Returns (ok, lines, detail)."""
    path = path or C.AUDIT
    prev = ""
    count = 0
    try:
        with open(path, "rb") as fh:
            for count, raw in enumerate(fh, 1):
                line = raw.rstrip(b"\n")
                try:
                    record = json.loads(line)
                except ValueError:
                    return False, count, f"line {count} is not JSON"
                if record.get("prev", "") != prev:
                    return False, count, f"chain broken at line {count}"
                prev = hashlib.sha256(line).hexdigest()
    except FileNotFoundError:
        return True, 0, "no audit log yet"
    return True, count, "chain intact"


# ================================================================ rules


def reserved_names(cfg: Config, path: str | None = None) -> set[str]:
    path = path or C.RESERVED_FILE
    names = set()
    try:
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.split("#", 1)[0].strip().lower()
                if line:
                    names.add(_fold(line))
    except FileNotFoundError:
        raise Temporary("reserved-name list missing") from None
    for key, default in (("BOUNCE_LOCALPART", "bounces"), ("ALERT_FROM_LOCALPART", "edge-alerts"),
                         ("SELFTEST_LOCALPART", "edge-selftest")):
        names.add(_fold(cfg.str(key, default).lower()))
    return names


def _fold(local: str) -> str:
    """Compare reserved names without dots and hyphens (no-reply = noreply)."""
    return local.replace(".", "").replace("-", "")


def check_local_part(cfg: Config, local: str, reserved: set[str]) -> None:
    low, high = cfg.int("ADDRESS_MIN_LENGTH", 3), cfg.int("ADDRESS_MAX_LENGTH", 32)
    if not low <= len(local) <= high:
        raise Refused("name-length", f"the name must have {low} to {high} characters")
    if local != local.lower() or not LOCAL_RE.match(local):
        raise Refused("name-characters", "use lower-case letters, digits, dots and hyphens; start and end with a letter or digit")
    if ".." in local:
        raise Refused("name-characters", "two dots in a row are not allowed")
    if _fold(local) in reserved:
        raise Refused("name-reserved", "this name is reserved")


# ================================================================ helpers


def account_key(iss: str, sub: str) -> str:
    """Short stable key of an account for alert names (no personal data)."""
    return hashlib.sha256(f"{iss}\n{sub}".encode()).hexdigest()[:12]


def cohort_id(cfg: Config, prefix_hash: str, created_at: int) -> str:
    """'<prefix hash>@<start of the COHORT_WINDOW_HOURS window>'."""
    width = cfg.int("COHORT_WINDOW_HOURS", 24) * 3600
    return f"{prefix_hash}@{created_at - created_at % width}"


def network_prefix(cfg: Config, client_ip: str | None) -> str | None:
    """Keyed hash of the cohort prefix of a client address (COHORT_PREFIX_V4
    / _V6 bits). The address and the prefix themselves are not kept."""
    if not client_ip:
        return None
    try:
        ip = ipaddress.ip_address(client_ip.strip())
    except ValueError:
        raise Refused("client-ip", "the client address is not an IP address") from None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    bits = cfg.int("COHORT_PREFIX_V4", 24) if ip.version == 4 else cfg.int("COHORT_PREFIX_V6", 48)
    return C.prefix_hash(str(ipaddress.ip_network(f"{ip}/{bits}", strict=False)))


def _stepup(conn: sqlite3.Connection, kc: Keycloak, token: str, action: str) -> tuple[str, str, str]:
    """Verify the token and refuse a reused one. The token is consumed by
    _consume() in the same transaction as a successful change, so a refused
    name does not cost the user a new authentication."""
    try:
        claims = kc.verify_stepup(token)
    except TokenRejected as exc:
        audit(action, "refused", reason=f"token: {exc}")
        raise Refused("step-up", str(exc)) from None
    except KeycloakError as exc:
        raise Temporary(str(exc)) from None
    iss, sub = str(claims["iss"]).rstrip("/"), claims["sub"]
    fingerprint = token_fingerprint(token)
    conn.execute("DELETE FROM stepup_used WHERE used_at < ?", (C.now() - kc.cfg.int("STEPUP_MAX_AGE_SECONDS", 300) - 3600,))
    if conn.execute("SELECT 1 FROM stepup_used WHERE token_sha256 = ?", (fingerprint,)).fetchone():
        audit(action, "refused", iss, sub, reason="step-up token already used")
        raise Refused("step-up", "this authentication was already used; authenticate again")
    return iss, sub, fingerprint


def _consume(conn: sqlite3.Connection, fingerprint: str) -> None:
    """Inside the change transaction: mark the token used (single use)."""
    try:
        conn.execute("INSERT INTO stepup_used (token_sha256, used_at) VALUES (?, ?)", (fingerprint, C.now()))
    except sqlite3.IntegrityError:
        raise Refused("step-up", "this authentication was already used; authenticate again") from None


def _limits(conn: sqlite3.Connection, cfg: Config, iss: str, sub: str, local: str, now: int) -> None:
    if S.get_meta(conn, "assignments_paused"):
        raise Refused("paused", "new addresses are paused; try again later")
    taken = conn.execute("SELECT status FROM addresses WHERE local_part = ?", (local,)).fetchone()
    if taken:
        raise Refused("name-taken", "this name is not available")
    rows = conn.execute("SELECT status, created_at FROM addresses WHERE iss = ? AND sub = ?", (iss, sub)).fetchall()
    if sum(1 for r in rows if r["status"] != "retired") >= cfg.int("ADDRESS_MAX_ACTIVE_PER_ACCOUNT", 5):
        raise Refused("limit-active", "the account has the maximum number of addresses; retire one first")
    if len(rows) >= cfg.int("ADDRESS_MAX_TOTAL_PER_ACCOUNT", 10):
        raise Refused("limit-total", "the account has created the maximum number of addresses")
    if sum(1 for r in rows if r["created_at"] > now - DAY) >= cfg.int("ADDRESS_MAX_NEW_PER_ACCOUNT_PER_DAY", 1):
        raise Refused("limit-daily", "one new address per day; try again tomorrow")


class _CapReached(Exception):
    def __init__(self, count: int, cap: int):
        super().__init__(f"{count}/{cap}")
        self.count, self.cap = count, cap


def _global_cap(conn: sqlite3.Connection, cfg: Config, now: int) -> None:
    cap = cfg.int("ADDRESS_MAX_NEW_PER_DAY", 100)
    count = conn.execute("SELECT COUNT(*) FROM addresses WHERE created_at > ?", (now - DAY,)).fetchone()[0]
    if count >= cap:
        raise _CapReached(count, cap)


def _pause(conn: sqlite3.Connection, reached: _CapReached) -> None:
    """Outside any transaction, so the pause survives the refused action."""
    S.set_meta(conn, "assignments_paused", str(C.now()))
    raise_alert("address-assignments-paused",
                f"{reached.count} new addresses in 24 h reached ADDRESS_MAX_NEW_PER_DAY={reached.cap}; assignments "
                "are paused until the operator runs 'mail-edge-main address unpause'", "critical", base=C.ALERTS)
    audit("assignments-paused", "ok", reason=f"{reached.count} new addresses in 24 h (cap {reached.cap})", actor="system")
    C.log(f"address assignments paused: daily cap {reached.cap} reached")


# ================================================================ entry points


def assign(conn: sqlite3.Connection, kc: Keycloak, cfg: Config, token: str, local: str,
           client_ip: str | None = None) -> dict:
    """Add an address for the account in the step-up token. Returns {"address": ...}.

    client_ip: the address the user's request came from (the API of the
    next task passes it); its network prefix places the account in a
    cohort. Without it (operator command) the address has no cohort.
    """
    primary = cfg.str("PRIMARY_DOMAIN").lower()
    iss, sub, fingerprint = _stepup(conn, kc, token, "assign")
    address = f"{local}@{primary}" if LOCAL_RE.match(local or "") else ""
    try:
        prefix = network_prefix(cfg, client_ip)
        check_local_part(cfg, local, reserved_names(cfg))
        _limits(conn, cfg, iss, sub, local, C.now())
        try:
            user = kc.user(sub)
            factors = kc.second_factors(sub) if user else []
        except KeycloakError as exc:
            raise Temporary(str(exc)) from None
        if user is None:
            raise Refused("account", "the account does not exist")
        if not user.get("enabled"):
            raise Refused("account", "the account is disabled")
        if not user.get("emailVerified"):
            raise Refused("account", "the account's e-mail address is not verified")
        if not factors:
            raise Refused("account", "the account has no second factor on file")
        conn.execute("BEGIN IMMEDIATE")
        try:
            now = C.now()
            _limits(conn, cfg, iss, sub, local, now)
            _global_cap(conn, cfg, now)
            _consume(conn, fingerprint)
            conn.execute("INSERT INTO addresses (address, local_part, iss, sub, status, created_at, status_changed_at, "
                         "created_prefix) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)", (address, local, iss, sub, now, now, prefix))
            conn.execute("INSERT INTO accounts (iss, sub, first_address_at, kc_state, kc_checked_at) "
                         "VALUES (?, ?, ?, 'enabled', ?) ON CONFLICT (iss, sub) DO UPDATE SET "
                         "kc_state = 'enabled', kc_checked_at = excluded.kc_checked_at, kc_missing_since = NULL",
                         (iss, sub, now, now))
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    except _CapReached as reached:
        _pause(conn, reached)
        audit("assign", "refused", iss, sub, address, "paused: daily cap of new addresses reached")
        raise Refused("paused", "new addresses are paused; try again later") from None
    except Refused as exc:
        audit("assign", "refused", iss, sub, address, f"{exc.code}: {exc.text}")
        raise
    except Temporary as exc:
        audit("assign", "temporary-failure", iss, sub, address, str(exc))
        raise
    audit("assign", "ok", iss, sub, address, f"second factor: {', '.join(factors)}; cohort prefix: {'kept' if prefix else 'none'}")
    C.log(f"address assigned ({address})")
    return {"address": address, "status": "active"}


def retire(conn: sqlite3.Connection, kc: Keycloak, cfg: Config, token: str, address: str) -> dict:
    """Retire one of the account's addresses. Irreversible; the name is never reused."""
    iss, sub, fingerprint = _stepup(conn, kc, token, "retire")
    address = address.strip().lower()
    if len(address) > 254 or address.count("@") != 1:
        audit("retire", "refused", iss, sub, address[:80], "not-found: not an address")
        raise Refused("not-found", "not an address of this account")
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute("SELECT status FROM addresses WHERE address = ? AND iss = ? AND sub = ?",
                               (address, iss, sub)).fetchone()
            if row is None:
                raise Refused("not-found", "not an address of this account")
            if row["status"] == "retired":
                raise Refused("retired", "the address is already retired")
            _consume(conn, fingerprint)
            conn.execute("UPDATE addresses SET status = 'retired', retired_reason = 'user', status_changed_at = ? "
                         "WHERE address = ?", (C.now(), address))
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    except Refused as exc:
        audit("retire", "refused", iss, sub, address, f"{exc.code}: {exc.text}")
        raise
    audit("retire", "ok", iss, sub, address)
    C.log(f"address retired by its account ({address})")
    return {"address": address, "status": "retired"}


def sync_accounts(conn: sqlite3.Connection, kc: Keycloak, cfg: Config) -> dict:
    """Mirror each account's enabled/deleted state onto its addresses.

    Reads only whether the account exists and is enabled. Disabled and
    deleted both suspend: the addresses stay in the recipient table and mail
    waits sealed. A missing account counts as deleted only after it stayed
    missing for KEYCLOAK_DELETE_CONFIRM_SECONDS (default 1 h); then the
    operator is alerted to close it. Nothing is retired here. Any Keycloak
    error aborts the run without changes.
    """
    confirm = cfg.int("KEYCLOAK_DELETE_CONFIRM_SECONDS", 3600)
    accounts = conn.execute(
        "SELECT a.iss, a.sub, a.kc_state, a.kc_missing_since FROM accounts a WHERE EXISTS "
        "(SELECT 1 FROM addresses d WHERE d.iss = a.iss AND d.sub = a.sub AND d.status != 'retired')").fetchall()
    looked_up = []
    for row in accounts:
        if row["iss"] != kc.issuer:
            continue  # accounts of another issuer are not ours to judge
        user = kc.user(row["sub"])  # KeycloakError propagates: no changes at all
        looked_up.append((row, user))
    changes = {"suspended": 0, "resumed": 0, "deleted": 0}
    now = C.now()
    for row, user in looked_up:
        iss, sub = row["iss"], row["sub"]
        if user is None:
            missing_since = row["kc_missing_since"] or now
            if now - missing_since < confirm:
                conn.execute("UPDATE accounts SET kc_missing_since = ?, kc_checked_at = ? WHERE iss = ? AND sub = ?",
                             (missing_since, now, iss, sub))
                continue
            changes["deleted"] += _set_state(conn, iss, sub, "deleted", now)
            if row["kc_state"] != "deleted":
                who = conn.execute("SELECT address FROM addresses WHERE iss = ? AND sub = ? AND status != 'retired' "
                                   "ORDER BY created_at LIMIT 1", (iss, sub)).fetchone()
                who = who["address"] if who else "?"
                raise_alert(f"account-deleted-{account_key(iss, sub)}",
                            f"the Keycloak account of {who} was deleted; its addresses are suspended and its mail "
                            f"waits. Close it with 'mail-edge-main account close {who} --yes REASON'",
                            "warning", base=C.ALERTS)
        else:
            state = "enabled" if user.get("enabled") else "disabled"
            n = _set_state(conn, iss, sub, state, now)
            changes["resumed" if state == "enabled" else "suspended"] += n
    return changes


def _set_state(conn: sqlite3.Connection, iss: str, sub: str, state: str, now: int) -> int:
    """Status change by the sync: active <-> suspended only."""
    if state == "enabled":
        old, new, action = "suspended", "active", "resume"
    else:
        old, new, action = "active", "suspended", "suspend"
    conn.execute("BEGIN IMMEDIATE")
    try:
        rows = conn.execute("SELECT address FROM addresses WHERE iss = ? AND sub = ? AND status = ?",
                            (iss, sub, old)).fetchall()
        if rows:
            conn.execute("UPDATE addresses SET status = ?, status_changed_at = ? WHERE iss = ? AND sub = ? AND status = ?",
                         (new, now, iss, sub, old))
        conn.execute("UPDATE accounts SET kc_state = ?, kc_checked_at = ?, kc_missing_since = NULL WHERE iss = ? AND sub = ?",
                     (state, now, iss, sub))
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    for r in rows:
        audit(action, "ok", iss, sub, r["address"], f"Keycloak account {state}", actor="keycloak-sync")
        C.log(f"address {new} ({r['address']}): Keycloak account {state}")
    return len(rows)


def close_account(conn: sqlite3.Connection, iss: str, sub: str, reason: str) -> list[str]:
    """Operator only: close one account. Every address of it is retired
    (leaves the recipient table, never assigned again) and its sending is
    blocked. The account's contact hashes (recipients it wrote to, senders
    that wrote to it, recipient hashes of its messages and their reports)
    are deleted. Returns the retired addresses."""
    now = C.now()
    conn.execute("BEGIN IMMEDIATE")
    try:
        rows = conn.execute("SELECT address FROM addresses WHERE iss = ? AND sub = ? AND status != 'retired'",
                            (iss, sub)).fetchall()
        conn.execute("UPDATE addresses SET status = 'retired', retired_reason = 'account-closed', status_changed_at = ? "
                     "WHERE iss = ? AND sub = ? AND status != 'retired'", (now, iss, sub))
        conn.execute("UPDATE accounts SET closed_at = ?, send_state = 'blocked', send_reason = ?, send_changed_at = ? "
                     "WHERE iss = ? AND sub = ?", (now, f"account closed: {reason}"[:300], now, iss, sub))
        forget_contacts(conn, iss, sub)
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    for r in rows:
        audit("close-account", "ok", iss, sub, r["address"], reason, actor="operator")
        C.log(f"address retired ({r['address']}): account closed by the operator")
    clear_alert(f"account-deleted-{account_key(iss, sub)}", base=C.ALERTS)
    return [r["address"] for r in rows]


def forget_contacts(conn: sqlite3.Connection, iss: str, sub: str) -> None:
    """Every contact hash of one account (inside the caller's transaction)."""
    mine = "SELECT id FROM outbound_messages WHERE iss = ? AND sub = ?"
    conn.execute("DELETE FROM known_recipients WHERE iss = ? AND sub = ?", (iss, sub))
    conn.execute("DELETE FROM inbound_contacts WHERE iss = ? AND sub = ?", (iss, sub))
    conn.execute(f"DELETE FROM outbound_recipients WHERE message_id IN ({mine})", (iss, sub))
    conn.execute(f"DELETE FROM delivery_events WHERE message_id IN ({mine})", (iss, sub))
    conn.execute("UPDATE reports SET rcpt_hash = NULL WHERE iss = ? AND sub = ?", (iss, sub))


def expire_prefixes(conn: sqlite3.Connection, cfg: Config, now: int | None = None) -> int:
    """Delete prefix hashes CONTACT_PREFIX_RETENTION_DAYS after the address
    was created, and released cohort holds as old. A prefix whose cohort is
    on hold stays until the operator releases the hold (a hold has no timer
    and must not end by expiry). Returns the number of addresses changed."""
    now = C.now() if now is None else now
    cutoff = now - cfg.int("CONTACT_PREFIX_RETENTION_DAYS", 30) * 86400
    conn.execute("BEGIN IMMEDIATE")
    try:
        held = {r["cohort"] for r in conn.execute("SELECT cohort FROM cohort_holds WHERE released_at IS NULL")}
        rows = conn.execute("SELECT address, created_prefix, created_at FROM addresses "
                            "WHERE created_prefix IS NOT NULL AND created_at < ?", (cutoff,)).fetchall()
        expired = [r["address"] for r in rows if cohort_id(cfg, r["created_prefix"], r["created_at"]) not in held]
        conn.executemany("UPDATE addresses SET created_prefix = NULL WHERE address = ?", [(a,) for a in expired])
        width = cfg.int("COHORT_WINDOW_HOURS", 24) * 3600
        for r in conn.execute("SELECT id, cohort FROM cohort_holds WHERE released_at IS NOT NULL").fetchall():
            start = r["cohort"].rpartition("@")[2]
            if start.isdigit() and int(start) + width <= cutoff:
                conn.execute("DELETE FROM cohort_holds WHERE id = ?", (r["id"],))
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    if expired:
        C.log(f"retention: prefix hash deleted for {len(expired)} address(es)")
    return len(expired)


def unpause_assignments(conn: sqlite3.Connection) -> bool:
    if not S.get_meta(conn, "assignments_paused"):
        return False
    S.del_meta(conn, "assignments_paused")
    clear_alert("address-assignments-paused", base=C.ALERTS)
    audit("assignments-unpaused", "ok", actor="operator")
    return True


def recipient_list(conn: sqlite3.Connection) -> list[str]:
    """Addresses intake must accept: active and suspended (never retired)."""
    return sorted(r["address"] for r in conn.execute("SELECT address FROM addresses WHERE status != 'retired'"))
