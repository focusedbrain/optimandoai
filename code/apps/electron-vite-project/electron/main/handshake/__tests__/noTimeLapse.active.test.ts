/**
 * G1 — an established handshake never lapses by time. It stays usable until one
 * side revokes it; expires_at bounds only a pending request.
 */
import { describe, test, expect } from 'vitest'
import { diagnoseHandshakeInactive, isHandshakeActive } from '../enforcement'
import { insertHandshakeRecord, getHandshakeRecord } from '../db'
import { HandshakeState } from '../types'
import { createHandshakeTestDb } from './handshakeTestDb'
import { buildActiveHandshakeRecord } from './helpers'

const longAgo = new Date(Date.now() - 400 * 86_400_000).toISOString()

describe('G1 — no lapse by time for ACTIVE', () => {
  test('ACTIVE with an expires_at far in the past stays active', () => {
    const db = createHandshakeTestDb()
    insertHandshakeRecord(db, buildActiveHandshakeRecord({ expires_at: longAgo }))
    // The fixture really carries the stale expiry.
    expect(getHandshakeRecord(db, 'hs-001')?.expires_at).toBe(longAgo)
    const now = new Date()
    expect(diagnoseHandshakeInactive(db, 'hs-001', now)).toEqual({ active: true })
    expect(isHandshakeActive(db, 'hs-001', now)).toBe(true)
    // Ten years later: still active.
    const later = new Date(Date.now() + 10 * 365 * 86_400_000)
    expect(diagnoseHandshakeInactive(db, 'hs-001', later)).toEqual({ active: true })
  })

  test('revocation (not time) ends it', () => {
    const db = createHandshakeTestDb()
    insertHandshakeRecord(db, buildActiveHandshakeRecord({ state: HandshakeState.REVOKED, expires_at: null }))
    const r = diagnoseHandshakeInactive(db, 'hs-001', new Date())
    expect(r.active).toBe(false)
    if (!r.active) expect(r.reason).toContain('REVOKED')
  })
})
