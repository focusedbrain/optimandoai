// @vitest-environment jsdom
/**
 * HC5 in the extension's accept dialog: a staged Connect offer shows the
 * preview main hashed and the accept returns that hash. A refused accept
 * (`success: false`) stays in the dialog with plain-language copy; it is never
 * reported as accepted.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const acceptHandshake = vi.fn()
const getPrivacy = vi.fn()
vi.mock('../../handshakeRpc', () => ({
  acceptHandshake: (...args: unknown[]) => acceptHandshake(...args),
  getPrivacyOfferingSettings: (...args: unknown[]) => getPrivacy(...args),
  savePrivacyOfferingSettings: vi.fn(),
  revokeHandshake: vi.fn(),
}))
vi.mock('../../../vault/api', () => ({ getVaultStatus: async () => ({ isUnlocked: true }) }))
vi.mock('../HandshakeContextProfilePicker', () => ({ HandshakeContextProfilePicker: () => null }))
vi.mock('../../buildInitiateContextOptions', () => ({ buildAcceptContextOptions: async () => ({}) }))

import { HandshakeAcceptModal } from '../HandshakeAcceptModal'
import type { HandshakeRecord } from '../../rpcTypes'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HASH = 'be'.repeat(32)
const PREVIEW = {
  bound_definition: {
    sender_email: 'anna@partner-firm.example',
    receiver_email: 'oscar@example.org',
    profile_id: 'legacy_v0',
    publisher_domain_verified: false,
  },
  scopes: [],
  external_processing: 'none',
  reciprocal_allowed: true,
  expires_at: '2026-10-03T17:28:00.000Z',
  entry: { wr_code_canonical: '', value_statement: '' },
  session_bound_expires_at: '',
}

function handshake(extra: Partial<HandshakeRecord> = {}): HandshakeRecord {
  return {
    handshake_id: 'hs-ext-1',
    state: 'PENDING_REVIEW',
    local_role: 'acceptor',
    counterparty_email: 'anna@partner-firm.example',
    counterparty_user_id: 'sender-001',
    relationship_id: '',
    created_at: '2026-09-26T17:28:00.000Z',
    receiver_email: 'oscar@example.org',
    ...extra,
  } as HandshakeRecord
}

let container: HTMLDivElement
let root: Root
let accepted: string[]

async function render(hs: HandshakeRecord): Promise<void> {
  await act(async () => {
    root.render(<HandshakeAcceptModal handshake={hs} fromAccountId="acct-1" onAccepted={(id) => accepted.push(id)} />)
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

async function clickAccept(): Promise<void> {
  const btn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Accept Handshake'))
  if (!btn) throw new Error('Accept button not found')
  await act(async () => {
    btn.click()
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

beforeEach(() => {
  acceptHandshake.mockReset()
  accepted = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('HandshakeAcceptModal — staged Connect offer preview (HC5)', () => {
  it('shows what the user agrees to and sends the preview hash with the accept', async () => {
    acceptHandshake.mockResolvedValue({ success: true, handshake_id: 'hs-ext-1' })
    await render(handshake({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))

    const section = container.querySelector('[data-testid="connect-offer-preview"]')
    expect(section?.textContent).toContain('What you are agreeing to')
    expect(section?.textContent).toContain('oscar@example.org')

    await clickAccept()
    expect(acceptHandshake.mock.calls[0]![3]).toMatchObject({ expected_preview_hash: HASH })
    expect(accepted).toEqual(['hs-ext-1'])
  })

  it('a refused accept stays in the dialog with plain-language copy', async () => {
    acceptHandshake.mockResolvedValue({ success: false, reason: 'PREVIEW_HASH_MISMATCH', error: 'PREVIEW_HASH_MISMATCH' })
    await render(handshake({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))

    await clickAccept()
    expect(accepted).toEqual([])
    expect(container.textContent).toContain('This request changed after you opened it.')
  })

  it('a record without a preview shows none and sends no hash', async () => {
    acceptHandshake.mockResolvedValue({ success: true, handshake_id: 'hs-ext-1' })
    await render(handshake())

    expect(container.querySelector('[data-testid="connect-offer-preview"]')).toBeNull()
    await clickAccept()
    expect(acceptHandshake.mock.calls[0]![3] ?? {}).not.toHaveProperty('expected_preview_hash')
  })
})

const PRIVACY = {
  controller_name: 'Example Controller Ltd',
  privacy_contact: 'https://privacy.example.invalid/contact',
  purpose: 'document_exchange',
  legal_basis: 'legitimate_interest',
  storage_period_days: 30,
  storage_place: 'provider_relay',
  objection_contact: 'objection@example.invalid',
  notice_text: 'Notice line one.\nNotice line two.',
  notice_version: 'n-1.0',
  notice_hash: 'a1'.repeat(32),
  terms_version: 't-2.1',
  terms_hash: 'b2'.repeat(32),
}

describe('HandshakeAcceptModal — privacy information of the offer (read-only)', () => {
  it('shows the block from the same preview data, as plain text, without a new consent step', async () => {
    acceptHandshake.mockResolvedValue({ success: true, handshake_id: 'hs-ext-1' })
    await render(handshake({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: { ...PREVIEW, privacy: PRIVACY }, preview_hash: HASH } }))

    const section = container.querySelector('[data-testid="connect-offer-privacy"]')
    // H3: a mutual agreement names the party; only a public offering says "from the sender".
    expect(section?.textContent).toContain('Privacy information from anna@partner-firm.example')
    expect(section?.textContent).toContain('Signed by the sender. To change this, the sender must send a new request.')
    expect(section?.textContent).toContain('Example Controller Ltd')
    expect(section?.textContent).toContain('Document exchange')
    expect(section?.textContent).toContain('Provider relay')
    expect(container.querySelector('[data-testid="connect-offer-privacy-notice"]')?.textContent).toBe('Notice line one.\nNotice line two.')
    expect(section?.textContent).toContain('https://privacy.example.invalid/contact')
    expect(section?.querySelectorAll('a, [href], input, button, iframe, img').length).toBe(0)

    await clickAccept()
    expect(acceptHandshake.mock.calls[0]![3]).toMatchObject({ expected_preview_hash: HASH })
    expect(accepted).toEqual(['hs-ext-1'])
  })

  it('an offer without the block shows none', async () => {
    await render(handshake({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))
    expect(container.querySelector('[data-testid="connect-offer-privacy"]')).toBeNull()
    expect(container.querySelector('[data-testid="internal-connection-note"]')).toBeNull()
  })

  it('H: an internal connection shows the internal note and no privacy section, even if a block is present', async () => {
    const internalPreview = { ...PREVIEW, bound_definition: { ...PREVIEW.bound_definition, profile_id: 'internal_device' }, privacy: PRIVACY }
    await render(handshake({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: internalPreview, preview_hash: HASH } }))
    expect(container.querySelector('[data-testid="connect-offer-privacy"]')).toBeNull()
    expect(container.textContent).not.toContain('Privacy information from')
    expect(container.querySelector('[data-testid="accept-attach-privacy-section"]')).toBeNull()
    expect(container.querySelector('[data-testid="internal-connection-note"]')?.textContent).toBe(
      'Internal connection between your own devices under one account. No third party is involved; no separate privacy agreement applies.',
    )
  })
})

const SETTINGS_VALID = {
  success: true,
  config: {
    storage_period_basis: 'fixed_days',
    storage_period_days: 90,
    controller_name: 'Oscar Org',
    privacy_contact: 'privacy@example.org',
    objection_contact: 'object@example.org',
    purpose: 'document_exchange',
    legal_basis: 'contract',
    notice_text: 'Notice.',
    notice_version: 'n-1',
    terms_text: 'Terms.',
    terms_version: 't-1',
  },
  draft_fields: [] as string[],
  valid: true,
  problem: null,
  problem_field: null,
  computed: { notice_hash: 'c'.repeat(64), terms_hash: 'd'.repeat(64) },
  lists: { purpose: ['document_exchange'], legal_basis: ['contract'], storage_period_basis: ['connection_lifetime', 'fixed_days'] },
  limits: {},
}

describe('HandshakeAcceptModal — H2/H3, G3, I and J', () => {
  beforeEach(() => {
    getPrivacy.mockReset()
    getPrivacy.mockResolvedValue(SETTINGS_VALID)
    acceptHandshake.mockResolvedValue({ success: true, handshake_id: 'hs-ext-1' })
  })
  const q = (id: string) => container.querySelector(`[data-testid="${id}"]`)

  it('public offering: "from the sender", storage line, no-expiry line, no acceptor switch', async () => {
    const pub = { ...PREVIEW, offering_kind: 'public_offering', privacy: PRIVACY }
    await render(handshake({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: pub, preview_hash: HASH } }))
    expect(q('connect-offer-privacy')?.textContent).toContain('Privacy information from the sender')
    expect(q('accept-overview-lines')?.textContent).toContain('Data storage: 30 days.')
    expect(q('accept-overview-lines')?.textContent).toContain('This connection does not expire. It stays active until one side revokes it.')
    expect(q('accept-attach-privacy-section')).toBeNull()
  })

  it('mutual: off by default and nothing attached; switched on, the accept carries attach_privacy', async () => {
    await render(handshake({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))
    expect((q('attach-privacy') as HTMLInputElement).checked).toBe(false)
    await clickAccept()
    expect(acceptHandshake.mock.calls[0]![3]).not.toHaveProperty('attach_privacy')

    acceptHandshake.mockClear()
    await act(async () => (q('attach-privacy') as HTMLInputElement).click())
    await clickAccept()
    expect(acceptHandshake.mock.calls[0]![3]).toMatchObject({ attach_privacy: true })
  })

  it('J: pencils only on own fields; the sender\'s rows have none', async () => {
    await render(handshake({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: { ...PREVIEW, privacy: PRIVACY }, preview_hash: HASH } }))
    const pencils = Array.from(container.querySelectorAll('[data-testid^="acceptor-side-edit-"]')).map((e) => e.getAttribute('data-testid'))
    expect(pencils).toEqual(['acceptor-side-edit-policy', 'acceptor-side-edit-context', 'acceptor-side-edit-attach_privacy'])
    expect(q('connect-offer-preview')?.querySelectorAll('button').length).toBe(0)
    expect(q('connect-offer-preview')?.textContent).toContain('Signed by the sender. To change this, the sender must send a new request.')
  })
})
