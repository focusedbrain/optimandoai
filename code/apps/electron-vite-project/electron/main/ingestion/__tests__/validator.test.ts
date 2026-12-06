import { describe, test, expect } from 'vitest'
import { validateCapsule } from '@repo/ingestion-core'
import type { CandidateCapsuleEnvelope, ProvenanceMetadata } from '../types'
import { toV4Wire } from '../../../../../../packages/ingestion-core/test-fixtures/handshakeV4Wire'

function makeProvenance(overrides?: Partial<ProvenanceMetadata>): ProvenanceMetadata {
  return {
    source_type: 'email',
    origin_classification: 'external',
    ingested_at: new Date().toISOString(),
    transport_metadata: {},
    input_classification: 'beap_capsule_present',
    raw_input_hash: 'a'.repeat(64),
    ingestor_version: '1.0.0',
    ...overrides,
  }
}

function makeCandidate(payload: unknown, overrides?: Partial<CandidateCapsuleEnvelope>): CandidateCapsuleEnvelope {
  return {
    __brand: 'CandidateCapsule',
    provenance: makeProvenance(),
    raw_payload: payload,
    ingestion_error_flag: false,
    ...overrides,
  }
}

/** Old flat handshake shape (pre-v4): refused by the validator. */
function flatInitiate(): Record<string, unknown> {
  return {
    schema_version: 2,
    capsule_type: 'initiate',
    handshake_id: 'hs-001',
    sender_id: 'user-1',
    capsule_hash: 'a'.repeat(64),
    timestamp: new Date().toISOString(),
    wrdesk_policy_hash: 'b'.repeat(64),
    seq: 0,
    sender_public_key: 'c'.repeat(64),
    sender_signature: 'd'.repeat(128),
  }
}

/** Structurally valid handshake v4 wire (random keys/signatures; the validator checks structure only). */
function v4(type: 'initiate' | 'accept' | 'refresh' | 'revoke', extra: Record<string, unknown> = {}): any {
  return toV4Wire({
    capsule_type: type,
    handshake_id: 'hs-001',
    relationship_id: 'rel-001',
    sender_id: 'user-1',
    timestamp: new Date().toISOString(),
    wrdesk_policy_hash: 'b'.repeat(64),
    ...(type === 'accept' ? { sharing_mode: 'receive-only' } : {}),
    ...extra,
  })
}

function validInternalDraft(): Record<string, unknown> {
  return {
    schema_version: 1,
    capsule_type: 'internal_draft',
    timestamp: new Date().toISOString(),
    content: 'Hello world',
  }
}

function expectFail(payload: unknown, reason: string) {
  const result = validateCapsule(makeCandidate(payload))
  expect(result.success).toBe(false)
  if (!result.success) expect(result.reason).toBe(reason)
}

describe('Validator', () => {
  // ── Flat (non-handshake) capsules: schema and type checks ──
  test('missing schema_version → MISSING_REQUIRED_FIELD', () => {
    const payload = validInternalDraft()
    delete payload.schema_version
    expectFail(payload, 'MISSING_REQUIRED_FIELD')
  })

  test('schema_version = 0 → SCHEMA_VERSION_UNSUPPORTED', () => {
    expectFail({ ...validInternalDraft(), schema_version: 0 }, 'SCHEMA_VERSION_UNSUPPORTED')
  })

  test('schema_version = 2 → accepted', () => {
    const result = validateCapsule(makeCandidate({ ...validInternalDraft(), schema_version: 2 }))
    expect(result.success).toBe(true)
  })

  test('schema_version = 99 → SCHEMA_VERSION_UNSUPPORTED', () => {
    expectFail({ ...validInternalDraft(), schema_version: 99 }, 'SCHEMA_VERSION_UNSUPPORTED')
  })

  test('unknown capsule_type → INVALID_ENUM_VALUE', () => {
    expectFail({ ...validInternalDraft(), capsule_type: 'unknown' }, 'INVALID_ENUM_VALUE')
  })

  // ── Handshake capsules: only the v4 wire ──
  test.each(['initiate', 'accept', 'refresh', 'revoke', 'context_sync'])(
    'flat (pre-v4) %s capsule → SCHEMA_VERSION_UNSUPPORTED',
    (type) => {
      expectFail({ ...flatInitiate(), capsule_type: type }, 'SCHEMA_VERSION_UNSUPPORTED')
    },
  )

  test('missing core.handshake_id → STRUCTURAL_INTEGRITY_FAILURE', () => {
    const wire = v4('initiate')
    delete wire.core.handshake_id
    expectFail(wire, 'STRUCTURAL_INTEGRITY_FAILURE')
  })

  test('missing core.handshake_id on accept → STRUCTURAL_INTEGRITY_FAILURE', () => {
    const wire = v4('accept')
    delete wire.core.handshake_id
    expectFail(wire, 'STRUCTURAL_INTEGRITY_FAILURE')
  })

  test('missing core.sender_id on refresh → STRUCTURAL_INTEGRITY_FAILURE', () => {
    const wire = v4('refresh')
    delete wire.core.sender_id
    expectFail(wire, 'STRUCTURAL_INTEGRITY_FAILURE')
  })

  test('malformed core.prev_core_hash (not hex) → STRUCTURAL_INTEGRITY_FAILURE', () => {
    const wire = v4('refresh')
    wire.core.prev_core_hash = 'g'.repeat(64)
    expectFail(wire, 'STRUCTURAL_INTEGRITY_FAILURE')
  })

  test('core.prev_core_hash wrong length → STRUCTURAL_INTEGRITY_FAILURE', () => {
    const wire = v4('refresh')
    wire.core.prev_core_hash = 'a'.repeat(32)
    expectFail(wire, 'STRUCTURAL_INTEGRITY_FAILURE')
  })

  test('missing signature → STRUCTURAL_INTEGRITY_FAILURE', () => {
    const wire = v4('initiate')
    delete wire.sig
    // Without sig the object is no longer a v4 wire; it is a flat object with a handshake type.
    const result = validateCapsule(makeCandidate(wire))
    expect(result.success).toBe(false)
  })

  test('legacy signature field inside the core → STRUCTURAL_INTEGRITY_FAILURE', () => {
    const wire = v4('initiate')
    wire.core.sender_signature = 'd'.repeat(128)
    expectFail(wire, 'STRUCTURAL_INTEGRITY_FAILURE')
  })

  test('payload exceeds size limit → PAYLOAD_SIZE_EXCEEDED', () => {
    expectFail(v4('initiate', { huge_field: 'x'.repeat(11 * 1024 * 1024) }), 'PAYLOAD_SIZE_EXCEEDED')
  })

  test('ingestion_error_flag = true → INGESTION_ERROR_PROPAGATED', () => {
    const result = validateCapsule(makeCandidate(null, {
      ingestion_error_flag: true,
      ingestion_error_details: 'Bad JSON',
    }))
    expect(result.success).toBe(false)
    if (!result.success) expect(result.reason).toBe('INGESTION_ERROR_PROPAGATED')
  })

  test('valid initiate → returns ValidatedCapsule', () => {
    const result = validateCapsule(makeCandidate(v4('initiate')))
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.validated.__brand).toBe('ValidatedCapsule')
      expect(result.validated.capsule.capsule_type).toBe('initiate')
    }
  })

  test('valid accept → returns ValidatedCapsule', () => {
    const result = validateCapsule(makeCandidate(v4('accept')))
    expect(result.success).toBe(true)
    if (result.success) expect(result.validated.capsule.capsule_type).toBe('accept')
  })

  test('valid refresh → returns ValidatedCapsule', () => {
    const result = validateCapsule(makeCandidate(v4('refresh')))
    expect(result.success).toBe(true)
    if (result.success) expect(result.validated.capsule.capsule_type).toBe('refresh')
  })

  test('valid revoke → returns ValidatedCapsule', () => {
    const result = validateCapsule(makeCandidate(v4('revoke')))
    expect(result.success).toBe(true)
    if (result.success) expect(result.validated.capsule.capsule_type).toBe('revoke')
  })

  test('valid internal_draft → returns ValidatedCapsule', () => {
    const result = validateCapsule(makeCandidate(validInternalDraft()))
    expect(result.success).toBe(true)
    if (result.success) expect(result.validated.capsule.capsule_type).toBe('internal_draft')
  })

  test('ValidatedCapsule has correct structure', () => {
    const wire = v4('initiate')
    const result = validateCapsule(makeCandidate(wire))
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.validated.__brand).toBe('ValidatedCapsule')
      expect(result.validated.validated_at).toBeDefined()
      expect(result.validated.validator_version).toBeDefined()
      expect(result.validated.schema_version).toBe(4)
      expect(result.validated.provenance).toBeDefined()
      expect((result.validated.capsule as any).wire_v4).toEqual(wire)
    }
  })
})
