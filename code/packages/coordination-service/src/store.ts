/**
 * Coordination Service — Capsule storage (SQLite)
 * Fail-close: throws when storage is unavailable.
 */

import type { CoordinationConfig } from './config.js'
import { isEncryptedDatabaseFile, openEncryptedRelayDb, type RelayDatabase } from './storageCrypto.js'
import {
  CLOSED_HANDSHAKE_KEEP_SECONDS,
  CLOSED_INVITATION_KEEP_SECONDS,
  INVITATION_OPEN_SECONDS,
  closedHandshakeKey,
  type ClosedReason,
} from './handshakeRegistry.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS coordination_capsules (
  id TEXT PRIMARY KEY,
  handshake_id TEXT NOT NULL,
  sender_user_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL,
  recipient_device_id TEXT,
  capsule_json TEXT NOT NULL,
  received_at TEXT NOT NULL,
  pushed_at TEXT,
  -- No longer set: an acknowledged capsule is deleted at the ACK (the column stays in existing files).
  acknowledged_at TEXT,
  expires_at TEXT NOT NULL,
  -- The receiver's beap_ingest_ack for this capsule was forwarded to the sender.
  ingest_ack_forwarded INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_coord_recipient ON coordination_capsules(recipient_user_id, acknowledged_at);
CREATE INDEX IF NOT EXISTS idx_coord_expires ON coordination_capsules(expires_at);

-- What is left of an acknowledged capsule whose beap_ingest_ack was not forwarded yet: only the
-- fields needed to forward it. Removed when it is forwarded, at the latest one hour after the ACK.
CREATE TABLE IF NOT EXISTS coordination_ingest_ack_routes (
  capsule_id TEXT PRIMARY KEY,
  handshake_id TEXT NOT NULL,
  sender_user_id TEXT NOT NULL,
  sender_device_id TEXT,
  recipient_user_id TEXT NOT NULL,
  acknowledged_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS coordination_handshake_registry (
  handshake_id TEXT PRIMARY KEY,
  initiator_user_id TEXT NOT NULL,
  acceptor_user_id TEXT NOT NULL,
  initiator_device_id TEXT,
  acceptor_device_id TEXT,
  initiator_device_role TEXT,
  acceptor_device_role TEXT,
  initiator_device_name TEXT,
  acceptor_device_name TEXT,
  initiator_iss TEXT,
  acceptor_iss TEXT,
  -- While a side is an e-mail fingerprint: when the invitation closes; otherwise NULL.
  invitation_expires_at TEXT,
  created_at TEXT NOT NULL
);

-- Handshake ids that are closed (revoked, or a closed invitation past its keep period): never
-- registered again while the record is kept. id_hash = closedHandshakeKey(id), not the id.
CREATE TABLE IF NOT EXISTS coordination_handshake_closed (
  id_hash TEXT PRIMARY KEY,
  reason TEXT NOT NULL CHECK (reason IN ('revoked', 'invitation_expired')),
  closed_at TEXT NOT NULL
);

-- Per-user 6-digit pairing codes for device handshake routing.
-- A given (user_id, pairing_code) pair maps to exactly one instance_id.
-- A given (user_id, instance_id) device "owns" at most one pairing_code at a
-- time; regeneration removes the previous row for the device before inserting
-- the new one. Cross-user collisions are allowed and isolated at lookup time.
CREATE TABLE IF NOT EXISTS coordination_pairing_codes (
  user_id TEXT NOT NULL,
  pairing_code TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, pairing_code)
);

CREATE INDEX IF NOT EXISTS idx_coord_pairing_user_instance
  ON coordination_pairing_codes(user_id, instance_id);

-- Per-device handshake health snapshots (cross-machine sanity; Prompt 8 Part C).
CREATE TABLE IF NOT EXISTS coordination_handshake_health_reports (
  handshake_id TEXT NOT NULL,
  reporter_device_id TEXT NOT NULL,
  reporter_user_id TEXT NOT NULL,
  health_tier TEXT NOT NULL,
  reason TEXT,
  endpoint_kind TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (handshake_id, reporter_device_id)
);

CREATE INDEX IF NOT EXISTS idx_coord_health_handshake ON coordination_handshake_health_reports (handshake_id);

-- Monthly quota per sender (decision F5: survives a restart). Only ever rises within a month.
CREATE TABLE IF NOT EXISTS coordination_monthly_quota (
  user_id TEXT NOT NULL,
  month_key TEXT NOT NULL,
  used INTEGER NOT NULL,
  PRIMARY KEY (user_id, month_key)
);
`

function applyHandshakeRegistryMigrations(db: RelayDatabase): void {
  const cols = db
    .prepare(`PRAGMA table_info(coordination_handshake_registry)`)
    .all() as Array<{ name: string }>
  const names = new Set(cols.map((c) => c.name))
  // D-A: the relay never stores an e-mail address. Earlier databases kept them in two columns, in
  // e-mail routed user ids and in the token cache; those go (no customer data yet, no migration).
  for (const col of ['initiator_email', 'acceptor_email'] as const) {
    if (names.has(col)) db.exec(`ALTER TABLE coordination_handshake_registry DROP COLUMN ${col}`)
  }
  db.exec(`DELETE FROM coordination_handshake_registry WHERE instr(initiator_user_id, '@') > 0 OR instr(acceptor_user_id, '@') > 0`)
  db.exec(`DELETE FROM coordination_capsules WHERE instr(recipient_user_id, '@') > 0`)
  db.exec('DROP TABLE IF EXISTS coordination_token_cache')
  // Handshake registrations are not removed by inactivity, so the day of last use is not kept.
  if (names.has('last_used_day')) db.exec('ALTER TABLE coordination_handshake_registry DROP COLUMN last_used_day')
  if (!names.has('initiator_device_id')) {
    db.exec(
      'ALTER TABLE coordination_handshake_registry ADD COLUMN initiator_device_id TEXT DEFAULT NULL',
    )
  }
  if (!names.has('acceptor_device_id')) {
    db.exec(
      'ALTER TABLE coordination_handshake_registry ADD COLUMN acceptor_device_id TEXT DEFAULT NULL',
    )
  }
  for (const col of [
    'initiator_device_role',
    'acceptor_device_role',
    'initiator_device_name',
    'acceptor_device_name',
    // Full-claim identity binding [VII.3.8–3.10]: issuer persisted alongside sub.
    // Additive with lazy backfill — rows without iss re-bind on the next
    // register-handshake from each principal; first recorded iss wins.
    'initiator_iss',
    'acceptor_iss',
    'invitation_expires_at',
  ] as const) {
    if (!names.has(col)) {
      db.exec(
        `ALTER TABLE coordination_handshake_registry ADD COLUMN ${col} TEXT DEFAULT NULL`,
      )
    }
  }
  // Invitations registered before the column existed close INVITATION_OPEN_SECONDS after registration.
  db.prepare(
    `UPDATE coordination_handshake_registry
        SET invitation_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+' || ? || ' seconds')
      WHERE invitation_expires_at IS NULL
        AND (initiator_user_id LIKE 'efp%:%' OR acceptor_user_id LIKE 'efp%:%')`,
  ).run(INVITATION_OPEN_SECONDS)
}

/** Inside a transaction: remove the row and its health reports, record the id as closed. */
function closeHandshakeIn(db: RelayDatabase, handshakeId: string, reason: ClosedReason): void {
  db.prepare(`DELETE FROM coordination_handshake_registry WHERE handshake_id = ?`).run(handshakeId)
  db.prepare(`DELETE FROM coordination_handshake_health_reports WHERE handshake_id = ?`).run(handshakeId)
  db.prepare(
    `INSERT INTO coordination_handshake_closed (id_hash, reason, closed_at) VALUES (?, ?, ?)
     ON CONFLICT(id_hash) DO NOTHING`,
  ).run(closedHandshakeKey(handshakeId), reason, new Date().toISOString())
}

function applyCapsuleMigrations(db: RelayDatabase): void {
  const names = new Set(
    (db.prepare(`PRAGMA table_info(coordination_capsules)`).all() as Array<{ name: string }>).map((c) => c.name),
  )
  if (!names.has('ingest_ack_forwarded')) {
    db.exec('ALTER TABLE coordination_capsules ADD COLUMN ingest_ack_forwarded INTEGER NOT NULL DEFAULT 0')
  }
  // No content survives the ACK: capsules acknowledged under the earlier rule (kept one hour) go now.
  db.exec('DELETE FROM coordination_capsules WHERE acknowledged_at IS NOT NULL')
}

/** sender_device_id of a stored capsule body, or null (the body was validated as JSON at intake). */
function senderDeviceIdOf(capsuleJson: string): string | null {
  try {
    const sd = (JSON.parse(capsuleJson) as Record<string, unknown>).sender_device_id
    return typeof sd === 'string' && sd.trim().length > 0 ? sd.trim() : null
  } catch {
    return null
  }
}

export interface StoreAdapter {
  init(): void
  close(): void
  checkHealth(): Promise<boolean>
  storeCapsule(
    id: string,
    handshakeId: string,
    senderUserId: string,
    recipientUserId: string,
    recipientDeviceId: string | null | undefined,
    capsuleJson: string,
    retentionDays: number,
  ): void
  getPendingCapsules(
    userId: string,
    emailRoutes?: readonly string[],
    deviceId?: string | null,
  ): Array<{ id: string; capsule_json: string }>
  markPushed(id: string): void
  getCapsuleRelayRoute(id: string): {
    handshakeId: string
    senderUserId: string
    senderDeviceId: string | null
    recipientUserId: string
  } | null
  acknowledgeCapsules(ids: string[], userId: string, emailRoutes?: readonly string[]): number
  markIngestAckForwarded(id: string): void
  countPending(): number
  countPendingForRecipient(recipientUserId: string): number
  /** Unacked, non-expired pending rows grouped by recipient_device_id (for relay drain diagnostics). */
  getPendingDeviceAggregateForUser(
    userId: string,
  ): Array<{ recipient_device_id: string | null; count: number }>
  cleanupExpired(): number
  cleanupAcknowledged(): number
  /** Remove invitations closed for CLOSED_INVITATION_KEEP_SECONDS; their ids are recorded as closed. */
  cleanupClosedInvitations(): number
  cleanupRetention(): number
  /** Remove a handshake row and its health reports and record the id as closed (one transaction). */
  closeHandshake(handshakeId: string, reason: ClosedReason): void
  /** Why a handshake id is closed, or null when it is not. */
  getHandshakeClosure(handshakeId: string): { reason: ClosedReason } | null
  upsertHandshakeHealthReport(
    handshakeId: string,
    reporterDeviceId: string,
    reporterUserId: string,
    healthTier: string,
    reason: string | null,
    endpointKind: string | null,
  ): void
  getHandshakeHealthReport(
    handshakeId: string,
    reporterDeviceId: string,
  ): {
    handshake_id: string
    reporter_device_id: string
    reporter_user_id: string
    health_tier: string
    reason: string | null
    endpoint_kind: string | null
    updated_at: string
  } | null
  getDb(): RelayDatabase
  /** True when the open database's file on disk is encrypted (read from the file, not config). */
  storageEncrypted(): boolean
}

export function createStore(config: CoordinationConfig): StoreAdapter {
  let db: RelayDatabase | null = null

  function ensureDb(): RelayDatabase {
    if (!db) throw new Error('Storage unavailable')
    return db
  }

  return {
    init() {
      if (db) return
      // Encrypted at rest, fail closed: no key, a plaintext file or a wrong key throws and the
      // relay does not start (storageCrypto.ts).
      db = openEncryptedRelayDb(config.db_path, config.db_key)
      db.exec(SCHEMA)
      try {
        db.exec('ALTER TABLE coordination_capsules ADD COLUMN recipient_device_id TEXT')
      } catch {
        // Column already exists — SQLite throws on duplicate ADD COLUMN.
      }
      applyHandshakeRegistryMigrations(db)
      applyCapsuleMigrations(db)
      // Write page 1 to the main file now, so the file on disk is encrypted from the first moment.
      db.pragma('wal_checkpoint(TRUNCATE)')
    },

    storageEncrypted(): boolean {
      if (!db || !db.open) return false
      try {
        return isEncryptedDatabaseFile(db.name)
      } catch {
        return false
      }
    },

    close() {
      if (db) {
        db.close()
        db = null
      }
    },

    async checkHealth(): Promise<boolean> {
      if (!db) return false
      try {
        db.prepare('SELECT 1').get()
        return true
      } catch {
        return false
      }
    },

    storeCapsule(
      id: string,
      handshakeId: string,
      senderUserId: string,
      recipientUserId: string,
      recipientDeviceId: string | null | undefined,
      capsuleJson: string,
      retentionDays: number,
    ): void {
      const d = ensureDb()
      const now = new Date().toISOString()
      const expires = new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000).toISOString()
      d.prepare(
        `INSERT INTO coordination_capsules (id, handshake_id, sender_user_id, recipient_user_id, recipient_device_id, capsule_json, received_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        handshakeId,
        senderUserId,
        recipientUserId,
        recipientDeviceId ?? null,
        capsuleJson,
        now,
        expires,
      )
    },

    getPendingCapsules(
      userId: string,
      emailRoutes: readonly string[] = [],
      deviceId?: string | null,
    ): Array<{ id: string; capsule_json: string }> {
      const d = ensureDb()
      const now = new Date().toISOString()
      const dev =
        typeof deviceId === 'string' && deviceId.trim().length > 0 ? deviceId.trim() : null
      const recipients = [userId, ...emailRoutes]
      const inList = recipients.map(() => '?').join(', ')
      if (dev) {
        return d
          .prepare(
            `SELECT id, capsule_json FROM coordination_capsules
             WHERE recipient_user_id IN (${inList}) AND (recipient_device_id = ? OR recipient_device_id IS NULL) AND acknowledged_at IS NULL AND expires_at > ?
             ORDER BY received_at ASC`,
          )
          .all(...recipients, dev, now) as Array<{ id: string; capsule_json: string }>
      }
      return d
        .prepare(
          `SELECT id, capsule_json FROM coordination_capsules
           WHERE recipient_user_id IN (${inList}) AND acknowledged_at IS NULL AND expires_at > ?
           ORDER BY received_at ASC`,
        )
        .all(...recipients, now) as Array<{ id: string; capsule_json: string }>
    },

    markPushed(id: string): void {
      const d = ensureDb()
      const now = new Date().toISOString()
      d.prepare(`UPDATE coordination_capsules SET pushed_at = ? WHERE id = ?`).run(now, id)
    },

    getCapsuleRelayRoute(id: string): {
      handshakeId: string
      senderUserId: string
      senderDeviceId: string | null
      recipientUserId: string
    } | null {
      const d = ensureDb()
      const row = d
        .prepare(
          `SELECT handshake_id, sender_user_id, recipient_user_id, capsule_json
           FROM coordination_capsules WHERE id = ?`,
        )
        .get(id) as
        | {
            handshake_id: string
            sender_user_id: string
            recipient_user_id: string
            capsule_json: string
          }
        | undefined
      if (row) {
        return {
          handshakeId: row.handshake_id,
          senderUserId: row.sender_user_id,
          senderDeviceId: senderDeviceIdOf(row.capsule_json),
          recipientUserId: row.recipient_user_id,
        }
      }
      // An acknowledged capsule whose ingest ack was not forwarded yet: only its stub is left.
      const stub = d
        .prepare(
          `SELECT handshake_id, sender_user_id, sender_device_id, recipient_user_id
           FROM coordination_ingest_ack_routes WHERE capsule_id = ?`,
        )
        .get(id) as
        | { handshake_id: string; sender_user_id: string; sender_device_id: string | null; recipient_user_id: string }
        | undefined
      if (!stub) return null
      return {
        handshakeId: stub.handshake_id,
        senderUserId: stub.sender_user_id,
        senderDeviceId: stub.sender_device_id,
        recipientUserId: stub.recipient_user_id,
      }
    },

    acknowledgeCapsules(ids: string[], userId: string, emailRoutes: readonly string[] = []): number {
      const d = ensureDb()
      if (ids.length === 0) return 0
      const now = new Date().toISOString()
      const allowedRecipients = [userId, ...emailRoutes]
      const inList = allowedRecipients.map(() => '?').join(', ')
      // At the ACK the capsule and its content are deleted. If the receiver's ingest ack was not
      // forwarded yet, a stub with the fields needed to forward it stays (at most one hour).
      const sel = d.prepare(
        `SELECT id, handshake_id, sender_user_id, recipient_user_id, capsule_json, ingest_ack_forwarded
         FROM coordination_capsules WHERE id = ? AND recipient_user_id IN (${inList})`,
      )
      const stub = d.prepare(
        `INSERT OR REPLACE INTO coordination_ingest_ack_routes
           (capsule_id, handshake_id, sender_user_id, sender_device_id, recipient_user_id, acknowledged_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      const del = d.prepare(`DELETE FROM coordination_capsules WHERE id = ?`)
      const ack = d.transaction((list: string[]): number => {
        let n = 0
        for (const id of list) {
          const row = sel.get(id, ...allowedRecipients) as
            | {
                id: string
                handshake_id: string
                sender_user_id: string
                recipient_user_id: string
                capsule_json: string
                ingest_ack_forwarded: number
              }
            | undefined
          if (!row) continue
          if (!row.ingest_ack_forwarded) {
            stub.run(row.id, row.handshake_id, row.sender_user_id, senderDeviceIdOf(row.capsule_json), row.recipient_user_id, now)
          }
          del.run(row.id)
          n++
        }
        return n
      })
      const acknowledged = ack(ids)
      const unauthorized = ids.length - acknowledged
      if (unauthorized > 0) {
        console.warn('[Coordination] ACK_UNAUTHORIZED', { user_id: userId, capsule_count: ids.length, unauthorized })
      }
      return acknowledged
    },

    markIngestAckForwarded(id: string): void {
      const d = ensureDb()
      d.transaction(() => {
        d.prepare(`UPDATE coordination_capsules SET ingest_ack_forwarded = 1 WHERE id = ?`).run(id)
        d.prepare(`DELETE FROM coordination_ingest_ack_routes WHERE capsule_id = ?`).run(id)
      })()
    },

    countPending(): number {
      const d = ensureDb()
      const row = d.prepare(
        `SELECT COUNT(*) as cnt FROM coordination_capsules WHERE acknowledged_at IS NULL AND expires_at > ?`,
      ).get(new Date().toISOString()) as { cnt: number }
      return row?.cnt ?? 0
    },

    countPendingForRecipient(recipientUserId: string): number {
      const d = ensureDb()
      const row = d.prepare(
        `SELECT COUNT(*) as cnt FROM coordination_capsules
         WHERE recipient_user_id = ? AND acknowledged_at IS NULL AND expires_at > ?`,
      ).get(recipientUserId, new Date().toISOString()) as { cnt: number }
      return row?.cnt ?? 0
    },

    getPendingDeviceAggregateForUser(userId: string): Array<{ recipient_device_id: string | null; count: number }> {
      const d = ensureDb()
      const now = new Date().toISOString()
      return d
        .prepare(
          `SELECT recipient_device_id, COUNT(*) as count FROM coordination_capsules
           WHERE recipient_user_id = ? AND acknowledged_at IS NULL AND expires_at > ?
           GROUP BY recipient_device_id`,
        )
        .all(userId, now) as Array<{ recipient_device_id: string | null; count: number }>
    },

    cleanupExpired(): number {
      const d = ensureDb()
      const now = new Date().toISOString()
      const r = d.prepare(`DELETE FROM coordination_capsules WHERE expires_at < ?`).run(now)
      return r.changes
    },

    cleanupAcknowledged(): number {
      const d = ensureDb()
      // Stubs of acknowledged capsules whose ingest ack was never forwarded: one hour after the ACK.
      const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString()
      const r = d.prepare(`DELETE FROM coordination_ingest_ack_routes WHERE acknowledged_at < ?`).run(cutoff)
      return r.changes
    },

    cleanupClosedInvitations(): number {
      const d = ensureDb()
      const cutoff = new Date(Date.now() - CLOSED_INVITATION_KEEP_SECONDS * 1000).toISOString()
      const tx = d.transaction((): number => {
        const rows = d
          .prepare(
            `SELECT handshake_id FROM coordination_handshake_registry
              WHERE invitation_expires_at < ?
                AND (initiator_user_id LIKE 'efp%:%' OR acceptor_user_id LIKE 'efp%:%')`,
          )
          .all(cutoff) as Array<{ handshake_id: string }>
        for (const r of rows) closeHandshakeIn(d, r.handshake_id, 'invitation_expired')
        return rows.length
      })
      return tx()
    },

    closeHandshake(handshakeId: string, reason: ClosedReason): void {
      const d = ensureDb()
      d.transaction(() => closeHandshakeIn(d, handshakeId, reason))()
    },

    getHandshakeClosure(handshakeId: string): { reason: ClosedReason } | null {
      const row = ensureDb()
        .prepare(`SELECT reason FROM coordination_handshake_closed WHERE id_hash = ?`)
        .get(closedHandshakeKey(handshakeId)) as { reason: ClosedReason } | undefined
      return row ?? null
    },

    cleanupRetention(): number {
      const d = ensureDb()
      // Quota months before last month are removed (same month key as currentMonthKey: local time).
      const now = new Date()
      const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1)
      const keepFrom = `${lastMonth.getFullYear()}-${String(lastMonth.getMonth() + 1).padStart(2, '0')}`
      let n = d.prepare(`DELETE FROM coordination_monthly_quota WHERE month_key < ?`).run(keepFrom).changes
      n += d
        .prepare(
          `DELETE FROM coordination_handshake_health_reports
           WHERE handshake_id NOT IN (SELECT handshake_id FROM coordination_handshake_registry)`,
        )
        .run().changes
      // Closed handshake ids are refused for CLOSED_HANDSHAKE_KEEP_SECONDS.
      const closedCutoff = new Date(Date.now() - CLOSED_HANDSHAKE_KEEP_SECONDS * 1000).toISOString()
      n += d.prepare(`DELETE FROM coordination_handshake_closed WHERE closed_at < ?`).run(closedCutoff).changes
      return n
    },

    upsertHandshakeHealthReport(
      handshakeId: string,
      reporterDeviceId: string,
      reporterUserId: string,
      healthTier: string,
      reason: string | null,
      endpointKind: string | null,
    ): void {
      const d = ensureDb()
      const now = new Date().toISOString()
      d.prepare(
        `INSERT INTO coordination_handshake_health_reports (
           handshake_id, reporter_device_id, reporter_user_id,
           health_tier, reason, endpoint_kind, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(handshake_id, reporter_device_id) DO UPDATE SET
           reporter_user_id = excluded.reporter_user_id,
           health_tier = excluded.health_tier,
           reason = excluded.reason,
           endpoint_kind = excluded.endpoint_kind,
           updated_at = excluded.updated_at`,
      ).run(
        handshakeId,
        reporterDeviceId,
        reporterUserId,
        healthTier,
        reason,
        endpointKind,
        now,
      )
    },

    getHandshakeHealthReport(handshakeId: string, reporterDeviceId: string) {
      const d = ensureDb()
      const row = d
        .prepare(
          `SELECT handshake_id, reporter_device_id, reporter_user_id,
                  health_tier, reason, endpoint_kind, updated_at
           FROM coordination_handshake_health_reports
           WHERE handshake_id = ? AND reporter_device_id = ?`,
        )
        .get(handshakeId, reporterDeviceId) as
        | {
            handshake_id: string
            reporter_device_id: string
            reporter_user_id: string
            health_tier: string
            reason: string | null
            endpoint_kind: string | null
            updated_at: string
          }
        | undefined
      return row ?? null
    },

    getDb(): RelayDatabase {
      return ensureDb()
    },
  }
}
