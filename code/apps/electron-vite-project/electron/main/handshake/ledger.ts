/**
 * Handshake Ledger — the append-only evidence / receipt store (Tier-L chain
 * home, Phase 5 / Q10) plus, transitionally, the Tier-1 handshake pipeline DB.
 *
 * ROLE (post Phase-5 repurposing):
 *  - PRIMARY: home of the hash-chained evidence store (`wr_evidence_chain`,
 *    see `evidenceChain.ts`) — PoAC / PoAE / BER records, per-contract chains
 *    with explicit genesis records [IX.19.1, X.10.1]. Evidence writers are
 *    the only writers permitted on NEW ledger tables; the schema is frozen at
 *    handshake-migration v74 (Phase 3) and swept of key material.
 *  - TRANSITIONAL: the ledger still carries the frozen ≤v74 handshake tables
 *    so the handshake pipeline can run while the vault is locked. Contract +
 *    runtime state (wr_handshake_core / wr_handshake_runtime, v75+) lives in
 *    the VAULT DB only — those tables are never applied here. Migrating the
 *    remaining pipeline usage off this handle is tracked follow-up work; no
 *    new non-evidence writers may be added.
 *
 * Historical note: the pre-Phase-3 header claimed this DB stored "only
 * hashes, identifiers, and cryptographic commitments". That was not true — it
 * received the full handshake migration chain, including private-key columns.
 * The Phase-3 freeze + sweep (`ledgerHygiene.ts`) removed key material and
 * undocumented tables; the claim above describes the actual current state.
 *
 * Lifecycle:
 *   - Opens when the SSO session becomes available (user logs in)
 *   - Stays open across vault lock/unlock cycles
 *   - Closes on SSO logout (key discarded from memory)
 *
 * Protection model:
 *   - Encrypted at rest (db/sqlite.ts: SQLCipher v4 scheme, raw 256-bit key) with a random DEK
 *     per account, wrapped by OS secure storage (safeStorage) in
 *     `handshake-ledger.<account>.key` next to the DB. The account part is a hash of the stable
 *     session token; the token itself is not key material any more (it is derived from
 *     non-secret identifiers and could be guessed).
 *   - The outer seal key for sealed inbox rows is derived from the DEK.
 *   - Secure storage unavailable (or Linux basic_text) => ledger unavailable (fail closed).
 */

import { dirname, join } from 'path'
import { existsSync, mkdirSync } from 'fs'
import { homedir } from 'os'
import { createHash } from 'crypto'
import { migrateHandshakeTables, LEDGER_SCHEMA_FREEZE_VERSION } from './db'
import { sweepLedgerForFreeze, assertLedgerHygiene } from './ledgerHygiene'
import { ensureEvidenceSchema } from './evidenceChain'
import { bindKeyProvider, unbindKeyProvider } from '../sealed-storage/index'
import { deriveLedgerSealKey } from '../sealed-storage/ledgerSealKey'
import { EncryptedDbError, isPlaintextSqliteFile, openEncrypted, setAsideDb } from '../db/sqlite'
import { createWrappedKey, loadWrappedKey } from '../db/wrappedKey'
import { applyPendingP2pConfig } from '../p2p/pendingP2pConfig'

// ── DEK file ──────────────────────────────────────────────────────────────────

/** Path of the wrapped ledger DEK for one account (stable session token). */
export function getLedgerKeyPath(sessionToken: string): string {
  const account = createHash('sha256').update(`wr-ledger-key-file|${sessionToken}`).digest('hex').slice(0, 16)
  return join(dirname(getLedgerPath()), `handshake-ledger.${account}.key`)
}

// ── DB path ───────────────────────────────────────────────────────────────────

function getLedgerPath(): string {
  const dir = join(homedir(), '.opengiraffe', 'electron-data')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return join(dir, 'handshake-ledger.db')
}

// ── Schema ────────────────────────────────────────────────────────────────────

const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS ledger_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,

  // ledger_handshakes: lightweight summary table for ledger-native queries.
  // The full handshake state is managed by the vault-schema tables
  // (handshakes, context_blocks, etc.) which migrateHandshakeTables() applies
  // to this DB so the handshake pipeline can run without vault access.
  `CREATE TABLE IF NOT EXISTS ledger_handshakes (
    handshake_id       TEXT PRIMARY KEY,
    relationship_id    TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending','accepted','established','rejected','expired','revoked')),
    capsule_type       TEXT NOT NULL,
    sender_id          TEXT NOT NULL,
    sender_email       TEXT,
    receiver_id        TEXT,
    receiver_email     TEXT,
    local_role         TEXT NOT NULL CHECK (local_role IN ('initiator','acceptor')),
    sharing_mode       TEXT CHECK (sharing_mode IN ('receive-only','reciprocal')),
    capsule_hash       TEXT NOT NULL,
    context_hash       TEXT,
    context_commitment TEXT,
    nonce              TEXT,
    policy_hash        TEXT,
    policy_version     TEXT,
    tier_signals       TEXT,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_lhs_relationship ON ledger_handshakes(relationship_id)`,
  `CREATE INDEX IF NOT EXISTS idx_lhs_status ON ledger_handshakes(status)`,
  `CREATE INDEX IF NOT EXISTS idx_lhs_sender ON ledger_handshakes(sender_id)`,

  `CREATE TABLE IF NOT EXISTS ledger_context_blocks (
    block_id      TEXT NOT NULL,
    handshake_id  TEXT NOT NULL,
    block_hash    TEXT NOT NULL,
    block_type    TEXT NOT NULL,
    scope_id      TEXT,
    created_at    TEXT NOT NULL,
    PRIMARY KEY (block_id, handshake_id)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_lcb_handshake ON ledger_context_blocks(handshake_id)`,

  `CREATE TABLE IF NOT EXISTS ledger_schema_migrations (
    version     INTEGER PRIMARY KEY,
    applied_at  TEXT NOT NULL,
    description TEXT NOT NULL
  )`,
]

function applySchema(db: any): void {
  for (const sql of SCHEMA_SQL) {
    try {
      db.prepare(sql).run()
    } catch (err: any) {
      if (!err?.message?.includes('already exists') && !err?.message?.includes('duplicate')) {
        console.warn('[LEDGER] Schema statement warning:', err?.message)
      }
    }
  }
  // Phase 5 (Q10): the Tier-L evidence chain is ledger-native schema —
  // applied here, never through the (frozen) handshake migration chain.
  try {
    ensureEvidenceSchema(db)
  } catch (err: any) {
    console.warn('[LEDGER] Evidence schema warning:', err?.message)
  }
  // Record schema version
  db.prepare(
    `INSERT OR IGNORE INTO ledger_meta (key, value) VALUES ('schema_version', '1')`
  ).run()
}

// ── Singleton ─────────────────────────────────────────────────────────────────

let _ledgerDb: any = null
let _ledgerSessionId: string | null = null

/**
 * Open the handshake ledger, keyed to the given SSO session token.
 * If the ledger is already open for the same session, returns the existing instance.
 * If the session has changed, closes the old DB and reopens with the new key.
 */
export async function openLedger(sessionToken: string): Promise<any> {
  // Already open for this session — reuse
  if (_ledgerDb && _ledgerSessionId === sessionToken) {
    return _ledgerDb
  }

  // Session changed or first open — close old connection
  closeLedger()

  const dbPath = getLedgerPath()
  const keyPath = getLedgerKeyPath(sessionToken)

  let key: Buffer
  let db: any
  try {
    const existing = loadWrappedKey(keyPath)
    if (existing) {
      key = existing
    } else {
      if (existsSync(dbPath)) {
        if (!isPlaintextSqliteFile(dbPath)) {
          // Encrypted under another account's key (or this account's key file is gone).
          // Preserve the file; the ledger is unavailable for this account.
          console.error(`[LEDGER] Ledger file exists but this account has no key for it. Ledger file preserved. Path: ${dbPath}`)
          return null
        }
        setAsideDb(dbPath, 'plaintext')
      }
      key = createWrappedKey(keyPath)
      console.log('[LEDGER] Generated a new safeStorage-wrapped ledger key')
    }
    try {
      db = openEncrypted(dbPath, key, { cacheSizeKiB: 4000 })
    } catch (e: any) {
      if (!(e instanceof EncryptedDbError) || e.code !== 'PLAINTEXT_FILE') throw e
      setAsideDb(dbPath, 'plaintext')
      db = openEncrypted(dbPath, key, { cacheSizeKiB: 4000 })
    }
  } catch (verifyErr: any) {
    // Key verification failed — preserve the file so no data is lost.
    // Callers receive null and surface "ledger unavailable" to the user.
    // Use resetLedger() explicitly (via a future recovery UI) if the file
    // must be discarded after manual confirmation.
    const safeMsg = typeof verifyErr?.message === 'string'
      ? verifyErr.message.replace(/x'[0-9a-fA-F]+'/g, '<key_redacted>')
      : 'unknown error'
    console.error(
      `[LEDGER] Failed to open ledger (wrong key, unusable secure storage or unreadable key file). ` +
      `Ledger file preserved. Error: ${safeMsg} Path: ${dbPath}`,
    )
    return null
  }

  applySchema(db)

  // Apply the vault-schema handshake tables so processHandshakeCapsule can
  // run against the ledger DB without vault access — FROZEN at v74 (Phase 3,
  // G5): the core-store split (v75+) and everything after never lands on the
  // ledger handle. Its repurposing as the Tier-L evidence home is Phase 5.
  // The freeze is persisted as ledger_meta data so LAZY migration calls that
  // receive this handle elsewhere (ingestion IPC) respect it too.
  try {
    db.prepare(`INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('wr_schema_freeze', ?)`).run(
      String(LEDGER_SCHEMA_FREEZE_VERSION),
    )
    migrateHandshakeTables(db, { freezeAtVersion: LEDGER_SCHEMA_FREEZE_VERSION })
  } catch (err: any) {
    console.warn('[LEDGER] Handshake schema migration warning:', err?.message)
  }

  // One-time (idempotent) hygiene sweep under the freeze: key material off
  // relationship rows, undocumented tables copied out to a sidecar and
  // dropped, then assert documented-tables-only + integrity.
  try {
    // Copy-out goes into ledger_meta inside the encrypted DB, never to a plaintext sidecar file.
    const sweep = sweepLedgerForFreeze(db, { dumpIntoMeta: true })
    if (sweep.keyRowsSwept > 0 || sweep.undocumentedTablesRemoved.length > 0 || sweep.errors.length > 0) {
      console.log('[LEDGER] Freeze sweep:', {
        key_rows_swept: sweep.keyRowsSwept,
        undocumented_removed: sweep.undocumentedTablesRemoved,
        sidecar: sweep.sidecarPath,
        errors: sweep.errors,
      })
    }
    const hygiene = assertLedgerHygiene(db)
    if (!hygiene.ok) {
      console.warn('[LEDGER] Hygiene assertion failed:', hygiene)
    }
  } catch (err: any) {
    console.warn('[LEDGER] Freeze sweep warning:', err?.message)
  }

  // Relay settings left by the dev session tooling (cannot write the encrypted DB itself).
  try {
    applyPendingP2pConfig(db, dirname(dbPath))
  } catch (err: any) {
    console.warn('[LEDGER] Pending relay settings warning:', err?.message)
  }

  // Drain any WAL left by the previous session so reads stay fast.
  // PASSIVE: copies WAL frames that have no readers blocking them; safe to ignore errors.
  try { db.pragma('wal_checkpoint(PASSIVE)') } catch { /* ignore — non-critical */ }

  _ledgerDb = db
  _ledgerSessionId = sessionToken
  console.log('[LEDGER] Handshake ledger opened')

  // Bind the outer (ledger) seal key provider. The seal key is derived from the ledger DEK
  // (random, safeStorage-wrapped) with its own info string, so it is independent of the DB key
  // and not guessable from account identifiers.
  // Fresh derivation per getKey() — computeSeal/sealedQuery zeroize working key copies only.
  const sealSource = Buffer.from(key)
  key.fill(0)
  bindKeyProvider(() => deriveLedgerSealKey(sealSource), 'outer')
  console.log('[SEAL] ledger seal key bound')

  return db
}

/**
 * Close the ledger and discard the session key from memory.
 * Must be called on SSO logout so the next `openLedger` uses the new account key;
 * `handshakeAccountIsolation` also filters rows, but a stale open DB + old session
 * must never occur across account switches.
 */
export function closeLedger(): void {
  if (_ledgerDb) {
    try { _ledgerDb.close() } catch { /* ignore */ }
    _ledgerDb = null
    _ledgerSessionId = null
    unbindKeyProvider('outer')
    console.log('[SEAL] ledger seal key unbound')
    console.log('[LEDGER] Handshake ledger closed (session key discarded)')
  }
}

/**
 * Explicit recovery path. Wire to UI in a later prompt. Do not call from automatic flows.
 *
 * Deletes the ledger file at `dbPath` so a subsequent `openLedger` call can create a
 * fresh database. Closes any open connection first. Returns `{ ok: true }` on success or
 * `{ ok: false; error: string }` if the file could not be removed.
 */
export async function resetLedger(
  dbPath: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  closeLedger()
  try {
    const { unlinkSync } = await import('fs')
    unlinkSync(dbPath)
    return { ok: true }
  } catch (err: any) {
    const msg = typeof err?.message === 'string' ? err.message : String(err)
    console.error(`[LEDGER] resetLedger failed to delete ${dbPath}: ${msg}`)
    return { ok: false, error: msg }
  }
}

/**
 * Return the open ledger DB, or null if not available.
 * Does NOT throw — callers must check the return value.
 */
export function getLedgerDb(): any {
  return _ledgerDb ?? null
}

/**
 * Build a stable session token from SSO claims.
 * Uses a hash of the user ID + issuer so the token itself isn't stored.
 */
export function buildLedgerSessionToken(wrdesk_user_id: string, iss: string): string {
  return createHash('sha256')
    .update(`${wrdesk_user_id}:${iss}:beap-ledger`)
    .digest('hex')
}

// ── CRUD helpers ──────────────────────────────────────────────────────────────

export interface LedgerHandshake {
  handshake_id: string
  relationship_id: string
  status: 'pending' | 'accepted' | 'established' | 'rejected' | 'expired' | 'revoked'
  capsule_type: string
  sender_id: string
  sender_email: string | null
  receiver_id: string | null
  receiver_email: string | null
  local_role: 'initiator' | 'acceptor'
  sharing_mode: 'receive-only' | 'reciprocal' | null
  capsule_hash: string
  context_hash: string | null
  context_commitment: string | null
  nonce: string | null
  policy_hash: string | null
  policy_version: string | null
  tier_signals: string | null
  created_at: string
  updated_at: string
}

export interface LedgerContextBlock {
  block_id: string
  handshake_id: string
  block_hash: string
  block_type: string
  scope_id: string | null
  created_at: string
}

export function insertLedgerHandshake(db: any, hs: LedgerHandshake): void {
  db.prepare(`
    INSERT OR IGNORE INTO ledger_handshakes (
      handshake_id, relationship_id, status, capsule_type,
      sender_id, sender_email, receiver_id, receiver_email,
      local_role, sharing_mode,
      capsule_hash, context_hash, context_commitment, nonce,
      policy_hash, policy_version, tier_signals,
      created_at, updated_at
    ) VALUES (
      @handshake_id, @relationship_id, @status, @capsule_type,
      @sender_id, @sender_email, @receiver_id, @receiver_email,
      @local_role, @sharing_mode,
      @capsule_hash, @context_hash, @context_commitment, @nonce,
      @policy_hash, @policy_version, @tier_signals,
      @created_at, @updated_at
    )
  `).run(hs)
}

export function updateLedgerHandshakeStatus(
  db: any,
  handshakeId: string,
  status: LedgerHandshake['status'],
  extra?: Partial<Pick<LedgerHandshake, 'sharing_mode' | 'receiver_id' | 'receiver_email'>>,
): void {
  const now = new Date().toISOString()
  if (extra && Object.keys(extra).length > 0) {
    const fields = Object.keys(extra).map(k => `${k} = @${k}`).join(', ')
    db.prepare(
      `UPDATE ledger_handshakes SET status = @status, updated_at = @now, ${fields}
       WHERE handshake_id = @handshake_id`
    ).run({ status, now, handshake_id: handshakeId, ...extra })
  } else {
    db.prepare(
      `UPDATE ledger_handshakes SET status = @status, updated_at = @now
       WHERE handshake_id = @handshake_id`
    ).run({ status, now, handshake_id: handshakeId })
  }
}

export function getLedgerHandshake(db: any, handshakeId: string): LedgerHandshake | null {
  return db.prepare('SELECT * FROM ledger_handshakes WHERE handshake_id = ?').get(handshakeId) ?? null
}

export function listLedgerHandshakes(
  db: any,
  filter?: { status?: string; sender_id?: string },
): LedgerHandshake[] {
  let sql = 'SELECT * FROM ledger_handshakes WHERE 1=1'
  const params: any[] = []
  if (filter?.status) { sql += ' AND status = ?'; params.push(filter.status) }
  if (filter?.sender_id) { sql += ' AND sender_id = ?'; params.push(filter.sender_id) }
  sql += ' ORDER BY created_at DESC'
  return db.prepare(sql).all(...params) as LedgerHandshake[]
}

export function insertLedgerContextBlock(db: any, block: LedgerContextBlock): void {
  db.prepare(`
    INSERT OR IGNORE INTO ledger_context_blocks
      (block_id, handshake_id, block_hash, block_type, scope_id, created_at)
    VALUES
      (@block_id, @handshake_id, @block_hash, @block_type, @scope_id, @created_at)
  `).run(block)
}

export function getLedgerContextBlocks(db: any, handshakeId: string): LedgerContextBlock[] {
  return db.prepare(
    'SELECT * FROM ledger_context_blocks WHERE handshake_id = ?'
  ).all(handshakeId) as LedgerContextBlock[]
}
