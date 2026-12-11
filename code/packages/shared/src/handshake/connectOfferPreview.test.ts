import { describe, expect, it } from 'vitest'
import {
  connectOfferConsentErrorCopy,
  connectOfferPreviewRows,
  connectOfferPrivacyInfo,
  formatPreviewInstant,
  readConnectOfferPreview,
} from './connectOfferPreview'

const HASH = 'ab'.repeat(32)

function preview(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bound_definition: {
      sender_email: 'sender@test.com',
      receiver_email: 'receiver@test.com',
      profile_id: 'legacy_v0',
      publisher_domain_verified: false,
    },
    scopes: [],
    external_processing: 'none',
    reciprocal_allowed: false,
    expires_at: '2026-10-02T10:00:00.000Z',
    entry: { wr_code_canonical: '', value_statement: '' },
    session_bound_expires_at: '',
    ...overrides,
  }
}

function rowMap(p: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(connectOfferPreviewRows({ preview: p, preview_hash: HASH }).map((r) => [r.label, r.value]))
}

describe('readConnectOfferPreview', () => {
  it('accepts a preview object with a 64-char lowercase hex hash', () => {
    expect(readConnectOfferPreview({ preview: preview(), preview_hash: HASH })?.preview_hash).toBe(HASH)
  })

  it('rejects a missing, malformed or uppercase hash and an empty preview', () => {
    expect(readConnectOfferPreview(undefined)).toBeNull()
    expect(readConnectOfferPreview({ preview: preview(), preview_hash: 'AB'.repeat(32) })).toBeNull()
    expect(readConnectOfferPreview({ preview: preview(), preview_hash: 'abc' })).toBeNull()
    expect(readConnectOfferPreview({ preview: {}, preview_hash: HASH })).toBeNull()
    expect(readConnectOfferPreview({ preview: [], preview_hash: HASH })).toBeNull()
  })
})

describe('connectOfferPreviewRows', () => {
  it('shows parties, kind, sharing terms and expiry for a plain handshake', () => {
    expect(rowMap(preview())).toEqual({
      From: 'sender@test.com',
      To: 'receiver@test.com',
      Kind: 'Handshake',
      'Context scopes': 'None',
      'Outside processing': 'Not allowed',
      'Two-way sharing': 'Not allowed',
      'Request expires': '2026-10-02 10:00 UTC',
    })
  })

  it('names the own-device pairing profile', () => {
    const rows = rowMap(preview({ bound_definition: { sender_email: 'me@test.com', receiver_email: 'me@test.com', profile_id: 'internal_device' } }))
    expect(rows.Kind).toBe('Pairing with your own device')
  })

  it('adds the WR Code, publisher domain state and signed offer when the offer came from a code', () => {
    const rows = rowMap(
      preview({
        bound_definition: { sender_email: 'pub@a.test', receiver_email: 'r@test.com', profile_id: 'legacy_v0', publisher_domain_verified: true },
        entry: { wr_code_canonical: 'P-TEST01-10001N', value_statement: 'Signed value statement.' },
        scopes: ['billing', 'support'],
        reciprocal_allowed: true,
        session_bound_expires_at: '2026-09-26T08:30:00.000Z',
      }),
    )
    expect(rows['WR Code']).toBe('P-TEST01-10001N')
    expect(rows['Publisher domain']).toBe('Verified')
    expect(rows.Offer).toBe('Signed value statement.')
    expect(rows['Context scopes']).toBe('billing, support')
    expect(rows['Two-way sharing']).toBe('Allowed')
    expect(rows['Session offer ends']).toBe('2026-09-26 08:30 UTC')
  })

  it('does not show code rows for an offer without a WR Code', () => {
    const rows = rowMap(preview())
    expect(rows['WR Code']).toBeUndefined()
    expect(rows['Publisher domain']).toBeUndefined()
    expect(rows.Offer).toBeUndefined()
  })

  it('an unknown profile id is named, not dropped', () => {
    expect(rowMap(preview({ bound_definition: { profile_id: 'future_profile' } })).Kind).toBe('Handshake (future_profile)')
  })
})

describe('formatPreviewInstant', () => {
  it('formats ISO instants in UTC and leaves anything else unchanged', () => {
    expect(formatPreviewInstant('2026-10-02T10:00:00.000Z')).toBe('2026-10-02 10:00 UTC')
    expect(formatPreviewInstant('soon')).toBe('soon')
  })
})

describe('connectOfferConsentErrorCopy', () => {
  it('maps consent refusals to plain language and leaves others to the caller', () => {
    expect(connectOfferConsentErrorCopy('PREVIEW_HASH_MISMATCH')).toMatch(/changed after you opened it/)
    expect(connectOfferConsentErrorCopy('PREVIEW_HASH_REQUIRED')).toMatch(/review it before accepting/)
    expect(connectOfferConsentErrorCopy('OFFER_NOT_CONSENTABLE')).toMatch(/can no longer be accepted/)
    expect(connectOfferConsentErrorCopy('SOMETHING_ELSE')).toBeNull()
  })
})

describe('connectOfferPrivacyInfo', () => {
  const privacy = {
    controller_name: 'Example Controller Ltd',
    privacy_contact: 'privacy@example.invalid',
    purpose: 'contract_performance',
    legal_basis: 'legal_obligation',
    storage_period_days: 1,
    storage_place: 'own_relay',
    objection_contact: 'objection@example.invalid',
    notice_text: 'Line one.\nLine two.',
    notice_version: 'n-1',
    notice_hash: 'a1'.repeat(32),
    terms_version: 't-1',
    terms_hash: 'b2'.repeat(32),
  }

  it('formats the block from the hashed preview, list values as words', () => {
    const info = connectOfferPrivacyInfo({ preview: preview({ privacy }), preview_hash: HASH })!
    expect(info.notice_text).toBe('Line one.\nLine two.')
    expect(info.rows).toEqual([
      { label: 'Controller', value: 'Example Controller Ltd' },
      { label: 'Privacy contact', value: 'privacy@example.invalid' },
      { label: 'Purpose', value: 'Contract performance' },
      { label: 'Legal basis', value: 'Legal obligation' },
      { label: 'Data storage', value: '1 day.' },
      { label: 'Storage place', value: 'Own relay' },
      { label: 'Objection contact', value: 'objection@example.invalid' },
      { label: 'Notice version', value: 'n-1' },
      { label: 'Notice SHA-256', value: 'a1'.repeat(32) },
      { label: 'Terms version', value: 't-1' },
      { label: 'Terms SHA-256', value: 'b2'.repeat(32) },
    ])
  })

  it('G3: storage by basis — a block without the basis reads as fixed days; connection_lifetime has no days', () => {
    const fixed = connectOfferPrivacyInfo({ preview: preview({ privacy }), preview_hash: HASH })!
    expect(fixed.storage_line).toBe('Data storage: 1 day.')
    const { storage_period_days: _d, ...noDays } = privacy
    const life = connectOfferPrivacyInfo({
      preview: preview({ privacy: { ...noDays, storage_period_basis: 'connection_lifetime' } }),
      preview_hash: HASH,
    })!
    expect(life.storage_line).toBe('Data storage: for as long as this connection exists; deleted after it is revoked.')
    expect(life.rows.find((r) => r.label === 'Data storage')?.value).toBe('for as long as this connection exists; deleted after it is revoked.')
    const ninety = connectOfferPrivacyInfo({
      preview: preview({ privacy: { ...privacy, storage_period_basis: 'fixed_days', storage_period_days: 90 } }),
      preview_hash: HASH,
    })!
    expect(ninety.storage_line).toBe('Data storage: 90 days.')
  })

  it('H3: title by kind — public offering "from the sender", mutual "from <sender>"', () => {
    const mutual = connectOfferPrivacyInfo({ preview: preview({ privacy }), preview_hash: HASH })!
    expect(mutual.title).toMatch(/^Privacy information from (?!the sender$)/)
    const pub = connectOfferPrivacyInfo({ preview: preview({ privacy, offering_kind: 'public_offering' }), preview_hash: HASH })!
    expect(pub.title).toBe('Privacy information from the sender')
  })

  it('is null for an offer without the block', () => {
    expect(connectOfferPrivacyInfo({ preview: preview(), preview_hash: HASH })).toBeNull()
    expect(connectOfferPrivacyInfo({ preview: preview({ privacy: 'text' }), preview_hash: HASH })).toBeNull()
  })

  it('does not change the agreement rows', () => {
    const plain = connectOfferPreviewRows({ preview: preview(), preview_hash: HASH })
    expect(connectOfferPreviewRows({ preview: preview({ privacy }), preview_hash: HASH })).toEqual(plain)
  })
})
