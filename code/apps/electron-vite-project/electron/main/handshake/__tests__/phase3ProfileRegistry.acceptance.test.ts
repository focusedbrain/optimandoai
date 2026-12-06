/**
 * Phase 3 — Profile registry & fail-closed dispatch: acceptance tests.
 *
 * Unknown-profile refusal [VII.4.2]: an unknown profile id and an unsupported profile version
 * each refuse, naming the profile; no fallback path exists.
 *
 * The envelope-level cases (profile carried in the canonical v3 envelope, attestation schema,
 * countersignature gate) were removed with the v3 envelope in handshake v4 (step 7e): the v4
 * core carries no profile; the receiver assigns it locally (formationPipeline).
 */

import { describe, it, expect } from 'vitest'
import { resolveProfile, listProfileRecords } from '@repo/ingestion-core'

describe('Phase 3 — acceptance 1: unknown-profile refusal [VII.4.2]', () => {
  it('registry dispatch is fail-closed: unknown id and unsupported version both refuse, naming the profile', () => {
    const unknown = resolveProfile('conjured_profile', 1)
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.reason).toBe('unknown_profile')
      expect(unknown.profileId).toBe('conjured_profile')
    }
    const badVersion = resolveProfile('legacy_v0', 99)
    expect(badVersion.ok).toBe(false)
    if (!badVersion.ok) expect(badVersion.reason).toBe('unsupported_profile_version')

    // The five briefed records plus the Phase-4 (Q9) `internal_device`
    // profile (same-principal Cross-Device pairing).
    expect(listProfileRecords().map((r) => r.id).sort()).toEqual([
      'internal_device',
      'legacy_v0',
      'org_cross',
      'org_internal',
      'pbeap_publisher',
      'private_personal',
    ])
  })
})
