"""Outbound: the outbox, the per-account policy, submission to out1, delivery
events, and the reports of the conversion stage (bounces, complaints,
inbound contacts).

Outbox contract (INTERFACE.md, "Main server: outbox"):
  outbound/new/<id>.eml   the complete message (written first)
  outbound/new/<id>.json  {"schema": "b3-mail-outbound/1", "id", "iss", "sub",
                           "from", "rcpt": [...], "plan"} (written last: commit)
  <id>: 1-56 of a-z 0-9 _ -, unique. It is also the bounce token: the envelope
  sender is bounces+<id>@<primary domain>.

Policy. Every number is a config value; every cap is counted per account,
never per address; mail to hosted addresses (our domains) is counted
separately (INTERNAL_PER_DAY) and uses none of the external budgets.

- Trust levels 0 and 1. Level 1 is a lookup table of explicit conditions
  (TRUST_LEVEL1_RULES): a paid plan, a hardware-attested device, a number
  of delivered messages without bounce or complaint, a number of replies
  received. Account age never raises a level. The operator can pin 0 or 1.
- Level 0: TRUST_L0_PER_DAY external recipients and TRUST_L0_NEW_PER_DAY
  first contacts per day. Level 1: TRUST_L1_PER_HOUR, TRUST_L1_PER_DAY,
  TRUST_L1_NEW_PER_DAY. At most MAX_RCPTS_PER_MESSAGE recipients per
  message. Rolling windows; over a cap the message waits, no operator.
- A first contact is an external address the account has neither written
  to nor received mail from: replies are not first contacts.
- Replies: recipients that have written to the account (authenticated
  inbound report) count against the account's reply budget
  (REPLY_RCPTS_PER_DAY), not against the level's external-recipient limits.
- No follow-up without a reply (level 0): FOLLOWUP_WITHOUT_REPLY messages to
  an address that has never written to the account; further messages to it
  wait until it replies.
- Holds, fixed thresholds only (a plain counter per account against a
  config number): bounce rate, complaints, external recipients put into the
  outbox per day, the same message to many recipients; and out1's outbound
  scan. A held account's mail stays in this outbox, no timer, nothing is
  dropped; only the operator releases it.
- Cohorts: accounts whose addresses were created in the same
  COHORT_WINDOW_HOURS window from the same network prefix. When
  COHORT_BURST_ACCOUNTS level-0 accounts of one cohort start sending within
  COHORT_BURST_MINUTES, the cohort's sending is held and the operator
  alerted. Accounts at level 1, paid or attested are never counted and never
  held by a cohort hold.

Privacy: external addresses are stored only as keyed hashes per account
(link_common.contact_hash), network prefixes only as keyed hashes
(prefix_hash). The plaintext recipients of a message exist only in its
queue files until it leaves or is refused; logs, reasons and the audit log
never name an external address.
"""

from __future__ import annotations

import contextlib
import email.utils
import fcntl
import hashlib
import hmac
import json
import os
import re
import time

import link_common as C
import link_edges as E
import link_store as S
from edge_alerts import clear_alert, raise_alert
from edge_config import Config

ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,55}$")
RCPT_RE = re.compile(r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63})+$")
MAIL_IN_TEXT_RE = re.compile(r"[^\s<>()\[\],;:\"']+@[A-Za-z0-9.-]+")
CONDITION_RE = re.compile(r"^(paid|attested|delivered=[0-9]{1,7}|replies=[0-9]{1,7})$")
DEFAULT_LEVEL1_RULES = "paid attested delivered=20+replies=3"
HOUR, DAY = 3600, 86400
SUBMIT_SIZE_HEADROOM = 65536  # out1 refuses messages within 64 KiB of MESSAGE_SIZE_LIMIT (edge-gate)
EX_BUDGET = 76  # edge-gate: the sending budget of this level's pool on out1 is full
LIFT_HINT = " To raise the limit: a paid plan or a hardware-attested device."


# ================================================================ helpers


def our_domains(cfg: Config) -> set[str]:
    return set(cfg.domains())


def account_key(iss: str, sub: str) -> str:
    return hashlib.sha256(f"{iss}\n{sub}".encode()).hexdigest()[:12]


def header_section(message: bytes) -> list[tuple[str, str]]:
    """Unfolded header fields (name, value) up to the first empty line."""
    head = re.split(rb"\r?\n\r?\n", message, maxsplit=1)[0]
    fields: list[list[str]] = []
    for raw in re.split(rb"\r?\n", head):
        line = raw.decode("utf-8", "replace")
        if line[:1] in (" ", "\t") and fields:
            fields[-1][1] += " " + line.strip()
        elif ":" in line:
            name, _, value = line.partition(":")
            fields.append([name.strip(), value.strip()])
    return [(n, v) for n, v in fields]


def body_fingerprint(message: bytes) -> str:
    parts = re.split(rb"\r?\n\r?\n", message, maxsplit=1)
    body = parts[1] if len(parts) == 2 else b""
    # Keyed: the stored value cannot be checked against a guessed body.
    return hmac.new(C.contact_key(), re.sub(rb"\s+", b" ", body).strip(), hashlib.sha256).hexdigest()


def _normal(address: str) -> str:
    local, _, domain = address.strip().rpartition("@")
    return f"{local}@{domain.lower()}"


def _recipients(cfg: Config, rcpts_in: list) -> list[str]:
    """Checked, normalised, without duplicates (out1 compares recipients
    without case). ValueError(reason) when the list is not acceptable."""
    rcpts, seen = [], set()
    for raw in rcpts_in:
        addr = str(raw).strip()
        if not RCPT_RE.match(addr):
            raise ValueError("invalid recipient address")
        addr = _normal(addr)
        if addr.lower() not in seen:
            seen.add(addr.lower())
            rcpts.append(addr)
    if not rcpts or len(rcpts) > cfg.int("MAX_RCPTS_PER_MESSAGE", 20):
        raise ValueError(f"1 to {cfg.int('MAX_RCPTS_PER_MESSAGE', 20)} recipients per message")
    return rcpts


def _mask(text: str) -> str:
    """Remote answers and out1 lines without e-mail addresses."""
    return MAIL_IN_TEXT_RE.sub("<address>", text)


# ================================================================ trust levels


def level1_rules(cfg: Config) -> list[list[tuple[str, int]]]:
    """TRUST_LEVEL1_RULES: rules separated by spaces, conditions of one rule
    joined by '+'. Any one rule whose conditions all hold gives level 1."""
    rules = []
    for rule in cfg.list("TRUST_LEVEL1_RULES") if "TRUST_LEVEL1_RULES" in cfg.values else DEFAULT_LEVEL1_RULES.split():
        conditions = []
        for cond in rule.split("+"):
            if not CONDITION_RE.match(cond):
                raise ValueError(f"TRUST_LEVEL1_RULES: unknown condition {cond!r}")
            name, _, number = cond.partition("=")
            conditions.append((name, int(number or 0)))
        rules.append(conditions)
    return rules


def account_facts(cfg: Config, conn, acct) -> dict:
    """The facts the trust table looks at, nothing else (no age, no history
    comparison, no score)."""
    iss, sub = acct["iss"], acct["sub"]
    paid = (acct["plan"] or "").lower() in {p.lower() for p in cfg.list("TRUST_PAID_PLANS")}
    attested = conn.execute("SELECT 1 FROM attested_devices WHERE iss = ? AND sub = ?", (iss, sub)).fetchone() is not None
    delivered = conn.execute(
        "SELECT COUNT(*) FROM outbound_messages m WHERE m.iss = ? AND m.sub = ? AND m.state = 'submitted' "
        "AND m.ext_count > 0 "
        "AND NOT EXISTS (SELECT 1 FROM outbound_recipients r WHERE r.message_id = m.id AND r.status != 'sent') "
        "AND NOT EXISTS (SELECT 1 FROM reports p WHERE p.message_id = m.id AND p.type IN ('bounce', 'complaint'))",
        (iss, sub)).fetchone()[0]
    replies = conn.execute("SELECT COUNT(*) FROM inbound_contacts WHERE iss = ? AND sub = ? AND replied_at IS NOT NULL",
                           (iss, sub)).fetchone()[0]
    return {"paid": paid, "attested": attested, "delivered": delivered, "replies": replies}


def level_of(cfg: Config, conn, acct) -> int:
    if acct["level_override"] is not None:
        return 1 if int(acct["level_override"]) >= 1 else 0
    facts = account_facts(cfg, conn, acct)
    for rule in level1_rules(cfg):
        if all(facts[name] >= number if number else facts[name] for name, number in rule):
            return 1
    return 0


def caps_of(cfg: Config, level: int) -> dict:
    if level == 0:
        per_day = cfg.int("TRUST_L0_PER_DAY", 10)
        return {"per_hour": per_day, "per_day": per_day, "new_per_day": cfg.int("TRUST_L0_NEW_PER_DAY", 3)}
    return {"per_hour": cfg.int("TRUST_L1_PER_HOUR", 50), "per_day": cfg.int("TRUST_L1_PER_DAY", 200),
            "new_per_day": cfg.int("TRUST_L1_NEW_PER_DAY", 20)}


def record_attestation(conn, iss: str, sub: str, device: str) -> bool:
    """For the app task: an account proved a hardware-attested device.
    `device` is a stable id of the device key (e.g. its SHA-256). One device
    counts for one account: False when it already counts for another."""
    import link_addresses as A
    device = device.strip()[:128]
    if not device:
        raise ValueError("empty device id")
    conn.execute("BEGIN IMMEDIATE")
    try:
        row = conn.execute("SELECT iss, sub FROM attested_devices WHERE device = ?", (device,)).fetchone()
        if row is None:
            conn.execute("INSERT INTO attested_devices (device, iss, sub, attested_at) VALUES (?, ?, ?, ?)",
                         (device, iss, sub, C.now()))
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    ok = row is None or (row["iss"], row["sub"]) == (iss, sub)
    A.audit("device-attested", "ok" if ok else "refused", iss, sub, "",
            "" if ok else "device already counts for another account", actor="app")
    return ok


def record_contact(conn, iss: str, sub: str, sender: str, when: int) -> None:
    """An external address wrote to the account (authenticated mail). Only
    its keyed hash is stored."""
    sender_hash = C.contact_hash(iss, sub, sender)
    wrote = conn.execute("SELECT first_sent_at FROM known_recipients WHERE iss = ? AND sub = ? AND rcpt_hash = ?",
                         (iss, sub, sender_hash)).fetchone()
    replied = when if wrote is not None and wrote["first_sent_at"] <= when else None
    conn.execute("INSERT INTO inbound_contacts (iss, sub, sender_hash, first_at, last_at, replied_at) "
                 "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (iss, sub, sender_hash) DO UPDATE SET "
                 "last_at = MAX(last_at, excluded.last_at), replied_at = COALESCE(replied_at, excluded.replied_at)",
                 (iss, sub, sender_hash, when, when, replied))


# ================================================================ cohorts


def cohorts_of(cfg: Config, conn, iss: str, sub: str) -> list[str]:
    """'<prefix hash>@<window start>' for each address of the account that
    still has a prefix hash."""
    import link_addresses as A
    rows = conn.execute("SELECT DISTINCT created_prefix, created_at FROM addresses WHERE iss = ? AND sub = ? "
                        "AND created_prefix IS NOT NULL", (iss, sub)).fetchall()
    return sorted({A.cohort_id(cfg, r["created_prefix"], r["created_at"]) for r in rows})


def cohort_exempt(cfg: Config, conn, acct) -> bool:
    """The burst rule is for level-0 accounts: an account at level 1, or with
    the paid or the attested condition, is never counted for a burst and
    never held by a cohort hold."""
    facts = account_facts(cfg, conn, acct)
    return facts["paid"] or facts["attested"] or level_of(cfg, conn, acct) >= 1


def _cohort_window(cfg: Config, cohort: str) -> tuple[str, int, int]:
    prefix, _, start = cohort.rpartition("@")
    return prefix, int(start), int(start) + cfg.int("COHORT_WINDOW_HOURS", 24) * HOUR


def _cohort_members_started(conn, cfg: Config, cohort: str, since: int, iss: str, sub: str) -> int:
    """Other level-0 accounts of the cohort whose first message ever went
    out after `since`."""
    prefix, start, end = _cohort_window(cfg, cohort)
    rows = conn.execute(
        "SELECT * FROM accounts a WHERE a.first_sent_at > ? AND NOT (a.iss = ? AND a.sub = ?) AND EXISTS "
        "(SELECT 1 FROM addresses d WHERE d.iss = a.iss AND d.sub = a.sub AND d.created_prefix = ? "
        "AND d.created_at >= ? AND d.created_at < ?)", (since, iss, sub, prefix, start, end)).fetchall()
    return sum(1 for r in rows if not cohort_exempt(cfg, conn, r))


def _hold_ref(conn, cohort: str) -> str:
    row = conn.execute("SELECT id FROM cohort_holds WHERE cohort = ?", (cohort,)).fetchone()
    return f"cohort hold {row['id']}" if row else "cohort hold"


def _cohort_check(cfg: Config, conn, acct, now: int) -> str:
    """'' or the reason this account's mail waits for its cohort."""
    import link_addresses as A
    cohorts = cohorts_of(cfg, conn, acct["iss"], acct["sub"])
    if not cohorts or cohort_exempt(cfg, conn, acct):
        return ""
    holds = {r["cohort"]: r for r in conn.execute(
        f"SELECT * FROM cohort_holds WHERE cohort IN ({','.join('?' for _ in cohorts)})", cohorts)}
    for cohort in cohorts:
        if cohort in holds and holds[cohort]["released_at"] is None:
            return f"{_hold_ref(conn, cohort)}: accounts created from the same network started sending together"
    if acct["first_sent_at"] is not None:
        return ""
    needed = cfg.int("COHORT_BURST_ACCOUNTS", 5)
    minutes = cfg.int("COHORT_BURST_MINUTES", 60)
    for cohort in cohorts:
        released = holds[cohort]["released_at"] if cohort in holds else 0
        since = max(now - minutes * 60, released or 0)
        started = _cohort_members_started(conn, cfg, cohort, since, acct["iss"], acct["sub"]) + 1
        if started >= needed:
            reason = (f"{started} level-0 accounts of one cohort started sending within {minutes} minutes "
                      f"(COHORT_BURST_ACCOUNTS={needed})")
            conn.execute("INSERT INTO cohort_holds (cohort, held_at, reason, released_at) VALUES (?, ?, ?, NULL) "
                         "ON CONFLICT (cohort) DO UPDATE SET held_at = excluded.held_at, reason = excluded.reason, "
                         "released_at = NULL", (cohort, now, reason))
            ref = _hold_ref(conn, cohort)
            number = ref.rpartition(" ")[2]
            A.audit("cohort-hold", "ok", reason=f"{ref}: {reason}", actor="system")
            C.log(f"{ref}: {reason}")
            raise_alert(f"cohort-{number}", f"sending held for {ref}: {reason}. Check with "
                        f"'mail-edge-main cohort show {number}', release with 'mail-edge-main cohort release {number}'",
                        "critical", base=C.ALERTS)
            return f"{ref}: accounts created from the same network started sending together"
    return ""


def find_cohort(conn, ref: str) -> str | None:
    """A cohort hold's number, or a cohort id as 'account show' lists it."""
    if ref.isdigit():
        row = conn.execute("SELECT cohort FROM cohort_holds WHERE id = ?", (int(ref),)).fetchone()
        return row["cohort"] if row else None
    prefix, _, start = ref.rpartition("@")
    return ref if prefix and start.isdigit() else None


def release_cohort(conn, ref: str) -> str:
    """Operator: end a cohort hold (the burst count starts again from now)."""
    import link_addresses as A
    with outbox_lock():
        cohort = find_cohort(conn, ref)
        row = conn.execute("SELECT id, released_at FROM cohort_holds WHERE cohort = ?", (cohort,)).fetchone() \
            if cohort else None
        if row is None or row["released_at"] is not None:
            return "not on hold"
        conn.execute("UPDATE cohort_holds SET released_at = ? WHERE id = ?", (C.now(), row["id"]))
    A.audit("cohort-release", "ok", reason=f"cohort hold {row['id']}", actor="operator")
    clear_alert(f"cohort-{row['id']}", base=C.ALERTS)
    return "released"


def cohort_members(cfg: Config, conn, cohort: str) -> list[dict]:
    prefix, start, end = _cohort_window(cfg, cohort)
    return [dict(r) for r in conn.execute(
        "SELECT d.address, d.status, d.created_at, a.first_sent_at, a.send_state FROM addresses d JOIN accounts a "
        "ON a.iss = d.iss AND a.sub = d.sub WHERE d.created_prefix = ? AND d.created_at >= ? AND d.created_at < ? "
        "ORDER BY d.created_at", (prefix, start, end))]


# ================================================================ files and locks


def _paths(id_: str, folder: str) -> tuple[str, str]:
    base = os.path.join(C.OUTBOUND, folder, id_)
    return base + ".eml", base + ".json"


def _remove(id_: str, folder: str = "queue") -> None:
    for path in _paths(id_, folder):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


@contextlib.contextmanager
def outbox_lock():
    """Held while one message is decided and submitted, and by the operator's
    drop, release and account commands: a drop or block never races a
    submission that is already on its way to out1."""
    os.makedirs(C.STATE, mode=0o700, exist_ok=True)
    fd = os.open(os.path.join(C.STATE, "outbox.lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def _set(conn, id_: str, state: str, reason: str = "", **extra) -> None:
    if state != "waiting":
        extra.setdefault("wait_kind", None)
    sets = ["state = ?", "reason = ?", "updated_at = ?"] + [f"{k} = ?" for k in extra]
    conn.execute(f"UPDATE outbound_messages SET {', '.join(sets)} WHERE id = ?",
                 (state, reason[:300], C.now(), *extra.values(), id_))


def _wait(conn, id_: str, kind: str, reason: str, stats: dict) -> bool:
    _set(conn, id_, "waiting", reason, wait_kind=kind)
    stats["waiting"] += 1
    return True


# ================================================================ account control


def find_account(conn, address: str):
    row = conn.execute("SELECT iss, sub FROM addresses WHERE address = ?", (address.strip().lower(),)).fetchone()
    if row is None:
        return None
    return conn.execute("SELECT * FROM accounts WHERE iss = ? AND sub = ?", (row["iss"], row["sub"])).fetchone()


def _first_address(conn, iss: str, sub: str) -> str:
    row = conn.execute("SELECT address FROM addresses WHERE iss = ? AND sub = ? ORDER BY created_at LIMIT 1",
                       (iss, sub)).fetchone()
    return row["address"] if row else "?"


def hold(conn, iss: str, sub: str, reason: str, actor: str = "system") -> None:
    """Hold: the account's mail waits in this outbox until the operator
    releases it. No timer. Automatic holds alert the operator."""
    import link_addresses as A
    now = C.now()
    acct = conn.execute("SELECT send_state FROM accounts WHERE iss = ? AND sub = ?", (iss, sub)).fetchone()
    if acct is None:
        return
    if acct["send_state"] == "ok":
        conn.execute("UPDATE accounts SET send_state = 'held', send_reason = ?, send_changed_at = ? WHERE iss = ? AND sub = ?",
                     (reason[:300], now, iss, sub))
    who = _first_address(conn, iss, sub)
    A.audit("account-hold", "ok", iss, sub, who, reason, actor=actor)
    C.log(f"account of {who} on hold ({actor}): {reason}")
    if actor == "system":
        raise_alert(f"account-hold-{account_key(iss, sub)}",
                    f"outgoing mail of {who} is on hold: {reason}. Release with 'mail-edge-main account release {who}'",
                    "critical", base=C.ALERTS)


def set_send_state(conn, iss: str, sub: str, state: str, reason: str) -> None:
    """Operator: ok (release / unblock), held, blocked."""
    with outbox_lock():
        _set_send_state(conn, iss, sub, state, reason)


def _set_send_state(conn, iss: str, sub: str, state: str, reason: str) -> None:
    import link_addresses as A
    now = C.now()
    conn.execute("UPDATE accounts SET send_state = ?, send_reason = ?, send_changed_at = ? WHERE iss = ? AND sub = ?",
                 (state, reason[:300], now, iss, sub))
    who = _first_address(conn, iss, sub)
    A.audit({"ok": "account-release", "held": "account-hold", "blocked": "account-block"}[state], "ok",
            iss, sub, who, reason, actor="operator")
    if state == "blocked":
        rows = conn.execute("SELECT id FROM outbound_messages WHERE iss = ? AND sub = ? AND state IN ('queued', 'waiting', 'held')",
                            (iss, sub)).fetchall()
        for r in rows:
            _set(conn, r["id"], "rejected", "account blocked by the operator")
            _remove(r["id"])
    if state != "held":
        clear_alert(f"account-hold-{account_key(iss, sub)}", base=C.ALERTS)


def close_account(conn, iss: str, sub: str, reason: str) -> list[str]:
    """Operator: close the account (link_addresses.close_account retires its
    addresses) and refuse its unsent mail, which can no longer leave."""
    import link_addresses as A
    with outbox_lock():
        retired = A.close_account(conn, iss, sub, reason)
        for r in conn.execute("SELECT id FROM outbound_messages WHERE iss = ? AND sub = ? AND state IN ('queued', 'waiting', 'held')",
                              (iss, sub)).fetchall():
            _set(conn, r["id"], "rejected", "account closed by the operator")
            _remove(r["id"])
    clear_alert(f"account-hold-{account_key(iss, sub)}", base=C.ALERTS)
    return retired


def release_message(conn, id_: str) -> str:
    """Operator: a message the outbound scan held goes back to the queue.

    out1 scans it again unless the operator ran 'mail-edge scan-release ID'
    there first; the account's own hold is released separately.
    """
    with outbox_lock():
        return _release_message(conn, id_)


def _release_message(conn, id_: str) -> str:
    row = conn.execute("SELECT state FROM outbound_messages WHERE id = ?", (id_,)).fetchone()
    if row is None:
        return "no such message"
    if row["state"] != "held":
        return f"message is {row['state']}, not held"
    _set(conn, id_, "queued", "released by the operator")
    C.log(f"outbox: {id_} released by the operator")
    return "released"


def drop_message(conn, id_: str) -> str:
    """Operator: a message that has not been submitted is refused for good."""
    with outbox_lock():
        return _drop_message(conn, id_)


def _drop_message(conn, id_: str) -> str:
    row = conn.execute("SELECT state FROM outbound_messages WHERE id = ?", (id_,)).fetchone()
    if row is None:
        return "no such message"
    if row["state"] not in ("queued", "waiting", "held"):
        return f"message is {row['state']}; nothing to drop"
    _set(conn, id_, "rejected", "dropped by the operator")
    _remove(id_)
    C.log(f"outbox: {id_} dropped by the operator")
    return "dropped"


# ================================================================ ingest


def ingest(cfg: Config, conn) -> int:
    folder = os.path.join(C.OUTBOUND, "new")
    count = 0
    for name in sorted(os.listdir(folder)):
        if not name.endswith(".json"):
            continue
        id_ = name[:-5]
        eml, meta = _paths(id_, "new")
        if not ID_RE.match(id_):
            _bad(name, "invalid id")
            continue
        if not os.path.exists(eml):
            if time.time() - os.stat(meta).st_mtime > 600:
                _bad(name, "no .eml next to the .json")
            continue
        count += 1
        if conn.execute("SELECT 1 FROM outbound_messages WHERE id = ?", (id_,)).fetchone():
            C.log(f"outbox: duplicate id {id_} ignored")
            _remove(id_, "new")
            continue
        try:
            _ingest_one(cfg, conn, id_, eml, meta)
        except _Invalid as exc:
            C.log(f"outbox: {id_} refused: {exc}")
            _remove(id_, "new")
    return count


class _Invalid(Exception):
    pass


def _bad(name: str, reason: str) -> None:
    os.makedirs(os.path.join(C.OUTBOUND, "bad"), mode=0o700, exist_ok=True)
    base = name[:-5] if name.endswith(".json") else name
    for ext in (".json", ".eml"):
        src = os.path.join(C.OUTBOUND, "new", base + ext)
        if os.path.exists(src):
            os.replace(src, os.path.join(C.OUTBOUND, "bad", base + ext))
    raise_alert("outbox-bad", f"outbox entry {base[:60]} moved to outbound/bad: {reason}", "warning", base=C.ALERTS)


def _ingest_one(cfg: Config, conn, id_: str, eml: str, meta: str) -> None:
    now = C.now()
    try:
        with open(meta, encoding="utf-8") as fh:
            doc = json.load(fh)
        iss, sub, sender = str(doc["iss"]).rstrip("/"), str(doc["sub"]), str(doc["from"]).strip().lower()
        rcpts_in = doc["rcpt"]
        if doc.get("schema") != "b3-mail-outbound/1" or doc.get("id") != id_ or not isinstance(rcpts_in, list):
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError):
        _bad(f"{id_}.json", "metadata not understood")
        return
    size = os.path.getsize(eml)

    def reject(reason: str) -> None:
        conn.execute("INSERT INTO outbound_messages (id, iss, sub, from_address, rcpt_count, size, created_at, state, "
                     "reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'rejected', ?, ?)",
                     (id_, iss, sub, sender, len(rcpts_in), size, now, reason, now))
        raise _Invalid(reason)

    owner = conn.execute("SELECT status FROM addresses WHERE address = ? AND iss = ? AND sub = ?", (sender, iss, sub)).fetchone()
    if owner is None:
        reject("the sender address does not belong to this account")
    if owner["status"] == "retired":
        reject("the sender address is retired")
    if size > cfg.int("MESSAGE_SIZE_LIMIT", 41943040):
        reject("message too large")
    try:
        rcpts = _recipients(cfg, rcpts_in)
    except ValueError as exc:
        reject(str(exc))
    with open(eml, "rb") as fh:
        message = fh.read()
    bare_lf = message.count(b"\n") - message.count(b"\r\n")
    if len(message) + bare_lf + 2 + SUBMIT_SIZE_HEADROOM > cfg.int("MESSAGE_SIZE_LIMIT", 41943040):
        reject("message too large")
    froms = [v for n, v in header_section(message) if n.lower() == "from"]
    parsed = email.utils.getaddresses(froms)
    if len(froms) != 1 or len(parsed) != 1 or parsed[0][1].strip().lower() != sender:
        reject("the From header must be exactly the sender address")
    domains = our_domains(cfg)
    ext = [r for r in rcpts if r.rpartition("@")[2] not in domains]
    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute("INSERT INTO outbound_messages (id, iss, sub, from_address, rcpt_count, ext_count, int_count, size, "
                     "created_at, state, updated_at, fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)",
                     (id_, iss, sub, sender, len(rcpts), len(ext), len(rcpts) - len(ext), size, now, now,
                      body_fingerprint(message)))
        conn.executemany("INSERT INTO outbound_recipients (message_id, rcpt_hash, external, status, updated_at) "
                         "VALUES (?, ?, ?, 'pending', ?)",
                         [(id_, C.contact_hash(iss, sub, r), int(r in ext), now) for r in rcpts])
        if doc.get("plan"):
            conn.execute("UPDATE accounts SET plan = ? WHERE iss = ? AND sub = ?", (str(doc["plan"])[:40], iss, sub))
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    for src, dst in zip(_paths(id_, "new"), _paths(id_, "queue")):
        os.replace(src, dst)
    C.fsync_dir(os.path.join(C.OUTBOUND, "queue"))
    _check_outbox_volume(cfg, conn, iss, sub, now)


def _check_outbox_volume(cfg: Config, conn, iss: str, sub: str, now: int) -> None:
    """Hold counter: external recipients the account put into the outbox in
    24 h (sent or not), counted from its last release."""
    acct = conn.execute("SELECT send_state, send_changed_at FROM accounts WHERE iss = ? AND sub = ?", (iss, sub)).fetchone()
    if acct is None or acct["send_state"] != "ok":
        return
    limit = cfg.int("HOLD_OUTBOX_RCPTS_PER_DAY", 300)
    since = max(now - DAY, acct["send_changed_at"] or 0)
    total = conn.execute("SELECT COALESCE(SUM(ext_count), 0) FROM outbound_messages WHERE iss = ? AND sub = ? "
                         "AND created_at > ?", (iss, sub, since)).fetchone()[0]
    if total > limit:
        hold(conn, iss, sub, f"{total} external recipients put into the outbox within 24 h "
             f"(HOLD_OUTBOX_RCPTS_PER_DAY={limit})")


# ================================================================ submit


def process(cfg: Config, conn) -> dict:
    """One round over the queue. Messages with fewer attempts go first, so a
    message that keeps failing cannot hold back the others. A full level-0
    pool on out1 stops level-0 messages for this round only; higher levels
    go on."""
    stats = {"submitted": 0, "waiting": 0, "rejected": 0}
    now = C.now()
    full: set[str] = set()
    rows = conn.execute("SELECT id FROM outbound_messages WHERE state IN ('queued', 'waiting') "
                        "ORDER BY attempts, created_at").fetchall()
    for listed in rows:
        with outbox_lock():
            if not _process_one(cfg, conn, listed["id"], now, stats, full):
                break  # out1 unavailable: retry next round
        if full >= {"l0", "high"}:
            break
    _wait_alert(cfg, conn, now)
    if stats["submitted"] or stats["rejected"]:
        C.log(f"outbox: submitted {stats['submitted']}, waiting {stats['waiting']}, rejected {stats['rejected']}")
    return stats


def _process_one(cfg: Config, conn, id_: str, now: int, stats: dict, full: set | None = None) -> bool:
    """Decide and maybe submit one message. False when out1 is unavailable."""
    full = set() if full is None else full
    domains = our_domains(cfg)
    primary = cfg.str("PRIMARY_DOMAIN").lower()
    # Read again under the lock: the operator may have dropped it or blocked the account.
    msg = conn.execute("SELECT * FROM outbound_messages WHERE id = ? AND state IN ('queued', 'waiting')", (id_,)).fetchone()
    if msg is None:
        return True
    iss, sub = msg["iss"], msg["sub"]
    acct = conn.execute("SELECT * FROM accounts WHERE iss = ? AND sub = ?", (iss, sub)).fetchone()
    addr = conn.execute("SELECT status FROM addresses WHERE address = ?", (msg["from_address"],)).fetchone()
    if acct is None or addr is None:
        return True
    if acct["send_state"] == "blocked":
        _set(conn, id_, "rejected", "account blocked by the operator")
        _remove(id_)
        stats["rejected"] += 1
        return True
    if addr["status"] == "retired":
        _set(conn, id_, "rejected", "the sender address was retired")
        _remove(id_)
        stats["rejected"] += 1
        return True
    if addr["status"] == "suspended" or acct["kc_state"] != "enabled":
        return _wait(conn, id_, "suspended", "account suspended", stats)
    if acct["send_state"] == "held":
        return _wait(conn, id_, "hold", f"account on hold: {acct['send_reason'] or ''}", stats)
    cohort = _cohort_check(cfg, conn, acct, now)
    if cohort:
        return _wait(conn, id_, "cohort", cohort, stats)
    rcpts = _queued_recipients(cfg, id_)
    if rcpts is None:
        _set(conn, id_, "rejected", "message file missing")
        _remove(id_)
        stats["rejected"] += 1
        return True
    ext = [r for r in rcpts if r.rpartition("@")[2] not in domains]
    hashes = {r: C.contact_hash(iss, sub, r) for r in ext}
    known = {r["rcpt_hash"] for r in conn.execute("SELECT rcpt_hash FROM known_recipients WHERE iss = ? AND sub = ?",
                                                  (iss, sub))}
    contacts = {r["sender_hash"] for r in conn.execute("SELECT sender_hash FROM inbound_contacts WHERE iss = ? AND sub = ?",
                                                       (iss, sub))}
    replies = [r for r in ext if hashes[r] in contacts]
    others = [r for r in ext if hashes[r] not in contacts]
    new = [r for r in others if hashes[r] not in known]
    level = level_of(cfg, conn, acct)
    caps = caps_of(cfg, level)
    reply_cap = cfg.int("REPLY_RCPTS_PER_DAY", 100)
    hint = LIFT_HINT if level == 0 else ""
    internal = len(rcpts) - len(ext)
    if len(others) > min(caps["per_day"], caps["per_hour"]) or len(new) > caps["new_per_day"] \
            or len(replies) > reply_cap or internal > cfg.int("INTERNAL_PER_DAY", 500):
        _set(conn, id_, "rejected", f"more recipients than trust level {level} allows in a day; "
             f"send it in smaller parts.{hint}")
        _remove(id_)
        stats["rejected"] += 1
        return True
    used = _usage(conn, iss, sub, now)
    reason = ""
    if used["ext_hour"] + len(others) > caps["per_hour"] and caps["per_hour"] < caps["per_day"]:
        reason = f"hourly limit of trust level {level} ({caps['per_hour']} external recipients).{hint}"
    elif used["ext_day"] + len(others) > caps["per_day"]:
        reason = f"daily limit of trust level {level} ({caps['per_day']} external recipients).{hint}"
    elif used["new_day"] + len(new) > caps["new_per_day"]:
        reason = f"daily limit of first contacts of trust level {level} ({caps['new_per_day']}).{hint}"
    elif used["reply_day"] + len(replies) > reply_cap:
        reason = f"daily reply budget ({reply_cap} recipients who have written to the account)."
    if reason:
        return _wait(conn, id_, "limit", reason, stats)
    if used["int_day"] + internal > cfg.int("INTERNAL_PER_DAY", 500):
        return _wait(conn, id_, "limit", f"daily limit for mail to hosted addresses ({cfg.int('INTERNAL_PER_DAY', 500)}).",
                     stats)
    if level == 0:
        waiting_for = _followup_block(cfg, conn, iss, sub, rcpts, [r for r in others if r not in new], hashes)
        if waiting_for:
            return _wait(conn, id_, "followup", f"no reply yet from {waiting_for}: a level-0 account sends "
                         f"{cfg.int('FOLLOWUP_WITHOUT_REPLY', 1)} message(s) to an address that has not written to it; "
                         f"this one waits until it replies.{LIFT_HINT}", stats)
    same = _same_message_rcpts(conn, acct, msg["fingerprint"], [hashes[r] for r in ext], now, cfg)
    if same > cfg.int("HOLD_SAME_MESSAGE_RCPTS", 25):
        hold(conn, iss, sub, f"the same message to {same} external recipients within "
             f"{cfg.int('HOLD_SAME_MESSAGE_WINDOW_HOURS', 24)} h")
        return _wait(conn, id_, "hold", "account on hold: same message to many recipients", stats)
    pool = "l0" if level == 0 else "high"
    if pool in full:
        _set(conn, id_, "queued", "out1: the sending budget of this level is full; next round")
        return True
    eml = _paths(id_, "queue")[0]
    try:
        with open(eml, "rb") as fh:
            data = fh.read()
    except FileNotFoundError:
        _set(conn, id_, "rejected", "message file missing")
        stats["rejected"] += 1
        return True
    command = ["submit", "--id", id_, "--level", str(level), "--env-from",
               f"{cfg.str('BOUNCE_LOCALPART', 'bounces')}{cfg.str('RECIPIENT_DELIMITER', '+')}{id_}@{primary}"]
    for r in rcpts:
        command += ["--rcpt", r]
    rc, line, _ = E.call(cfg, "sender", "submit", command, data=data, timeout=300)
    conn.execute("UPDATE outbound_messages SET attempts = attempts + 1 WHERE id = ?", (id_,))
    if rc == 0 and line.startswith("ok queued"):
        parts = line.split()
        conn.execute("BEGIN IMMEDIATE")
        try:
            sent_at = C.now()
            _set(conn, id_, "submitted", "", queue_id=parts[3] if len(parts) > 3 else "", submitted_at=sent_at,
                 new_count=len(new), reply_count=len(replies))
            conn.execute("UPDATE outbound_recipients SET status = 'submitted', updated_at = ? WHERE message_id = ?",
                         (sent_at, id_))
            conn.executemany("INSERT OR IGNORE INTO known_recipients (iss, sub, rcpt_hash, first_sent_at) "
                             "VALUES (?, ?, ?, ?)", [(iss, sub, hashes[r], sent_at) for r in ext])
            conn.execute("UPDATE accounts SET first_sent_at = COALESCE(first_sent_at, ?) WHERE iss = ? AND sub = ?",
                         (sent_at, iss, sub))
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        _remove(id_)
        stats["submitted"] += 1
    elif rc == 77:
        # Not retried on its own: the operator decides (outbox release
        # after 'mail-edge scan-release' on out1, or outbox drop).
        hold(conn, iss, sub, f"out1's outbound scan held message {id_}: {_mask(line[:120])}")
        _set(conn, id_, "held", f"held by the outbound scan: {_mask(line[:150])}")
        stats["waiting"] += 1
    elif rc in (2, 65):
        _set(conn, id_, "rejected", f"out1 refused: {_mask(line[:200])}")
        _remove(id_)
        stats["rejected"] += 1
    elif rc == EX_BUDGET:
        _set(conn, id_, "queued", f"out1: {_mask(line[:200])}")
        full.add(pool)
    else:
        _set(conn, id_, "queued", f"out1: {_mask(line[:200])}")
        return False  # tempfail, stop or unreachable
    return True


def _queued_recipients(cfg: Config, id_: str) -> list[str] | None:
    """The recipients from the queued message's own metadata file: the only
    place the plaintext addresses are kept, until the message leaves."""
    try:
        with open(_paths(id_, "queue")[1], encoding="utf-8") as fh:
            return _recipients(cfg, json.load(fh)["rcpt"])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _followup_block(cfg: Config, conn, iss: str, sub: str, rcpts: list[str], silent: list[str],
                    hashes: dict) -> str:
    """'recipient N' (its place in the message) for the first recipient that
    already got FOLLOWUP_WITHOUT_REPLY messages from this account and has
    never written to it; '' if none. silent: the known recipients that have
    not written (a first contact has had no message yet)."""
    limit = cfg.int("FOLLOWUP_WITHOUT_REPLY", 1)
    for rcpt in silent:
        sent = conn.execute("SELECT COUNT(DISTINCT m.id) FROM outbound_messages m JOIN outbound_recipients r "
                            "ON r.message_id = m.id WHERE m.iss = ? AND m.sub = ? AND m.state = 'submitted' "
                            "AND r.rcpt_hash = ?", (iss, sub, hashes[rcpt])).fetchone()[0]
        if sent >= limit:
            return f"recipient {rcpts.index(rcpt) + 1} of this message"
    return ""


def _usage(conn, iss: str, sub: str, now: int) -> dict:
    """ext_*: external recipients that count against the level's limits
    (replies excluded); reply_day: recipients that had written to the account."""
    def total(column: str, since: int) -> int:
        return conn.execute(f"SELECT COALESCE(SUM({column}), 0) FROM outbound_messages WHERE iss = ? AND sub = ? "
                            "AND state = 'submitted' AND submitted_at > ?", (iss, sub, since)).fetchone()[0]
    return {"ext_hour": total("ext_count - reply_count", now - HOUR), "ext_day": total("ext_count - reply_count", now - DAY),
            "reply_day": total("reply_count", now - DAY), "int_day": total("int_count", now - DAY),
            "new_day": total("new_count", now - DAY)}


def _same_message_rcpts(conn, acct, fingerprint: str | None, ext_hashes: list[str], now: int, cfg: Config) -> int:
    """External recipients of this message body within the window, counted
    from the account's last send-state change: after a release the earlier
    copies no longer count (as for the bounce rate)."""
    if not fingerprint or not ext_hashes:
        return 0
    since = max(now - cfg.int("HOLD_SAME_MESSAGE_WINDOW_HOURS", 24) * HOUR, acct["send_changed_at"] or 0)
    rows = conn.execute("SELECT DISTINCT r.rcpt_hash FROM outbound_recipients r JOIN outbound_messages m ON m.id = r.message_id "
                        "WHERE m.iss = ? AND m.sub = ? AND m.fingerprint = ? AND m.state = 'submitted' AND m.submitted_at > ? "
                        "AND r.external = 1", (acct["iss"], acct["sub"], fingerprint, since)).fetchall()
    return len({r["rcpt_hash"] for r in rows} | set(ext_hashes))


def _wait_alert(cfg: Config, conn, now: int) -> None:
    """Messages out1 has not taken for a long time. Waits for a cap, a reply,
    a hold or a suspension are explained by their reason (holds alert on
    their own) and need no operator."""
    hours = cfg.int("OUTBOUND_WAIT_ALERT_HOURS", 24)
    count = conn.execute("SELECT COUNT(*) FROM outbound_messages WHERE state = 'queued' AND created_at < ?",
                         (now - hours * HOUR,)).fetchone()[0]
    if count:
        raise_alert("outbox-waiting", f"{count} outgoing messages have waited more than {hours} h for out1 "
                    "(see 'mail-edge-main outbox --state queued')", "warning", base=C.ALERTS)
    else:
        clear_alert("outbox-waiting", base=C.ALERTS)


# ================================================================ events and reports


def fetch_events(cfg: Config, conn) -> int:
    sender_key = E.hostkey_id(cfg, "SENDER_SSH_HOSTKEY")
    cursor_key = f"events_cursor:{sender_key}"
    cursor = int(S.get_meta(conn, cursor_key, "0") or 0)
    total = 0
    for _ in range(20):
        rc, line, rest = E.call(cfg, "sender", "submit", ["events", "--since", str(cursor), "--limit", "1000"], timeout=120)
        if rc != 0 or not line.startswith("ok "):
            C.log(f"events: {line[:120]}")
            break
        lines = [ln for ln in rest.decode("utf-8", "replace").splitlines() if ln.strip()]
        conn.execute("BEGIN IMMEDIATE")
        try:
            for raw in lines:
                try:
                    ev = json.loads(raw)
                    seq = int(ev["seq"])
                    id_, status = str(ev["id"]), str(ev["status"])
                    rcpt = ev.get("rcpt")
                except (ValueError, KeyError, TypeError):
                    continue
                if seq <= cursor:
                    continue
                owner = conn.execute("SELECT iss, sub FROM outbound_messages WHERE id = ?", (id_,)).fetchone()
                if isinstance(rcpt, str) and "@" in rcpt:
                    targets = [C.contact_hash(owner["iss"], owner["sub"], rcpt)] if owner else []
                else:
                    # A whole-message event (expired from out1's queue): every
                    # recipient without a final result.
                    targets = [r["rcpt_hash"] for r in conn.execute(
                        "SELECT rcpt_hash FROM outbound_recipients WHERE message_id = ? "
                        "AND status NOT IN ('sent', 'bounced', 'expired')", (id_,))]
                    rcpt = ""
                dsn, reply = ev.get("dsn"), _mask(str(ev.get("reply") or "")[:300])
                conn.execute("INSERT OR IGNORE INTO delivery_events (sender_key, seq, message_id, rcpt_hash, status, dsn, "
                             "reply, time) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                             (sender_key, seq, id_, targets[0] if rcpt and targets else "", status, dsn, reply,
                              int(ev.get("time") or C.now())))
                for target in targets:
                    row = conn.execute("SELECT status FROM outbound_recipients WHERE message_id = ? AND rcpt_hash = ?",
                                       (id_, target)).fetchone()
                    current = row["status"] if row else None
                    # deferred never replaces a final result; sent never
                    # replaces a bounce report that arrived first.
                    if (status == "deferred" and current in ("sent", "bounced", "expired")) \
                            or (status == "sent" and current == "bounced"):
                        continue
                    if row:
                        conn.execute("UPDATE outbound_recipients SET status = ?, dsn = ?, reply = ?, updated_at = ? "
                                     "WHERE message_id = ? AND rcpt_hash = ?", (status, dsn, reply, C.now(), id_, target))
                cursor = max(cursor, seq)
            S.set_meta(conn, cursor_key, str(cursor))
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        total += len(lines)
        if len(lines) < 1000:
            break
    return total


def apply_reports(cfg: Config, conn) -> int:
    """Reports the conversion stage writes to reports/new/<report-id>.json
    (schema b3-mail-report/1, INTERFACE.md "Main server: reports"):
      bounce     {"message_id": <outbox id from the bounce token>, "rcpt"}
      complaint  {"message_id": <outbox id from the bounce token>, "source"}
      inbound    {"to": <hosted address>, "from": <external sender>,
                  "authenticated": true, "time": optional}"""
    folder = os.path.join(C.REPORTS, "new")
    count = 0
    for name in sorted(os.listdir(folder)):
        if not name.endswith(".json"):
            continue
        path = os.path.join(folder, name)
        try:
            with open(path, encoding="utf-8") as fh:
                doc = json.load(fh)
            report_id, kind = str(doc["report_id"])[:100], doc["type"]
            message_id = str(doc.get("message_id") or "")[:64].lower()
            if doc.get("schema") != "b3-mail-report/1" or kind not in ("bounce", "complaint", "inbound"):
                raise ValueError
            if kind == "inbound" and not (isinstance(doc.get("to"), str) and isinstance(doc.get("from"), str)):
                raise ValueError
        except (OSError, ValueError, KeyError, TypeError):
            _discard_report(path, name)
            continue
        if conn.execute("SELECT 1 FROM reports WHERE report_id = ?", (report_id,)).fetchone():
            os.unlink(path)
            continue
        if kind == "inbound":
            _apply_inbound(cfg, conn, report_id, doc)
            os.unlink(path)
            count += 1
            continue
        msg = conn.execute("SELECT iss, sub FROM outbound_messages WHERE id = ?", (message_id,)).fetchone() if message_id else None
        rcpt = str(doc.get("rcpt") or "").strip()
        rcpt_hash = C.contact_hash(msg["iss"], msg["sub"], rcpt) if msg and rcpt else None
        conn.execute("INSERT INTO reports (report_id, type, message_id, rcpt_hash, iss, sub, received_at) "
                     "VALUES (?, ?, ?, ?, ?, ?, ?)", (report_id, kind, message_id or None, rcpt_hash,
                                                     msg["iss"] if msg else None, msg["sub"] if msg else None, C.now()))
        if msg and kind == "complaint":
            _check_complaints(cfg, conn, msg["iss"], msg["sub"], message_id, str(doc.get("source") or "report")[:40])
        elif msg and kind == "bounce" and rcpt_hash:
            conn.execute("UPDATE outbound_recipients SET status = 'bounced', updated_at = ? WHERE message_id = ? "
                         "AND rcpt_hash = ?", (C.now(), message_id, rcpt_hash))
        elif not msg:
            C.log(f"report {report_id[:40]} ({kind}) matches no outgoing message")
        os.unlink(path)
        count += 1
    return count


def _apply_inbound(cfg: Config, conn, report_id: str, doc: dict) -> None:
    """An external address wrote to a hosted address. Only authenticated
    mail (DMARC pass, reported as "authenticated": true) counts: a forged
    sender must not turn an address into a contact."""
    to, sender = doc["to"].strip().lower(), _normal(doc["from"])
    owner = conn.execute("SELECT iss, sub FROM addresses WHERE address = ? AND status != 'retired'", (to,)).fetchone()
    useful = (owner is not None and doc.get("authenticated") is True and RCPT_RE.match(sender) is not None
              and sender.rpartition("@")[2] not in our_domains(cfg))
    try:
        when = min(int(doc.get("time") or C.now()), C.now())
    except (TypeError, ValueError):
        when = C.now()
    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute("INSERT INTO reports (report_id, type, message_id, rcpt_hash, iss, sub, received_at) "
                     "VALUES (?, 'inbound', NULL, ?, ?, ?, ?)",
                     (report_id, C.contact_hash(owner["iss"], owner["sub"], sender) if useful else None,
                      owner["iss"] if useful else None, owner["sub"] if useful else None, C.now()))
        if useful:
            record_contact(conn, owner["iss"], owner["sub"], sender, when)
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise


def _check_complaints(cfg: Config, conn, iss: str, sub: str, message_id: str, source: str) -> None:
    """Hold counter: complaints within HOLD_COMPLAINT_WINDOW_DAYS, counted
    from the account's last release."""
    acct = conn.execute("SELECT send_state, send_changed_at FROM accounts WHERE iss = ? AND sub = ?", (iss, sub)).fetchone()
    if acct is None or acct["send_state"] != "ok":
        return
    limit = cfg.int("HOLD_COMPLAINTS", 1)
    since = max(C.now() - cfg.int("HOLD_COMPLAINT_WINDOW_DAYS", 30) * DAY, acct["send_changed_at"] or 0)
    count = conn.execute("SELECT COUNT(*) FROM reports WHERE iss = ? AND sub = ? AND type = 'complaint' AND received_at >= ?",
                         (iss, sub, since)).fetchone()[0]
    if count >= limit:
        hold(conn, iss, sub, f"{count} complaint(s), the last about message {message_id} ({source}); "
             f"HOLD_COMPLAINTS={limit}")


def _discard_report(path: str, name: str) -> None:
    """Move an unreadable report aside (a file or anything else) and alert."""
    bad = os.path.join(C.REPORTS, "bad")
    try:
        os.makedirs(bad, mode=0o700, exist_ok=True)
        os.replace(path, os.path.join(bad, name))
    except OSError:
        pass
    raise_alert("report-bad", f"report {name[:60]} not understood; moved to reports/bad", "warning", base=C.ALERTS)


def check_bounce_rates(cfg: Config, conn) -> None:
    now = C.now()
    window = cfg.int("HOLD_BOUNCE_WINDOW_DAYS", 7) * DAY
    minimum = cfg.int("HOLD_BOUNCE_MIN_RCPTS", 10)
    rate = cfg.float("HOLD_BOUNCE_RATE", 0.10)
    for acct in conn.execute("SELECT * FROM accounts WHERE send_state = 'ok'").fetchall():
        since = max(now - window, acct["send_changed_at"] or 0)
        ext = conn.execute("SELECT r.status FROM outbound_recipients r JOIN outbound_messages m ON m.id = r.message_id "
                           "WHERE m.iss = ? AND m.sub = ? AND m.state = 'submitted' AND m.submitted_at > ? "
                           "AND r.external = 1", (acct["iss"], acct["sub"], since)).fetchall()
        bounced = sum(1 for r in ext if r["status"] == "bounced")
        if len(ext) >= minimum and bounced / len(ext) >= rate:
            hold(conn, acct["iss"], acct["sub"], f"bounce rate {bounced}/{len(ext)} external recipients "
                 f"in {cfg.int('HOLD_BOUNCE_WINDOW_DAYS', 7)} days (HOLD_BOUNCE_RATE={rate})")
