/**
 * Step 7b — handshake core v4 in main: build and sign, verify (self-signed first contact, pinned
 * afterwards), hashes and the flat view the pipeline consumes.
 */
import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'

import { migrateHandshakeTables } from '../db'
import { createHandshakeHybridKeys } from '../hybridKeyStore'
import { buildWireV4, coreHashV4, verifyWireV4, viewFromCoreV4 } from '../coreV4'

function migratedDb(): any {
  const db = new Database(':memory:')
  migrateHandshakeTables(db)
  return db
}

const hex = (n: number) => randomBytes(n).toString('hex')

function flat(type: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const first = type === 'initiate' || type === 'accept'
  return {
    schema_version: 2,
    capsule_type: type,
    handshake_id: 'hs-v4',
    relationship_id: 'rel-v4',
    sender_id: 'user-a',
    receiver_id: 'user-b',
    seq: first ? 0 : 1,
    timestamp: '2026-12-06T21:00:00.000Z',
    nonce: hex(32),
    // Legacy surface the builders still produce; must not enter the core.
    capsule_hash: hex(32),
    sender_signature: hex(64),
    sender_public_key: hex(32),
    wr_canonical_v3: { x: 1 },
    prev_hash: first ? undefined : hex(32),
    optional_unset: undefined,
    ...extra,
  }
}

describe('buildWireV4', () => {
  it('builds a self-signed initiate whose core drops the legacy surface and carries both key sets', () => {
    const db = migratedDb()
    const pub = createHandshakeHybridKeys(db, 'hs-v4')
    const built = buildWireV4(db, flat('initiate'), { prevCoreHash: null })
    const core = built.wire.core as Record<string, unknown>
    expect(Object.keys(built.wire).sort()).toEqual(['capsule_type', 'core', 'sig'])
    for (const f of ['capsule_hash', 'sender_signature', 'sender_public_key', 'wr_canonical_v3', 'schema_version', 'prev_hash', 'optional_unset']) {
      expect(f in core, f).toBe(false)
    }
    expect(core.version).toBe(4)
    expect(core.prev_core_hash).toBeNull()
    expect(core.sig_kid).toBe(pub.sig_kid)
    expect(core.sig_keys).toEqual(pub.sig_keys)
    expect(core.kem_keys).toEqual(pub.kem_keys)
    expect(built.coreHash).toBe(coreHashV4(core))
    expect(built.coreHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('refuses to build without this side\'s key sets', () => {
    const db = migratedDb()
    expect(() => buildWireV4(db, flat('initiate'), { prevCoreHash: null })).toThrow(/NO_KEYS/)
  })

  it('carries prev_core_hash and no key sets on later capsules, initiate_core_hash on accept', () => {
    const db = migratedDb()
    createHandshakeHybridKeys(db, 'hs-v4')
    const prev = hex(32)
    const r = buildWireV4(db, flat('refresh'), { prevCoreHash: prev }).wire.core as Record<string, unknown>
    expect(r.prev_core_hash).toBe(prev)
    expect('sig_keys' in r || 'kem_keys' in r).toBe(false)
    const ich = hex(32)
    const a = buildWireV4(db, flat('accept'), { prevCoreHash: null, initiateCoreHash: ich }).wire.core as Record<string, unknown>
    expect(a.initiate_core_hash).toBe(ich)
    expect(() => buildWireV4(db, flat('accept'), { prevCoreHash: null })).toThrow(/FORMAT/)
  })
})

describe('verifyWireV4', () => {
  it('verifies first contact under the published keys and returns them for pinning', () => {
    const db = migratedDb()
    const pub = createHandshakeHybridKeys(db, 'hs-v4')
    const { wire, coreHash } = buildWireV4(db, flat('initiate'), { prevCoreHash: null })
    const wireJson = JSON.parse(JSON.stringify(wire))
    const v = verifyWireV4(wireJson, null)
    expect(v.ok).toBe(true)
    if (!v.ok) return
    expect(v.coreHash).toBe(coreHash)
    expect(v.peerKeys).toEqual(pub)
  })

  it('rejects any change to the core, a swapped key set, and a forged kid', () => {
    const db = migratedDb()
    createHandshakeHybridKeys(db, 'hs-v4')
    const { wire } = buildWireV4(db, flat('initiate'), { prevCoreHash: null })
    const tampered = JSON.parse(JSON.stringify(wire))
    tampered.core.receiver_id = 'user-c'
    expect(verifyWireV4(tampered, null)).toEqual({ ok: false, reason: 'signature' })

    const other = migratedDb()
    const otherPub = createHandshakeHybridKeys(other, 'hs-v4')
    const swapped = JSON.parse(JSON.stringify(wire))
    swapped.core.sig_keys = otherPub.sig_keys
    expect(verifyWireV4(swapped, null)).toEqual({ ok: false, reason: 'kid_mismatch' })
    swapped.core.sig_kid = otherPub.sig_kid
    expect(verifyWireV4(swapped, null)).toEqual({ ok: false, reason: 'signature' })
  })

  it('verifies later capsules only under the pinned key set', () => {
    const a = migratedDb()
    const pubA = createHandshakeHybridKeys(a, 'hs-v4')
    const { wire } = buildWireV4(a, flat('refresh'), { prevCoreHash: hex(32) })
    const json = JSON.parse(JSON.stringify(wire))
    expect(verifyWireV4(json, null)).toEqual({ ok: false, reason: 'not_pinned' })
    expect(verifyWireV4(json, { sig_kid: pubA.sig_kid, sig_keys: JSON.stringify(pubA.sig_keys) }).ok).toBe(true)

    // A capsule signed by anybody else fails against A's pin, even when its sig_kid is set to A's.
    const m = migratedDb()
    createHandshakeHybridKeys(m, 'hs-v4')
    const forged = JSON.parse(JSON.stringify(buildWireV4(m, flat('refresh'), { prevCoreHash: hex(32) }).wire))
    const pin = { sig_kid: pubA.sig_kid, sig_keys: pubA.sig_keys }
    expect(verifyWireV4(forged, pin)).toEqual({ ok: false, reason: 'kid_mismatch' })
    forged.core.sig_kid = pubA.sig_kid
    expect(verifyWireV4(forged, pin)).toEqual({ ok: false, reason: 'signature' })
  })

  it('rejects malformed input before any key is used', () => {
    expect(verifyWireV4({ capsule_type: 'initiate' }, null).ok).toBe(false)
    expect(verifyWireV4(null, null).ok).toBe(false)
  })
})

describe('viewFromCoreV4', () => {
  it('projects the verified core with its own hash and chain link', () => {
    const db = migratedDb()
    createHandshakeHybridKeys(db, 'hs-v4')
    const prev = hex(32)
    const { wire, coreHash } = buildWireV4(db, flat('refresh', { context_block_proofs: [] }), { prevCoreHash: prev })
    const view = viewFromCoreV4(wire.core, coreHash)
    expect(view.schema_version).toBe(4)
    expect(view.capsule_hash).toBe(coreHash)
    expect(view.prev_hash).toBe(prev)
    expect(view.handshake_id).toBe('hs-v4')
    expect(view.context_block_proofs).toEqual([])
    for (const f of ['version', 'prev_core_hash', 'sig_suite', 'sig_kid', 'sig_keys', 'kem_keys']) expect(f in view, f).toBe(false)
  })
})
