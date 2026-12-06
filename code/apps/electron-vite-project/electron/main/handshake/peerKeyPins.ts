/**
 * Handshake v4 key pins on the handshakes row (design 4.2).
 *
 *   peer_sig_kid / peer_sig_keys   the peer's signer key set, from its verified initiate or accept
 *   peer_kem_kid / peer_kem_keys   the peer's KEM key set, same source (re-pinned on a KEM rotation)
 *   local_sig_kid / local_kem_kid  this side's published kids (the seeds stay in handshake_key_store)
 *   initiate_core_hash             initiator: hash of the initiate it sent; acceptor: of the one it accepted
 *
 * The peer signer pin is write-once: pinPeerKeys only fills an empty pin. A later key change is a
 * rotation (refresh with next_sig_keys + sig_next), applied by rotatePeerSigKeys under the old pin.
 *
 * Columns are added idempotently on every open (migrateHandshakeTables), not by a versioned
 * migration, because the ledger handle is frozen at schema v74 while it is the active DB.
 */
import type { KemPublicKeysJson, SignerPublicKeysJson } from '@repo/wr-crypto'

const PIN_COLUMNS = [
  'peer_sig_kid',
  'peer_sig_keys',
  'peer_kem_kid',
  'peer_kem_keys',
  'local_sig_kid',
  'local_kem_kid',
  'initiate_core_hash',
] as const

export function ensurePeerKeyPinSchema(db: any): void {
  let cols: Set<string>
  try {
    const rows = db.prepare('PRAGMA table_info(handshakes)').all() as Array<{ name: string }>
    if (!Array.isArray(rows) || rows.length === 0) return
    cols = new Set(rows.map((r) => r.name))
  } catch {
    return
  }
  for (const c of PIN_COLUMNS) {
    if (cols.has(c)) continue
    try {
      db.prepare(`ALTER TABLE handshakes ADD COLUMN ${c} TEXT`).run()
    } catch (e: any) {
      if (!String(e?.message ?? '').includes('duplicate column')) throw e
    }
  }
}

export interface HandshakePins {
  peer_sig_kid: string | null
  peer_sig_keys: SignerPublicKeysJson | null
  peer_kem_kid: string | null
  peer_kem_keys: KemPublicKeysJson | null
  local_sig_kid: string | null
  local_kem_kid: string | null
  initiate_core_hash: string | null
}

function parse<T>(text: unknown): T | null {
  if (typeof text !== 'string' || !text) return null
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

export function getHandshakePins(db: any, handshakeId: string): HandshakePins | null {
  ensurePeerKeyPinSchema(db)
  const row = db
    .prepare(`SELECT ${PIN_COLUMNS.join(', ')} FROM handshakes WHERE handshake_id = ?`)
    .get(handshakeId) as Record<string, string | null> | undefined
  if (!row) return null
  return {
    peer_sig_kid: row.peer_sig_kid ?? null,
    peer_sig_keys: parse<SignerPublicKeysJson>(row.peer_sig_keys),
    peer_kem_kid: row.peer_kem_kid ?? null,
    peer_kem_keys: parse<KemPublicKeysJson>(row.peer_kem_keys),
    local_sig_kid: row.local_sig_kid ?? null,
    local_kem_kid: row.local_kem_kid ?? null,
    initiate_core_hash: row.initiate_core_hash ?? null,
  }
}

/**
 * Records this side's published kids (a given value replaces the stored one) and the initiate hash
 * (initiator: the initiate it sent; acceptor: the one it accepted; first value wins).
 */
export function setHandshakeV4Local(
  db: any,
  handshakeId: string,
  v: { local_sig_kid?: string; local_kem_kid?: string; initiate_core_hash?: string | null },
): void {
  ensurePeerKeyPinSchema(db)
  db.prepare(
    `UPDATE handshakes SET local_sig_kid = COALESCE(?, local_sig_kid), local_kem_kid = COALESCE(?, local_kem_kid),
       initiate_core_hash = COALESCE(initiate_core_hash, ?)
     WHERE handshake_id = ?`,
  ).run(v.local_sig_kid ?? null, v.local_kem_kid ?? null, v.initiate_core_hash ?? null, handshakeId)
}

export type PinResult = 'pinned' | 'same' | 'conflict' | 'no_row'

/**
 * Pin the peer's key sets from a verified initiate or accept. Fills an empty pin only; an existing
 * pin with the same signer kid is 'same', a different one is 'conflict' (nothing written).
 */
export function pinPeerKeys(
  db: any,
  handshakeId: string,
  k: { sig_kid: string; sig_keys: SignerPublicKeysJson; kem_kid: string; kem_keys: KemPublicKeysJson },
): PinResult {
  ensurePeerKeyPinSchema(db)
  const res = db
    .prepare(
      `UPDATE handshakes SET peer_sig_kid = ?, peer_sig_keys = ?, peer_kem_kid = ?, peer_kem_keys = ?
       WHERE handshake_id = ? AND peer_sig_kid IS NULL`,
    )
    .run(k.sig_kid, JSON.stringify(k.sig_keys), k.kem_kid, JSON.stringify(k.kem_keys), handshakeId) as { changes: number }
  if (res.changes === 1) return 'pinned'
  const cur = getHandshakePins(db, handshakeId)
  if (!cur) return 'no_row'
  return cur.peer_sig_kid === k.sig_kid && cur.peer_kem_kid === k.kem_kid ? 'same' : 'conflict'
}

/** Rotation: replace the signer pin, only if it still holds `fromKid` (the key the capsule was verified with). */
export function rotatePeerSigKeys(
  db: any,
  handshakeId: string,
  fromKid: string,
  next: { sig_kid: string; sig_keys: SignerPublicKeysJson },
): boolean {
  ensurePeerKeyPinSchema(db)
  const res = db
    .prepare('UPDATE handshakes SET peer_sig_kid = ?, peer_sig_keys = ? WHERE handshake_id = ? AND peer_sig_kid = ?')
    .run(next.sig_kid, JSON.stringify(next.sig_keys), handshakeId, fromKid) as { changes: number }
  return res.changes === 1
}

/** KEM rotation: a verified later capsule carrying kem_keys re-pins the peer's KEM set. */
export function repinPeerKemKeys(db: any, handshakeId: string, k: { kem_kid: string; kem_keys: KemPublicKeysJson }): void {
  ensurePeerKeyPinSchema(db)
  db.prepare('UPDATE handshakes SET peer_kem_kid = ?, peer_kem_keys = ? WHERE handshake_id = ? AND peer_sig_kid IS NOT NULL').run(
    k.kem_kid,
    JSON.stringify(k.kem_keys),
    handshakeId,
  )
}
