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
 * H2/H3: the row also keeps, for display in the handshake detail, the full signed blocks of both
 * sides and the initiate's offering kind (write-once each, same read-only rule):
 *   privacy_offering_kind      'public_offering' | 'mutual' | 'internal' (from the initiate)
 *   privacy_initiator_block    JSON of the initiate core's block (null: none attached)
 *   privacy_acceptor_block     JSON of the accept core's block (null: none attached)
 *
 * Columns and trigger are added idempotently on every open (migrateHandshakeTables), like the v4
 * key pins, because the ledger handle is frozen at its schema version while it is the active DB.
 */
import {
  validatePrivacyBlock,
  privacyRecordValues,
  type HandshakeKindForPrivacy,
  type PrivacyBlock,
  type PrivacyRecordValues,
} from './privacyBlock'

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
  for (const c of PRIVACY_BLOCK_COLUMNS) {
    if (!cols.has(c)) {
      try {
        db.prepare(`ALTER TABLE handshakes ADD COLUMN ${c} TEXT`).run()
      } catch (e: any) {
        if (!String(e?.message ?? '').includes('duplicate column')) throw e
      }
    }
    db.prepare(
      `CREATE TRIGGER IF NOT EXISTS trg_handshakes_${c}_readonly
         BEFORE UPDATE OF ${c} ON handshakes
         WHEN OLD.${c} IS NOT NULL AND NEW.${c} IS NOT OLD.${c}
         BEGIN SELECT RAISE(ABORT, 'handshake privacy record is read-only'); END`,
    ).run()
  }
}

const PRIVACY_BLOCK_COLUMNS = ['privacy_offering_kind', 'privacy_initiator_block', 'privacy_acceptor_block'] as const

const KINDS: readonly HandshakeKindForPrivacy[] = ['public_offering', 'mutual', 'internal']

/**
 * H2/H3: keep the signed blocks for display. Each value is written once (only while NULL); a
 * missing block is stored as nothing. Blocks must already have passed verification; an invalid
 * one throws.
 */
export function recordHandshakePrivacyBlocks(
  db: any,
  handshakeId: string,
  values: { offering_kind?: HandshakeKindForPrivacy; initiator_block?: unknown; acceptor_block?: unknown },
): void {
  ensurePrivacyRecordSchema(db)
  if (values.offering_kind !== undefined) {
    if (!KINDS.includes(values.offering_kind)) throw new Error(`PRIVACY_KIND_INVALID: ${String(values.offering_kind)}`)
    db.prepare(`UPDATE handshakes SET privacy_offering_kind = ? WHERE handshake_id = ? AND privacy_offering_kind IS NULL`)
      .run(values.offering_kind, handshakeId)
  }
  for (const [col, raw] of [
    ['privacy_initiator_block', values.initiator_block],
    ['privacy_acceptor_block', values.acceptor_block],
  ] as const) {
    if (raw === undefined || raw === null) continue
    const check = validatePrivacyBlock(raw)
    if (!check.ok) throw new Error(`PRIVACY_BLOCK_INVALID: ${check.reason}`)
    if (!check.block) continue
    db.prepare(`UPDATE handshakes SET ${col} = ? WHERE handshake_id = ? AND ${col} IS NULL`)
      .run(JSON.stringify(check.block), handshakeId)
  }
}

export interface HandshakePrivacyBlocks {
  offering_kind: HandshakeKindForPrivacy | null
  initiator: PrivacyBlock | null
  acceptor: PrivacyBlock | null
}

function parseStoredBlock(text: unknown): PrivacyBlock | null {
  if (typeof text !== 'string' || !text) return null
  try {
    const check = validatePrivacyBlock(JSON.parse(text))
    return check.ok ? check.block : null
  } catch {
    return null
  }
}

/** The kept blocks of both sides (H3), or nulls. */
export function getHandshakePrivacyBlocks(db: any, handshakeId: string): HandshakePrivacyBlocks {
  ensurePrivacyRecordSchema(db)
  const row = db
    .prepare(`SELECT privacy_offering_kind, privacy_initiator_block, privacy_acceptor_block FROM handshakes WHERE handshake_id = ?`)
    .get(handshakeId) as Record<string, unknown> | undefined
  const kind = row?.privacy_offering_kind
  return {
    offering_kind: KINDS.includes(kind as HandshakeKindForPrivacy) ? (kind as HandshakeKindForPrivacy) : null,
    initiator: parseStoredBlock(row?.privacy_initiator_block),
    acceptor: parseStoredBlock(row?.privacy_acceptor_block),
  }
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
