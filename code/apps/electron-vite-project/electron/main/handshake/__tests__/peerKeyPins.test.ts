/**
 * Step 7b — v4 key pins on the handshakes row: columns on both handles, write-once peer pin,
 * rotation only from the current pin.
 */
import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'

import { insertHandshakeRecord, migrateHandshakeTables } from '../db'
import { createHandshakeHybridKeys } from '../hybridKeyStore'
import { getHandshakePins, pinPeerKeys, repinPeerKemKeys, rotatePeerSigKeys, setHandshakeV4Local } from '../peerKeyPins'
import { buildActiveHandshakeRecord } from './helpers'

function dbWithRow(): any {
  const db = new Database(':memory:')
  migrateHandshakeTables(db)
  insertHandshakeRecord(db, buildActiveHandshakeRecord({ handshake_id: 'hs-pin' }))
  return db
}

function peerKeys() {
  const other = new Database(':memory:')
  migrateHandshakeTables(other)
  return createHandshakeHybridKeys(other, 'x')
}

describe('peer key pins', () => {
  it('adds the pin columns on the ledger handle frozen at v74', () => {
    const db = new Database(':memory:')
    db.prepare('CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT)').run()
    db.prepare("INSERT INTO ledger_meta (key, value) VALUES ('wr_schema_freeze', '74')").run()
    migrateHandshakeTables(db)
    const cols = (db.prepare('PRAGMA table_info(handshakes)').all() as Array<{ name: string }>).map((r) => r.name)
    expect(cols).toEqual(expect.arrayContaining(['peer_sig_kid', 'peer_sig_keys', 'peer_kem_kid', 'peer_kem_keys', 'local_sig_kid', 'local_kem_kid', 'initiate_core_hash']))
  })

  it('pins once; the same keys again are "same", other keys are a conflict and change nothing', () => {
    const db = dbWithRow()
    const a = peerKeys()
    const b = peerKeys()
    expect(getHandshakePins(db, 'hs-pin')?.peer_sig_kid).toBeNull()
    expect(pinPeerKeys(db, 'hs-pin', a)).toBe('pinned')
    expect(pinPeerKeys(db, 'hs-pin', a)).toBe('same')
    expect(pinPeerKeys(db, 'hs-pin', b)).toBe('conflict')
    const pins = getHandshakePins(db, 'hs-pin')!
    expect(pins.peer_sig_kid).toBe(a.sig_kid)
    expect(pins.peer_sig_keys).toEqual(a.sig_keys)
    expect(pins.peer_kem_keys).toEqual(a.kem_keys)
    expect(pinPeerKeys(db, 'nope', a)).toBe('no_row')
  })

  it('rotates the signer pin only from the current kid, and re-pins the KEM set only when pinned', () => {
    const db = dbWithRow()
    const a = peerKeys()
    const b = peerKeys()
    repinPeerKemKeys(db, 'hs-pin', b)
    expect(getHandshakePins(db, 'hs-pin')?.peer_kem_kid).toBeNull()
    pinPeerKeys(db, 'hs-pin', a)
    expect(rotatePeerSigKeys(db, 'hs-pin', b.sig_kid, b)).toBe(false)
    expect(rotatePeerSigKeys(db, 'hs-pin', a.sig_kid, b)).toBe(true)
    expect(getHandshakePins(db, 'hs-pin')?.peer_sig_kid).toBe(b.sig_kid)
    repinPeerKemKeys(db, 'hs-pin', b)
    expect(getHandshakePins(db, 'hs-pin')?.peer_kem_kid).toBe(b.kem_kid)
  })

  it('records local kids and keeps the first initiate hash', () => {
    const db = dbWithRow()
    setHandshakeV4Local(db, 'hs-pin', { local_sig_kid: 'k1', local_kem_kid: 'k2', initiate_core_hash: 'a'.repeat(64) })
    setHandshakeV4Local(db, 'hs-pin', { local_sig_kid: 'k1', local_kem_kid: 'k2', initiate_core_hash: 'b'.repeat(64) })
    setHandshakeV4Local(db, 'hs-pin', { initiate_core_hash: 'c'.repeat(64) })
    const p = getHandshakePins(db, 'hs-pin')!
    expect(p.local_sig_kid).toBe('k1')
    expect(p.local_kem_kid).toBe('k2')
    expect(p.initiate_core_hash).toBe('a'.repeat(64))
  })
})
