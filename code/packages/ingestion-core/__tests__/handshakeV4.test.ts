/**
 * Handshake capsule v4 wire: structure checks in ingestion-core (signatures are checked in main).
 */
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { handshakeRoutingView, isHandshakeV4Wire, parseHandshakeV4Wire } from '../src/handshakeV4'
import { detectBeapCapsule } from '../src/beapDetection'
import { validateCapsule } from '../src/validator'

const b64u = (n: number) => randomBytes(n).toString('base64url')
const hex = (n: number) => randomBytes(n).toString('hex')

function core(type: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const first = type === 'initiate' || type === 'accept'
  return {
    version: 4,
    capsule_type: type,
    handshake_id: 'hs-1',
    relationship_id: 'rel-1',
    seq: first ? 0 : 1,
    timestamp: '2026-12-06T20:00:00.000Z',
    nonce: hex(32),
    prev_core_hash: first ? null : hex(32),
    sender_id: 'user-a',
    receiver_id: 'user-b',
    sig_suite: 'WR-SIG-ED25519-MLDSA65-v1',
    sig_kid: b64u(16),
    ...(first
      ? { sig_keys: { ed25519: b64u(32), mldsa65: b64u(1952) }, kem_keys: { x25519: b64u(32), mlkem768: b64u(1184) } }
      : {}),
    ...(type === 'accept' ? { initiate_core_hash: hex(32) } : {}),
    ...extra,
  }
}

const sig = () => ({ ed25519: b64u(64), mldsa65: b64u(3309) })
const wire = (type: string, extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
  capsule_type: type,
  core: core(type, extra),
  sig: sig(),
  ...top,
})

function reason(w: unknown): string {
  const r = parseHandshakeV4Wire(w)
  return r.ok ? 'ok' : r.reason
}

describe('parseHandshakeV4Wire', () => {
  it('accepts every capsule type in its v4 shape', () => {
    for (const t of ['initiate', 'accept', 'refresh', 'revoke', 'context_sync']) expect(reason(wire(t)), t).toBe('ok')
  })

  it('allows nothing outside capsule_type, core and sig', () => {
    expect(isHandshakeV4Wire({ ...wire('initiate'), sender_public_key: hex(32) })).toBe(false)
    expect(reason({ ...wire('initiate'), extra: 1 })).toMatch(/exactly/)
  })

  it('refuses a routing type that differs from the signed core', () => {
    const w = wire('refresh')
    w.capsule_type = 'revoke'
    expect(reason(w)).toMatch(/differs/)
  })

  it('requires key sets on first contact and refuses them later', () => {
    const w = wire('initiate')
    delete (w.core as any).kem_keys
    expect(reason(w)).toMatch(/kem_keys/)
    expect(reason(wire('refresh', { sig_keys: { ed25519: b64u(32), mldsa65: b64u(1952) } }))).toMatch(/sig_keys/)
    expect(reason(wire('initiate', { sig_keys: { ed25519: b64u(31), mldsa65: b64u(1952) } }))).toMatch(/sig_keys/)
  })

  it('allows a new KEM key set after first contact on refresh only', () => {
    const kem = { kem_keys: { x25519: b64u(32), mlkem768: b64u(1184) } }
    expect(reason(wire('refresh', kem))).toBe('ok')
    for (const t of ['context_sync', 'revoke']) expect(reason(wire(t, kem)), t).toMatch(/only on refresh/)
  })

  it('binds accept to an initiate hash and refresh to a previous core', () => {
    const a = wire('accept')
    delete (a.core as any).initiate_core_hash
    expect(reason(a)).toMatch(/initiate_core_hash/)
    expect(reason(wire('refresh', { prev_core_hash: null }))).toMatch(/prev_core_hash/)
    expect(reason(wire('initiate', { initiate_core_hash: hex(32) }))).toMatch(/only on accept/)
  })

  it('refuses the legacy signature surface inside the core', () => {
    for (const f of ['capsule_hash', 'sender_signature', 'sender_public_key', 'sender_x25519_public_key_b64', 'wr_canonical_v3', 'schema_version']) {
      expect(reason(wire('initiate', { [f]: 'x' })), f).toMatch(/not part of v4/)
    }
  })

  it('checks signature shapes, including the rotation second signature', () => {
    expect(reason({ ...wire('initiate'), sig: { ed25519: b64u(64) } })).toMatch(/sig malformed/)
    const next = { next_sig_keys: { ed25519: b64u(32), mldsa65: b64u(1952) } }
    expect(reason(wire('refresh', next))).toMatch(/sig_next required/)
    expect(reason(wire('refresh', next, { sig_next: sig() }))).toBe('ok')
    expect(reason(wire('revoke', {}, { sig_next: sig() }))).toMatch(/sig_next without/)
  })
})

describe('routing and detection', () => {
  it('reads routing fields from the core of a v4 wire and from the object otherwise', () => {
    const w = wire('refresh', { sender_device_id: 'dev-a' })
    expect(handshakeRoutingView(w)?.sender_device_id).toBe('dev-a')
    expect(handshakeRoutingView({ handshake_id: 'x' })?.handshake_id).toBe('x')
    expect(handshakeRoutingView('x')).toBeNull()
  })

  it('detects a v4 wire by its JSON shape alone', () => {
    const r = detectBeapCapsule({ body: JSON.stringify(wire('initiate')) } as any)
    expect(r.detected).toBe(true)
  })
})

describe('validateCapsule with a v4 capsule', () => {
  const candidate = (raw: unknown) =>
    ({
      __brand: 'CandidateCapsule',
      provenance: { source_type: 'p2p', origin_classification: 'external', ingested_at: new Date().toISOString(), transport_metadata: {}, input_classification: 'beap_capsule_present', raw_input_hash: hex(32), ingestor_version: 't' },
      raw_payload: raw,
      ingestion_error_flag: false,
    }) as any

  it('passes the wire through untouched and builds the routing view from the core only', () => {
    const w = wire('initiate')
    const r = validateCapsule(candidate(w))
    expect(r.success).toBe(true)
    if (!r.success) return
    const c = r.validated.capsule as any
    expect(c.wire_v4).toBe(w)
    expect(c.schema_version).toBe(4)
    expect(c.handshake_id).toBe('hs-1')
    expect(c.receiver_id).toBe('user-b')
  })

  it('refuses a malformed v4 capsule and an oversized one', () => {
    const bad = wire('initiate', { nonce: 'x' })
    expect(validateCapsule(candidate(bad)).success).toBe(false)
    const big = wire('initiate', { padding: 'a'.repeat(70 * 1024) })
    const r = validateCapsule(candidate(big))
    expect(r.success).toBe(false)
    if (!r.success) expect(r.reason).toBe('PAYLOAD_SIZE_EXCEEDED')
  })
})
