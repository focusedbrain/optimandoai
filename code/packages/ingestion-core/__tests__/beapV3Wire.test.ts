/**
 * BEAP v3 packages in ingestion-core: recognition, structure, routing id, transport members,
 * validator path (signature and seal are checked in electron main).
 */
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  beapV3HandshakeId,
  checkBeapV3Structure,
  isBeapV3Package,
  isBeapV3SandboxClone,
  stripBeapV3TransportMembers,
} from '../src/beapV3Wire'
import { detectBeapCapsule, isCoordinationRelayNativeBeap } from '../src/beapDetection'
import { validateInput } from '../src/pipeline'
import { validateCapsule } from '../src/validator'
import { syntheticPBeapV3, syntheticQBeapV3 } from '../test-fixtures/beapV3Wire'

const candidate = (raw: unknown) =>
  ({
    __brand: 'CandidateCapsule',
    provenance: {
      source_type: 'p2p',
      origin_classification: 'external',
      ingested_at: new Date().toISOString(),
      transport_metadata: {},
      input_classification: 'beap_capsule_present',
      raw_input_hash: randomBytes(32).toString('hex'),
      ingestor_version: 't',
    },
    raw_payload: raw,
    ingestion_error_flag: false,
  }) as any

describe('BEAP v3 recognition and structure', () => {
  it('recognises qBEAP and pBEAP v3 and finds the handshake', () => {
    const q = syntheticQBeapV3('hs-q')
    const p = syntheticPBeapV3('hs-p')
    expect(isBeapV3Package(q)).toBe(true)
    expect(isBeapV3Package(p)).toBe(true)
    expect(beapV3HandshakeId(q)).toBe('hs-q')
    expect(beapV3HandshakeId(p)).toBe('hs-p')
    expect(checkBeapV3Structure(q)).toBeNull()
    expect(checkBeapV3Structure(p)).toBeNull()
    expect(isCoordinationRelayNativeBeap(q)).toBe(true)
    expect(isCoordinationRelayNativeBeap(p)).toBe(true)
  })

  it('does not treat v2 packages or handshake wires as v3', () => {
    expect(isBeapV3Package({ header: { version: 2, encoding: 'qBEAP' } })).toBe(false)
    expect(isBeapV3Package({ header: { version: 3, encoding: 'other' } })).toBe(false)
    expect(isBeapV3Package({ capsule_type: 'initiate', core: {} })).toBe(false)
  })

  it('reads the sandbox-clone purpose from the header only', () => {
    expect(isBeapV3SandboxClone(syntheticQBeapV3('hs', 'sandbox_clone'))).toBe(true)
    expect(isBeapV3SandboxClone(syntheticQBeapV3('hs'))).toBe(false)
    expect(isBeapV3SandboxClone(syntheticPBeapV3('hs'))).toBe(false)
  })

  it('refuses unknown members, bad purpose, missing fields and a foreign transport handshake id', () => {
    const q = syntheticQBeapV3('hs-1')
    expect(checkBeapV3Structure({ ...q, metadata: {} })).toMatch(/unexpected member/)
    expect(checkBeapV3Structure({ ...q, header: { ...(q.header as object), purpose: 'other' } })).toMatch(/purpose/)
    const { inner: _i, ...noInner } = q
    expect(checkBeapV3Structure(noInner)).toMatch(/missing member: inner/)
    expect(checkBeapV3Structure({ ...q, handshake_id: 'hs-2' })).toMatch(/transport handshake_id/)
    expect(checkBeapV3Structure({ ...q, handshake_id: 'hs-1', sender_device_id: 'dev-1' })).toBeNull()
    const p = syntheticPBeapV3('hs-1')
    expect(checkBeapV3Structure({ ...p, inner: {} })).toMatch(/unexpected member/)
  })

  it('strips only the transport members', () => {
    const q = syntheticQBeapV3('hs-1')
    const stripped = stripBeapV3TransportMembers({ ...q, handshake_id: 'hs-1', sender_device_id: 'd' })
    expect(stripped).toEqual(q)
  })
})

describe('validateCapsule with a BEAP v3 package', () => {
  it('accepts qBEAP v3 as a message package routed by its own handshake id', () => {
    const q = { ...syntheticQBeapV3('hs-v3'), handshake_id: 'hs-v3' }
    const r = validateCapsule(candidate(q))
    expect(r.success, JSON.stringify(r)).toBe(true)
    if (!r.success) return
    const c = r.validated.capsule as any
    expect(c.capsule_type).toBe('message_package')
    expect(c.schema_version).toBe(3)
    expect(c.handshake_id).toBe('hs-v3')
    expect(c.header.encoding).toBe('qBEAP')
  })

  it('accepts pBEAP v3 with a handshake signer', () => {
    const r = validateCapsule(candidate(syntheticPBeapV3('hs-p3')))
    expect(r.success).toBe(true)
    if (r.success) expect((r.validated.capsule as any).handshake_id).toBe('hs-p3')
  })

  it('refuses a v3 package with an extra member or a mismatched transport handshake id', () => {
    expect(validateCapsule(candidate({ ...syntheticQBeapV3('hs-a'), metadata: {} })).success).toBe(false)
    expect(validateCapsule(candidate({ ...syntheticQBeapV3('hs-a'), handshake_id: 'hs-b' })).success).toBe(false)
  })
})

describe('relay pipeline with a BEAP v3 package', () => {
  const run = (o: unknown) =>
    validateInput({ body: JSON.stringify(o), mime_type: 'application/json' } as any, 'coordination_service', {})

  it('detects v3 by its JSON shape and validates it as a v3 message package', () => {
    expect(detectBeapCapsule({ body: JSON.stringify(syntheticQBeapV3('hs')) } as any).detected).toBe(true)
    const r = run(syntheticQBeapV3('hs-relay'))
    expect(r.success).toBe(true)
    expect((r.validated as any).capsule.schema_version).toBe(3)
    expect((r.validated as any).capsule.handshake_id).toBe('hs-relay')
  })

  it('refuses a v3 package whose transport handshake_id names another handshake', () => {
    expect(run({ ...syntheticQBeapV3('hs-a'), handshake_id: 'hs-b' }).success).toBe(false)
  })
})
