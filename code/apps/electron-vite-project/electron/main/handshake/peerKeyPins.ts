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
 * The peer KEM pin also fills peer_x25519_public_key_b64 and peer_mlkem768_public_key_b64 (the
 * same two public keys, standard base64). Since v4 these keys reach this side only as the core's
 * kem_keys: the flat sender_x25519_public_key_b64 / sender_mlkem768_public_key_b64 fields are not
 * on the wire. Everything that asks "does this handshake have the peer's keys" (the ACTIVE gate,
 * the composer's recipient list, the internal sandbox list) reads those two columns, so they are
 * written wherever the KEM pin is written, never apart from it.
 *
 * Columns are added idempotently on every open (migrateHandshakeTables), not by a versioned
 * migration, because the ledger handle is frozen at schema v74 while it is the active DB.
 */
import { decodeKemPublicKeys, type KemPublicKeysJson, type SignerPublicKeysJson } from '@repo/wr-crypto'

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

/** The peer's X25519 and ML-KEM-768 public keys, standard base64, as the two row columns hold them. */
export interface PeerKeyColumns {
  peer_x25519_public_key_b64: string
  peer_mlkem768_public_key_b64: string
}

/** Row columns from a KEM key set (base64url JSON). Throws on a malformed set (sizes are checked). */
export function peerKeyColumnsFromKem(k: KemPublicKeysJson): PeerKeyColumns {
  const keys = decodeKemPublicKeys(k)
  return {
    peer_x25519_public_key_b64: Buffer.from(keys.x25519).toString('base64'),
    peer_mlkem768_public_key_b64: Buffer.from(keys.mlkem768).toString('base64'),
  }
}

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
  const cols = peerKeyColumnsFromKem(k.kem_keys)
  const res = db
    .prepare(
      `UPDATE handshakes SET peer_sig_kid = ?, peer_sig_keys = ?, peer_kem_kid = ?, peer_kem_keys = ?,
         peer_x25519_public_key_b64 = ?, peer_mlkem768_public_key_b64 = ?
       WHERE handshake_id = ? AND peer_sig_kid IS NULL`,
    )
    .run(
      k.sig_kid,
      JSON.stringify(k.sig_keys),
      k.kem_kid,
      JSON.stringify(k.kem_keys),
      cols.peer_x25519_public_key_b64,
      cols.peer_mlkem768_public_key_b64,
      handshakeId,
    ) as { changes: number }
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
  const cols = peerKeyColumnsFromKem(k.kem_keys)
  db.prepare(
    `UPDATE handshakes SET peer_kem_kid = ?, peer_kem_keys = ?, peer_x25519_public_key_b64 = ?, peer_mlkem768_public_key_b64 = ?
     WHERE handshake_id = ? AND peer_sig_kid IS NOT NULL`,
  ).run(k.kem_kid, JSON.stringify(k.kem_keys), cols.peer_x25519_public_key_b64, cols.peer_mlkem768_public_key_b64, handshakeId)
}

/**
 * Rows pinned before the pin filled the two key columns (handshakes formed from v4 until this fix)
 * get them from their pinned KEM set: the verified keys the peer published, nothing new. Only empty
 * columns are filled. Idempotent; runs on every open (migrateHandshakeTables).
 */
export function backfillPeerKeyColumnsFromPins(db: any): { filled: number; failed: number } {
  let rows: Array<{ handshake_id: string; peer_kem_keys: string }>
  try {
    rows = db
      .prepare(
        `SELECT handshake_id, peer_kem_keys FROM handshakes
         WHERE peer_kem_keys IS NOT NULL AND peer_kem_keys <> ''
           AND (peer_x25519_public_key_b64 IS NULL OR peer_x25519_public_key_b64 = ''
             OR peer_mlkem768_public_key_b64 IS NULL OR peer_mlkem768_public_key_b64 = '')`,
      )
      .all() as Array<{ handshake_id: string; peer_kem_keys: string }>
  } catch {
    return { filled: 0, failed: 0 }
  }
  let filled = 0
  let failed = 0
  const update = db.prepare(
    `UPDATE handshakes SET
       peer_x25519_public_key_b64 = CASE WHEN peer_x25519_public_key_b64 IS NULL OR peer_x25519_public_key_b64 = '' THEN ? ELSE peer_x25519_public_key_b64 END,
       peer_mlkem768_public_key_b64 = CASE WHEN peer_mlkem768_public_key_b64 IS NULL OR peer_mlkem768_public_key_b64 = '' THEN ? ELSE peer_mlkem768_public_key_b64 END
     WHERE handshake_id = ?`,
  )
  for (const r of rows) {
    const kem = parse<KemPublicKeysJson>(r.peer_kem_keys)
    try {
      if (!kem) throw new Error('unreadable KEM pin')
      const cols = peerKeyColumnsFromKem(kem)
      update.run(cols.peer_x25519_public_key_b64, cols.peer_mlkem768_public_key_b64, r.handshake_id)
      filled++
    } catch (e: any) {
      failed++
      console.error('[HANDSHAKE DB] peer key columns: KEM pin unreadable, handshake must be re-established', {
        handshake_id: r.handshake_id,
        error: e?.message ?? String(e),
      })
    }
  }
  if (filled > 0 || failed > 0) console.log('[HANDSHAKE DB] peer key columns filled from KEM pins:', { filled, failed })
  return { filled, failed }
}
