/**
 * Hybrid handshake key store (WR-SIG/1 + WR-KEM/1), design section 4.1/4.2.
 *
 * Per handshake and side, main generates two key sets:
 *   - a signing set (Ed25519 + ML-DSA-65), seeds in handshake_key_store.sig_seeds
 *   - a KEM set (X25519 + ML-KEM-768),     seeds in handshake_key_store.kem_seeds
 *
 * Seeds never leave this module. Callers get public key sets and key ids, or ask this module to
 * sign for / decapsulate for a handshake. There is deliberately no function that returns a seed,
 * and nothing here is overlaid onto HandshakeRecord.
 *
 * Schema: the two columns are added idempotently on every open (ensureHybridKeyStoreSchema, called
 * from migrateHandshakeTables) instead of by a versioned migration, because handshake_key_store
 * exists on both handles and the ledger handle is frozen at schema v74 while it is the active
 * pipeline DB when the vault is locked.
 *
 * Seeds are written once. Replacing a set is a rotation (handshake v4, step 7c), not an update.
 */
import {
  b64uDecode,
  b64uEncode,
  encodeKemPublicKeys,
  encodeSignerPublicKeys,
  generateKemSeeds,
  generateSignerSeeds,
  hybridSignBody,
  kemDecapsulate,
  kemKid,
  kemPublicKeys,
  openItem,
  signObject,
  signerKid,
  signerPublicKeys,
  type HybridSignatureJson,
  type KemKeySchedule,
  type KemPublicKeysJson,
  type KemSeeds,
  type SignerPublicKeysJson,
  type SignerSeeds,
} from '@repo/wr-crypto'

/** Public half of a handshake's hybrid key sets, as published in the signed handshake core. */
export interface HandshakeHybridPublicKeys {
  sig_kid: string
  sig_keys: SignerPublicKeysJson
  kem_kid: string
  kem_keys: KemPublicKeysJson
}

export class HybridKeyStoreError extends Error {
  constructor(
    readonly code: 'NO_TABLE' | 'EXISTS' | 'MISSING' | 'CORRUPT',
    message: string,
  ) {
    super(`${code}: ${message}`)
    this.name = 'HybridKeyStoreError'
  }
}

const SEED_FORMAT_VERSION = 1

function tableColumns(db: any): Set<string> | null {
  try {
    const rows = db.prepare('PRAGMA table_info(handshake_key_store)').all() as Array<{ name: string }>
    if (!Array.isArray(rows) || rows.length === 0) return null
    return new Set(rows.map((r) => r.name))
  } catch {
    return null
  }
}

/**
 * Adds sig_seeds and kem_seeds to handshake_key_store when the table exists and lacks them.
 * Idempotent; a handle without the table (pre-v73) is left alone.
 */
export function ensureHybridKeyStoreSchema(db: any): void {
  const cols = tableColumns(db)
  if (!cols) return
  for (const column of ['sig_seeds', 'kem_seeds']) {
    if (cols.has(column)) continue
    try {
      db.prepare(`ALTER TABLE handshake_key_store ADD COLUMN ${column} TEXT`).run()
    } catch (e: any) {
      if (!String(e?.message ?? '').includes('duplicate column')) throw e
    }
  }
}

function requireSchema(db: any): void {
  ensureHybridKeyStoreSchema(db)
  const cols = tableColumns(db)
  if (!cols || !cols.has('sig_seeds') || !cols.has('kem_seeds')) {
    throw new HybridKeyStoreError('NO_TABLE', 'handshake_key_store with seed columns is not available on this handle')
  }
}

function encodeSignerSeeds(s: SignerSeeds): string {
  return JSON.stringify({ v: SEED_FORMAT_VERSION, ed25519: b64uEncode(s.ed25519), mldsa65: b64uEncode(s.mldsa65) })
}

function encodeKemSeeds(s: KemSeeds): string {
  return JSON.stringify({ v: SEED_FORMAT_VERSION, x25519: b64uEncode(s.x25519), mlkem768: b64uEncode(s.mlkem768) })
}

function decodeSignerSeeds(text: string): SignerSeeds {
  try {
    const o = JSON.parse(text)
    if (o?.v !== SEED_FORMAT_VERSION) throw new Error('version')
    return { ed25519: b64uDecode(o.ed25519, 32), mldsa65: b64uDecode(o.mldsa65, 32) }
  } catch {
    throw new HybridKeyStoreError('CORRUPT', 'stored signing seeds are unreadable')
  }
}

function decodeKemSeeds(text: string): KemSeeds {
  try {
    const o = JSON.parse(text)
    if (o?.v !== SEED_FORMAT_VERSION) throw new Error('version')
    return { x25519: b64uDecode(o.x25519, 32), mlkem768: b64uDecode(o.mlkem768, 64) }
  } catch {
    throw new HybridKeyStoreError('CORRUPT', 'stored KEM seeds are unreadable')
  }
}

function readSeedRow(db: any, handshakeId: string): { sig_seeds: string | null; kem_seeds: string | null } | null {
  requireSchema(db)
  const row = db
    .prepare('SELECT sig_seeds, kem_seeds FROM handshake_key_store WHERE handshake_id = ?')
    .get(handshakeId) as { sig_seeds: string | null; kem_seeds: string | null } | undefined
  return row ?? null
}

function publicFromSeeds(sig: SignerSeeds, kem: KemSeeds): HandshakeHybridPublicKeys {
  const sp = signerPublicKeys(sig)
  const kp = kemPublicKeys(kem)
  return { sig_kid: signerKid(sp), sig_keys: encodeSignerPublicKeys(sp), kem_kid: kemKid(kp), kem_keys: encodeKemPublicKeys(kp) }
}

/**
 * Generate and store both key sets for `handshakeId` (initiate or accept time). Write-once: throws
 * EXISTS if the handshake already has hybrid seeds. Returns the public sets to publish.
 */
export function createHandshakeHybridKeys(db: any, handshakeId: string): HandshakeHybridPublicKeys {
  if (typeof handshakeId !== 'string' || !handshakeId.trim()) throw new HybridKeyStoreError('MISSING', 'handshake id required')
  requireSchema(db)
  const sig = generateSignerSeeds()
  const kem = generateKemSeeds()
  const sigText = encodeSignerSeeds(sig)
  const kemText = encodeKemSeeds(kem)
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO handshake_key_store (handshake_id, created_at, updated_at)
       VALUES (?, datetime('now'), datetime('now'))
       ON CONFLICT(handshake_id) DO NOTHING`,
    ).run(handshakeId)
    const res = db
      .prepare(
        `UPDATE handshake_key_store
            SET sig_seeds = ?, kem_seeds = ?, updated_at = datetime('now')
          WHERE handshake_id = ? AND sig_seeds IS NULL AND kem_seeds IS NULL`,
      )
      .run(sigText, kemText, handshakeId) as { changes: number }
    if (res.changes !== 1) throw new HybridKeyStoreError('EXISTS', 'handshake already has hybrid key sets')
  })
  tx()
  return publicFromSeeds(sig, kem)
}

/** Public key sets of this side of `handshakeId`, or null when none were generated. */
export function getHandshakeHybridPublicKeys(db: any, handshakeId: string): HandshakeHybridPublicKeys | null {
  const row = readSeedRow(db, handshakeId)
  if (!row?.sig_seeds || !row.kem_seeds) return null
  return publicFromSeeds(decodeSignerSeeds(row.sig_seeds), decodeKemSeeds(row.kem_seeds))
}

function loadSignerSeeds(db: any, handshakeId: string): SignerSeeds {
  const row = readSeedRow(db, handshakeId)
  if (!row?.sig_seeds) throw new HybridKeyStoreError('MISSING', 'no signing key set for this handshake')
  return decodeSignerSeeds(row.sig_seeds)
}

function loadKemSeeds(db: any, handshakeId: string): KemSeeds {
  const row = readSeedRow(db, handshakeId)
  if (!row?.kem_seeds) throw new HybridKeyStoreError('MISSING', 'no KEM key set for this handshake')
  return decodeKemSeeds(row.kem_seeds)
}

/** Sign `obj` (WR-SIG/1, top-level sig) with this side's signing set of `handshakeId`. */
export function signObjectForHandshake<T extends Record<string, unknown>>(
  db: any,
  handshakeId: string,
  type: string,
  version: number,
  obj: T,
): T & { sig_suite: string; sig_kid: string; sig: HybridSignatureJson } {
  return signObject(type, version, obj, loadSignerSeeds(db, handshakeId))
}

/**
 * Sign a prepared body (it already carries sig_suite and this side's sig_kid) and return only the
 * `sig` member. Used for the handshake core v4, whose signature sits outside the core.
 */
export function signBodyForHandshake(
  db: any,
  handshakeId: string,
  type: string,
  version: number,
  body: Record<string, unknown>,
): HybridSignatureJson {
  return hybridSignBody(type, version, body, loadSignerSeeds(db, handshakeId))
}

/** Decapsulate a WR-KEM/1 block addressed to this side's KEM set of `handshakeId`. */
export function kemDecapsulateForHandshake(db: any, handshakeId: string, block: unknown, context: string): KemKeySchedule {
  return kemDecapsulate(block, loadKemSeeds(db, handshakeId), context)
}

/** Open a single sealed item addressed to this side's KEM set of `handshakeId`. */
export function openItemForHandshake(
  db: any,
  handshakeId: string,
  sealed: unknown,
  context: string,
  label: string,
): Promise<{ header: Record<string, unknown>; plaintext: Uint8Array }> {
  return openItem(sealed, loadKemSeeds(db, handshakeId), context, label)
}

/** Remove every key of `handshakeId` (hybrid seeds and legacy keys) with the relationship. */
export function deleteHandshakeKeys(db: any, handshakeId: string): void {
  try {
    db.prepare('DELETE FROM handshake_key_store WHERE handshake_id = ?').run(handshakeId)
  } catch (e: any) {
    if (!String(e?.message ?? '').includes('no such table')) throw e
  }
}
