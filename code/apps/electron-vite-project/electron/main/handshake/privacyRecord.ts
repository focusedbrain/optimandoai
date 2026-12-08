/**
 * Privacy values kept with a formed handshake (privacy-fields step 5).
 *
 * When a handshake is formed from an offering that carries a privacy block, the handshakes row
 * keeps notice_version, notice_hash, terms_version, terms_hash and the time they were recorded:
 *   initiator  when its record is formed from its own signed initiate (formInitiatorRelationship)
 *   acceptor   when its record is formed from the verified initiate it consented to (enforcement)
 *
 * Read-only afterwards: the values are written only while privacy_recorded_at is NULL, and a
 * trigger aborts any UPDATE that would change them once set. An offering without a block leaves
 * all five columns NULL.
 *
 * Columns and trigger are added idempotently on every open (migrateHandshakeTables), like the v4
 * key pins, because the ledger handle is frozen at its schema version while it is the active DB.
 */
import { validatePrivacyBlock, privacyRecordValues, type PrivacyRecordValues } from './privacyBlock'

const PRIVACY_RECORD_COLUMNS = [
  'privacy_notice_version',
  'privacy_notice_hash',
  'privacy_terms_version',
  'privacy_terms_hash',
  'privacy_recorded_at',
] as const

export interface HandshakePrivacyRecord extends PrivacyRecordValues {
  recorded_at: string
}

export function ensurePrivacyRecordSchema(db: any): void {
  let cols: Set<string>
  try {
    const rows = db.prepare('PRAGMA table_info(handshakes)').all() as Array<{ name: string }>
    if (!Array.isArray(rows) || rows.length === 0) return
    cols = new Set(rows.map((r) => r.name))
  } catch {
    return
  }
  for (const c of PRIVACY_RECORD_COLUMNS) {
    if (cols.has(c)) continue
    try {
      db.prepare(`ALTER TABLE handshakes ADD COLUMN ${c} TEXT`).run()
    } catch (e: any) {
      if (!String(e?.message ?? '').includes('duplicate column')) throw e
    }
  }
  const changed = PRIVACY_RECORD_COLUMNS.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ')
  db.prepare(
    `CREATE TRIGGER IF NOT EXISTS trg_handshakes_privacy_record_readonly
       BEFORE UPDATE OF ${PRIVACY_RECORD_COLUMNS.join(', ')} ON handshakes
       WHEN OLD.privacy_recorded_at IS NOT NULL AND (${changed})
       BEGIN SELECT RAISE(ABORT, 'handshake privacy record is read-only'); END`,
  ).run()
}

/**
 * Record the four values of a signed, verified privacy block on a formed handshake. No block:
 * nothing is recorded. An invalid block throws (it cannot reach here past verification).
 * Returns true when this call wrote the values, false when there was nothing to write or they
 * were already set.
 */
export function recordHandshakePrivacy(db: any, handshakeId: string, rawBlock: unknown, now: Date = new Date()): boolean {
  const check = validatePrivacyBlock(rawBlock)
  if (!check.ok) throw new Error(`PRIVACY_BLOCK_INVALID: ${check.reason}`)
  if (!check.block) return false
  ensurePrivacyRecordSchema(db)
  const v = privacyRecordValues(check.block)
  const res = db
    .prepare(
      `UPDATE handshakes SET privacy_notice_version = ?, privacy_notice_hash = ?, privacy_terms_version = ?,
         privacy_terms_hash = ?, privacy_recorded_at = ?
       WHERE handshake_id = ? AND privacy_recorded_at IS NULL`,
    )
    .run(v.notice_version, v.notice_hash, v.terms_version, v.terms_hash, now.toISOString(), handshakeId) as { changes: number }
  return res.changes === 1
}

/** The recorded values, or null when the handshake has none. */
export function getHandshakePrivacyRecord(db: any, handshakeId: string): HandshakePrivacyRecord | null {
  ensurePrivacyRecordSchema(db)
  const row = db
    .prepare(
      `SELECT privacy_notice_version, privacy_notice_hash, privacy_terms_version, privacy_terms_hash, privacy_recorded_at
       FROM handshakes WHERE handshake_id = ?`,
    )
    .get(handshakeId) as Record<string, string | null> | undefined
  if (!row || !row.privacy_recorded_at) return null
  return {
    notice_version: row.privacy_notice_version ?? '',
    notice_hash: row.privacy_notice_hash ?? '',
    terms_version: row.privacy_terms_version ?? '',
    terms_hash: row.privacy_terms_hash ?? '',
    recorded_at: row.privacy_recorded_at,
  }
}
