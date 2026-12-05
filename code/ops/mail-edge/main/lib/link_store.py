"""SQLite database of the mail link (/var/lib/mail-edge-main/link.db).

WAL mode: the link writes, other local readers (the conversion stage, the
submission API of the next task) open it read-only. The schema version is
in meta.schema. Writes to the addresses table happen only in
link_addresses.py.
"""

from __future__ import annotations

import sqlite3

import link_common as C

SCHEMA_VERSION = 1

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- One row per hosted address, kept forever: a retired address is never
-- reassigned (local_part stays unique across all states).
CREATE TABLE IF NOT EXISTS addresses (
    address           TEXT PRIMARY KEY,
    local_part        TEXT NOT NULL UNIQUE,
    iss               TEXT NOT NULL,
    sub               TEXT NOT NULL,
    status            TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'retired')),
    created_at        INTEGER NOT NULL,
    status_changed_at INTEGER NOT NULL,
    retired_reason    TEXT CHECK (retired_reason IN ('user', 'account-closed'))
);
CREATE INDEX IF NOT EXISTS addresses_account ON addresses (iss, sub);
CREATE INDEX IF NOT EXISTS addresses_created ON addresses (created_at);

-- Per-account state: Keycloak view (from the sync) and operator send control.
CREATE TABLE IF NOT EXISTS accounts (
    iss              TEXT NOT NULL,
    sub              TEXT NOT NULL,
    first_address_at INTEGER NOT NULL,
    kc_state         TEXT NOT NULL DEFAULT 'enabled' CHECK (kc_state IN ('enabled', 'disabled', 'deleted')),
    kc_checked_at    INTEGER,
    kc_missing_since INTEGER,
    send_state       TEXT NOT NULL DEFAULT 'ok' CHECK (send_state IN ('ok', 'held', 'blocked')),
    send_reason      TEXT,
    send_changed_at  INTEGER,
    plan             TEXT,
    level_override   INTEGER,
    first_sent_at    INTEGER,
    closed_at        INTEGER,
    -- Cohort number, fixed when the account's first address with a client
    -- address was created; kept until the account is closed.
    cohort           INTEGER,
    PRIMARY KEY (iss, sub)
);
CREATE INDEX IF NOT EXISTS accounts_cohort ON accounts (cohort, first_sent_at);

-- Cohorts: one per network prefix and COHORT_WINDOW_HOURS window. The number
-- (id) is opaque. prefix_hash (link_common.prefix_hash) is needed only while
-- new addresses can join the window; it is set to NULL
-- CONTACT_PREFIX_RETENTION_DAYS after the window started. The number stays.
CREATE TABLE IF NOT EXISTS cohorts (
    id           INTEGER PRIMARY KEY,
    prefix_hash  TEXT,
    window_start INTEGER NOT NULL,
    created_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cohorts_prefix ON cohorts (prefix_hash, window_start);

-- Hardware-attested devices (written by the app task). The device is the
-- key: one attested device counts for one account only.
CREATE TABLE IF NOT EXISTS attested_devices (
    device      TEXT PRIMARY KEY,
    iss         TEXT NOT NULL,
    sub         TEXT NOT NULL,
    attested_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attested_account ON attested_devices (iss, sub);

-- External addresses that have written to an account (authenticated mail,
-- reported by the conversion stage), as keyed hashes (contact_hash: the
-- account is part of the input). replied_at: the first time such mail
-- arrived after the account had written to that address. Deleted when the
-- account is closed.
CREATE TABLE IF NOT EXISTS inbound_contacts (
    iss         TEXT NOT NULL,
    sub         TEXT NOT NULL,
    sender_hash TEXT NOT NULL,
    first_at    INTEGER NOT NULL,
    last_at     INTEGER NOT NULL,
    replied_at  INTEGER,
    PRIMARY KEY (iss, sub, sender_hash)
);

-- Cohort holds (burst rule), by cohort number. No timer: only the operator
-- releases one.
CREATE TABLE IF NOT EXISTS cohort_holds (
    cohort      INTEGER PRIMARY KEY,
    held_at     INTEGER NOT NULL,
    reason      TEXT NOT NULL,
    released_at INTEGER
);

CREATE TABLE IF NOT EXISTS inbound_items (
    item_id   TEXT PRIMARY KEY,
    sha256    TEXT NOT NULL,
    size      INTEGER NOT NULL,
    kid       TEXT NOT NULL,
    pulled_at INTEGER NOT NULL,
    acked_at  INTEGER
);

CREATE TABLE IF NOT EXISTS outbound_messages (
    id           TEXT PRIMARY KEY,
    iss          TEXT NOT NULL,
    sub          TEXT NOT NULL,
    from_address TEXT NOT NULL,
    rcpt_count   INTEGER NOT NULL,
    ext_count    INTEGER NOT NULL DEFAULT 0,
    int_count    INTEGER NOT NULL DEFAULT 0,
    new_count    INTEGER NOT NULL DEFAULT 0,
    -- external recipients that had written to the account (reply budget)
    reply_count  INTEGER NOT NULL DEFAULT 0,
    fingerprint  TEXT,
    size         INTEGER NOT NULL,
    created_at   INTEGER NOT NULL,
    state        TEXT NOT NULL CHECK (state IN ('queued', 'waiting', 'held', 'submitted', 'rejected', 'expired')),
    reason       TEXT,
    updated_at   INTEGER NOT NULL,
    attempts     INTEGER NOT NULL DEFAULT 0,
    queue_id     TEXT,
    submitted_at INTEGER,
    -- Why a message waits: limit, followup, hold, cohort, suspended.
    wait_kind    TEXT
);
CREATE INDEX IF NOT EXISTS outbound_account ON outbound_messages (iss, sub, submitted_at);
CREATE INDEX IF NOT EXISTS outbound_state ON outbound_messages (state);

-- Recipients of a message as keyed hashes (contact_hash of the sending
-- account); the plaintext list exists only in the queued message's files
-- (outbound/queue/<id>.json), which are deleted when the message leaves or
-- is refused. reply: the remote server's answer with addresses masked.
CREATE TABLE IF NOT EXISTS outbound_recipients (
    message_id TEXT NOT NULL,
    rcpt_hash  TEXT NOT NULL,
    external   INTEGER NOT NULL,
    status     TEXT NOT NULL DEFAULT 'pending',
    dsn        TEXT,
    reply      TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, rcpt_hash)
);

CREATE TABLE IF NOT EXISTS delivery_events (
    sender_key TEXT NOT NULL,
    seq        INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    rcpt_hash  TEXT NOT NULL,
    status     TEXT NOT NULL,
    dsn        TEXT,
    reply      TEXT,
    time       INTEGER NOT NULL,
    PRIMARY KEY (sender_key, seq)
);
CREATE INDEX IF NOT EXISTS delivery_message ON delivery_events (message_id);

-- External recipients an account has written to, as keyed hashes. A first
-- contact is an address in neither this table nor inbound_contacts.
-- Deleted when the account is closed.
CREATE TABLE IF NOT EXISTS known_recipients (
    iss           TEXT NOT NULL,
    sub           TEXT NOT NULL,
    rcpt_hash     TEXT NOT NULL,
    first_sent_at INTEGER NOT NULL,
    PRIMARY KEY (iss, sub, rcpt_hash)
);
CREATE INDEX IF NOT EXISTS known_first ON known_recipients (iss, sub, first_sent_at);

-- Bounce, complaint and inbound-contact reports from the conversion stage
-- (applied once).
CREATE TABLE IF NOT EXISTS reports (
    report_id   TEXT PRIMARY KEY,
    type        TEXT NOT NULL CHECK (type IN ('bounce', 'complaint', 'inbound')),
    message_id  TEXT,
    rcpt_hash   TEXT,
    iss         TEXT,
    sub         TEXT,
    received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_account ON reports (iss, sub, type, received_at);
CREATE INDEX IF NOT EXISTS reports_message ON reports (message_id, type);

-- Step-up tokens already used for an address action (replay guard).
CREATE TABLE IF NOT EXISTS stepup_used (
    token_sha256 TEXT PRIMARY KEY,
    used_at      INTEGER NOT NULL
);
"""


def connect(path: str | None = None) -> sqlite3.Connection:
    conn = sqlite3.connect(path or C.DB, timeout=30, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=FULL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=30000")
    return conn


def init(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    conn.execute("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema', ?)", (str(SCHEMA_VERSION),))


def get_meta(conn: sqlite3.Connection, key: str, default: str | None = None) -> str | None:
    row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return row["value"] if row else default


def set_meta(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                 (key, value))


def del_meta(conn: sqlite3.Connection, key: str) -> None:
    conn.execute("DELETE FROM meta WHERE key = ?", (key,))
