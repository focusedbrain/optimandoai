/**
 * Step 7b-2 — receiving a handshake v4 initiate on a real SQLite instance:
 *  - the staged offer and the consent re-run both verify the hybrid signature over the core;
 *  - consent creates the record with the peer key sets pinned and the initiate hash recorded;
 *  - a changed core, a swapped key set or an old-format capsule never reaches a record or offer.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'

import { migrateHandshakeTables, getHandshakeRecord } from '../db'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { installInMemoryConnectOffers, uninstallInMemoryConnectOffers, submitCapsuleThroughConsentGate } from './connectOfferConsentTestKit'
import { buildInitiateCapsuleWithKeypair, buildRefreshCapsule } from '../capsuleBuilder'
import { buildTestSession } from '../sessionFactory'
import { createHandshakeHybridKeys } from '../hybridKeyStore'
import { buildWireV4 } from '../coreV4'
import { getHandshakePins } from '../peerKeyPins'
import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider } from '../ipc'
import type { SSOSession } from '../types'

const session = (u: string): SSOSession => buildTestSession({ wrdesk_user_id: u, sub: u, email: `${u}@dev.test` })

function makeDb(): any {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrateHandshakeTables(db)
  migrateIngestionTables(db)
  return db
}

beforeEach(() => installInMemoryConnectOffers())
afterEach(() => {
  uninstallInMemoryConnectOffers()
  _resetSSOSessionProvider()
})

function aliceInitiate() {
  const alice = session('aliceuser')
  const bob = session('bobuser')
  const aliceDb = makeDb()
  const { capsule, keypair } = buildInitiateCapsuleWithKeypair(alice, {
    receiverUserId: bob.wrdesk_user_id,
    receiverEmail: bob.email,
    reciprocal_allowed: true,
  })
  const pub = createHandshakeHybridKeys(aliceDb, capsule.handshake_id)
  const built = buildWireV4(aliceDb, capsule as unknown as Record<string, unknown>, { prevCoreHash: null })
  return { alice, bob, pub, built, handshakeId: capsule.handshake_id, legacy: capsule, keypair }
}

describe('handshake v4 initiate, receiving side', () => {
  it('stages, then on consent creates the record with the sender keys pinned', async () => {
    const { bob, pub, built, handshakeId } = aliceInitiate()
    const bobDb = makeDb()
    const r = await submitCapsuleThroughConsentGate(JSON.stringify(built.wire), bobDb, bob, { channelId: 'email:test' })
    expect(r.success, JSON.stringify(r.handshake_result ?? r)).toBe(true)
    const rec = getHandshakeRecord(bobDb, handshakeId)!
    expect(rec.local_role).toBe('acceptor')
    expect(rec.last_capsule_hash_received).toBe(built.coreHash)
    const pins = getHandshakePins(bobDb, handshakeId)!
    expect(pins.peer_sig_kid).toBe(pub.sig_kid)
    expect(pins.peer_sig_keys).toEqual(pub.sig_keys)
    expect(pins.peer_kem_kid).toBe(pub.kem_kid)
    expect(pins.initiate_core_hash).toBe(built.coreHash)
  })

  it('refuses a changed core and a swapped key set', async () => {
    const { bob, built, handshakeId } = aliceInitiate()
    const changed = JSON.parse(JSON.stringify(built.wire))
    changed.core.reciprocal_allowed = false
    const bobDb = makeDb()
    const r1 = await submitCapsuleThroughConsentGate(JSON.stringify(changed), bobDb, bob)
    expect(r1.success).toBe(false)

    const other = aliceInitiate()
    const swapped = JSON.parse(JSON.stringify(built.wire))
    swapped.core.sig_keys = other.pub.sig_keys
    swapped.core.sig_kid = other.pub.sig_kid
    const r2 = await submitCapsuleThroughConsentGate(JSON.stringify(swapped), bobDb, bob)
    expect(r2.success).toBe(false)
    expect(getHandshakeRecord(bobDb, handshakeId)).toBeNull()
  })

  it('refuses an old-format capsule for a v4 handshake (v4 only, no downgrade)', async () => {
    const { alice, bob, built, handshakeId, keypair } = aliceInitiate()
    const bobDb = makeDb()
    const r = await submitCapsuleThroughConsentGate(JSON.stringify(built.wire), bobDb, bob)
    expect(r.success).toBe(true)
    const legacyRefresh = buildRefreshCapsule(alice, {
      handshake_id: handshakeId,
      counterpartyUserId: bob.wrdesk_user_id,
      counterpartyEmail: bob.email,
      last_seq_received: 0,
      last_capsule_hash_received: built.coreHash,
      local_public_key: keypair.publicKey,
      local_private_key: keypair.privateKey,
    })
    const before = getHandshakeRecord(bobDb, handshakeId)
    const r2 = await submitCapsuleThroughConsentGate(JSON.stringify(legacyRefresh), bobDb, bob)
    expect(r2.success).toBe(false)
    expect(r2.error).toBe('Capsule rejected')
    const after = getHandshakeRecord(bobDb, handshakeId)
    expect(after?.last_seq_received).toBe(before?.last_seq_received)
    expect(after?.last_capsule_hash_received).toBe(before?.last_capsule_hash_received)
  })

  it('.beap import stages only a verifying v4 initiate', async () => {
    const { bob, built, legacy } = aliceInitiate()
    const bobDb = makeDb()
    setSSOSessionProvider(() => bob)

    const old = (await handleHandshakeRPC('handshake.importCapsule', { capsuleJson: JSON.stringify(legacy) }, bobDb)) as any
    expect(old.success).toBe(false)
    expect(old.reason).toBe('UNSUPPORTED_CAPSULE_VERSION')

    const changed = JSON.parse(JSON.stringify(built.wire))
    changed.core.reciprocal_allowed = false
    const bad = (await handleHandshakeRPC('handshake.importCapsule', { capsuleJson: JSON.stringify(changed) }, bobDb)) as any
    expect(bad.success).toBe(false)
    expect(bad.reason).toBe('SIGNATURE_INVALID')

    const ok = (await handleHandshakeRPC('handshake.importCapsule', { capsuleJson: JSON.stringify(built.wire) }, bobDb)) as any
    expect(ok.success, JSON.stringify(ok)).toBe(true)
    expect(ok.staged).toBe(true)
  })
})
