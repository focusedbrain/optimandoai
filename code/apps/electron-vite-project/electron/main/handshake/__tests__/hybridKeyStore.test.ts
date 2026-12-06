/**
 * Step 6 — hybrid key store (WR-SIG/1 signing set + WR-KEM/1 KEM set per handshake and side).
 *
 *  - seed columns appear on both handles, including the ledger frozen at schema v74
 *  - generation is write-once; published public sets match what the module signs/decapsulates with
 *  - seeds never appear in a HandshakeRecord (no overlay) and go away with the relationship
 */
import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'

import {
  decodeKemPublicKeys,
  decodeSignerPublicKeys,
  kemKid,
  sealItem,
  signerKid,
  utf8,
  verifyObject,
} from '@repo/wr-crypto'
import { deleteHandshakeRecord, getHandshakeRecord, insertHandshakeRecord, migrateHandshakeTables } from '../db'
import {
  createHandshakeHybridKeys,
  deleteHandshakeKeys,
  ensureHybridKeyStoreSchema,
  getHandshakeHybridPublicKeys,
  openItemForHandshake,
  signObjectForHandshake,
} from '../hybridKeyStore'
import { buildActiveHandshakeRecord } from './helpers'
import { HandshakeState } from '../types'

function migratedDb(): any {
  const db = new Database(':memory:')
  migrateHandshakeTables(db)
  return db
}

function keyStoreColumns(db: any): string[] {
  return (db.prepare('PRAGMA table_info(handshake_key_store)').all() as Array<{ name: string }>).map((r) => r.name)
}

describe('hybrid key store schema', () => {
  it('adds sig_seeds and kem_seeds on a fully migrated handle, idempotently', () => {
    const db = migratedDb()
    expect(keyStoreColumns(db)).toEqual(expect.arrayContaining(['sig_seeds', 'kem_seeds']))
    ensureHybridKeyStoreSchema(db)
    migrateHandshakeTables(db)
    expect(keyStoreColumns(db).filter((c) => c === 'sig_seeds')).toHaveLength(1)
  })

  it('reaches the ledger handle frozen at v74', () => {
    const db = new Database(':memory:')
    db.prepare('CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT)').run()
    db.prepare("INSERT INTO ledger_meta (key, value) VALUES ('wr_schema_freeze', '74')").run()
    migrateHandshakeTables(db)
    const max = db.prepare('SELECT MAX(version) AS v FROM handshake_schema_migrations').get() as { v: number }
    expect(max.v).toBe(74)
    expect(keyStoreColumns(db)).toEqual(expect.arrayContaining(['sig_seeds', 'kem_seeds']))
  })

  it('leaves a handle without the key store alone', () => {
    const db = new Database(':memory:')
    expect(() => ensureHybridKeyStoreSchema(db)).not.toThrow()
    expect(() => createHandshakeHybridKeys(db, 'hs-x')).toThrow(/NO_TABLE/)
  })
})

describe('hybrid key sets per handshake', () => {
  it('generates once, publishes consistent key ids, and refuses a second generation', () => {
    const db = migratedDb()
    const pub = createHandshakeHybridKeys(db, 'hs-1')
    expect(signerKid(decodeSignerPublicKeys(pub.sig_keys))).toBe(pub.sig_kid)
    expect(kemKid(decodeKemPublicKeys(pub.kem_keys))).toBe(pub.kem_kid)
    expect(getHandshakeHybridPublicKeys(db, 'hs-1')).toEqual(pub)
    expect(() => createHandshakeHybridKeys(db, 'hs-1')).toThrow(/EXISTS/)
    expect(getHandshakeHybridPublicKeys(db, 'hs-1')).toEqual(pub)
    expect(getHandshakeHybridPublicKeys(db, 'hs-none')).toBeNull()
    // a second handshake gets unrelated keys
    const other = createHandshakeHybridKeys(db, 'hs-2')
    expect(other.sig_kid).not.toBe(pub.sig_kid)
    expect(other.kem_kid).not.toBe(pub.kem_kid)
  })

  it('signs with the published signing set and opens items sealed to the published KEM set', async () => {
    const db = migratedDb()
    const pub = createHandshakeHybridKeys(db, 'hs-1')
    const signed = signObjectForHandshake(db, 'hs-1', 'wr.test.object', 1, { a: 1 })
    verifyObject('wr.test.object', 1, signed, decodeSignerPublicKeys(pub.sig_keys), pub.sig_kid)

    const sealed = await sealItem(decodeKemPublicKeys(pub.kem_keys), 'wr.test|hs-1', 'item', { v: 1 }, utf8('hello'))
    const { plaintext } = await openItemForHandshake(db, 'hs-1', sealed, 'wr.test|hs-1', 'item')
    expect(new TextDecoder().decode(plaintext)).toBe('hello')

    createHandshakeHybridKeys(db, 'hs-2')
    await expect(openItemForHandshake(db, 'hs-2', sealed, 'wr.test|hs-1', 'item')).rejects.toThrow(/KEM/)
  })

  it('works next to legacy keys of the same handshake and never overlays seeds onto the record', () => {
    const db = migratedDb()
    insertHandshakeRecord(
      db,
      buildActiveHandshakeRecord({ handshake_id: 'hs-legacy', local_x25519_private_key_b64: 'legacy-x25519-test-value' }),
    )
    createHandshakeHybridKeys(db, 'hs-legacy')
    const record = getHandshakeRecord(db, 'hs-legacy') as Record<string, unknown>
    expect(record.local_x25519_private_key_b64).toBe('legacy-x25519-test-value')
    expect(Object.keys(record)).not.toEqual(expect.arrayContaining(['sig_seeds']))
    const text = JSON.stringify(record)
    expect(text).not.toMatch(/sig_seeds|kem_seeds/)
    const stored = db.prepare("SELECT sig_seeds, kem_seeds FROM handshake_key_store WHERE handshake_id = 'hs-legacy'").get() as Record<string, string>
    for (const column of ['sig_seeds', 'kem_seeds']) {
      for (const [k, v] of Object.entries(JSON.parse(stored[column]))) if (k !== 'v') expect(text).not.toContain(String(v))
    }
  })

  it('a missing set is an error, not a silent fallback', () => {
    const db = migratedDb()
    expect(() => signObjectForHandshake(db, 'hs-none', 'wr.test.object', 1, { a: 1 })).toThrow(/MISSING/)
  })

  it('corrupt stored seeds are rejected', () => {
    const db = migratedDb()
    createHandshakeHybridKeys(db, 'hs-1')
    db.prepare("UPDATE handshake_key_store SET sig_seeds = '{\"v\":1,\"ed25519\":\"x\"}' WHERE handshake_id = 'hs-1'").run()
    expect(() => getHandshakeHybridPublicKeys(db, 'hs-1')).toThrow(/CORRUPT/)
  })

  it('keys are deleted with the relationship', () => {
    const db = migratedDb()
    insertHandshakeRecord(
      db,
      buildActiveHandshakeRecord({ handshake_id: 'hs-del', state: HandshakeState.REVOKED, local_x25519_private_key_b64: 'legacy-test' }),
    )
    createHandshakeHybridKeys(db, 'hs-del')
    expect(deleteHandshakeRecord(db, 'hs-del')).toEqual({ success: true })
    const rows = db.prepare("SELECT COUNT(*) AS n FROM handshake_key_store WHERE handshake_id = 'hs-del'").get() as { n: number }
    expect(rows.n).toBe(0)
    expect(getHandshakeHybridPublicKeys(db, 'hs-del')).toBeNull()
    expect(() => deleteHandshakeKeys(new Database(':memory:'), 'x')).not.toThrow()
  })
})
