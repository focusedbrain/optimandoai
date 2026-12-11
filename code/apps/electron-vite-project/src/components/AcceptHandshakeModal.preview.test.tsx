// @vitest-environment jsdom
/**
 * HC5 in the accept dialog: a staged Connect offer shows the preview main
 * hashed, and the accept returns exactly that hash. A record without a preview
 * accepts as before.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const acceptHandshake = vi.fn()
const getPrivacy = vi.fn()
vi.mock('@ext/handshake/handshakeRpc', () => ({
  acceptHandshake: (...args: unknown[]) => acceptHandshake(...args),
  getPrivacyOfferingSettings: (...args: unknown[]) => getPrivacy(...args),
  savePrivacyOfferingSettings: vi.fn(),
}))
vi.mock('@ext/handshake/components/HandshakeContextProfilePicker', () => ({ HandshakeContextProfilePicker: () => null }))

import AcceptHandshakeModal from './AcceptHandshakeModal'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HASH = 'c0ffee'.padEnd(64, '0')

const PREVIEW = {
  offer_id: 'offer-1',
  handshake_id: 'hs-1',
  bound_definition: {
    sender_email: 'sender@test.com',
    sender_iss: 'iss',
    sender_sub: 'sub',
    sender_wrdesk_user_id: 'sender-001',
    receiver_email: 'receiver@test.com',
    profile_id: 'legacy_v0',
    publisher_domain_verified: false,
  },
  scopes: [],
  external_processing: 'none',
  reciprocal_allowed: true,
  ingress_path: 'beap_invitation',
  staged_at: '2026-09-25T10:00:00.000Z',
  expires_at: '2026-10-02T10:00:00.000Z',
  entry: {
    wr_code_canonical: '',
    publisher_part: '',
    entry_local_part: '',
    entry_status: '',
    umbrella_handshake_id: '',
    catalog_epoch: 0,
    evp_ref: '',
    value_statement: '',
  },
  resolution_mode: '',
  session_bound_expires_at: '',
}

function record(extra: Record<string, unknown> = {}) {
  return {
    handshake_id: 'hs-1',
    state: 'PENDING_REVIEW',
    initiator: { email: 'sender@test.com', wrdesk_user_id: 'sender-001' },
    acceptor: null,
    local_role: 'acceptor' as const,
    receiver_email: 'receiver@test.com',
    ...extra,
  }
}

let container: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

async function render(rec: ReturnType<typeof record>): Promise<void> {
  await act(async () => {
    root.render(<AcceptHandshakeModal record={rec} onClose={() => {}} onSuccess={() => {}} />)
  })
  await flush()
}

function acceptButton(): HTMLButtonElement {
  const btn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Accept')
  if (!btn) throw new Error('Accept button not found')
  return btn as HTMLButtonElement
}

beforeEach(() => {
  acceptHandshake.mockReset()
  ;(window as unknown as { handshakeView: unknown }).handshakeView = {
    getVaultStatus: async () => ({ isUnlocked: true, name: 'Vault', email: 'receiver@test.com' }),
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
})

describe('AcceptHandshakeModal — staged Connect offer preview (HC5)', () => {
  it('shows what the user agrees to and returns the preview hash with the accept', async () => {
    acceptHandshake.mockResolvedValue({ success: true })
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))

    const section = container.querySelector('[data-testid="connect-offer-preview"]')
    expect(section?.textContent).toContain('What you are agreeing to')
    expect(section?.textContent).toContain('sender@test.com')
    expect(section?.textContent).toContain('2026-10-02 10:00 UTC')

    await act(async () => acceptButton().click())
    await flush()
    expect(acceptHandshake).toHaveBeenCalledTimes(1)
    expect(acceptHandshake.mock.calls[0][0]).toBe('hs-1')
    expect(acceptHandshake.mock.calls[0][3]).toMatchObject({ expected_preview_hash: HASH })
  })

  it('explains a preview mismatch in plain language', async () => {
    acceptHandshake.mockResolvedValue({ success: false, reason: 'PREVIEW_HASH_MISMATCH', error: 'PREVIEW_HASH_MISMATCH' })
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))

    await act(async () => acceptButton().click())
    await flush()
    expect(container.textContent).toContain('This request changed after you opened it.')
    expect(container.textContent).not.toContain('PREVIEW_HASH_MISMATCH')
  })

  it('an existing record without a preview accepts without a hash and shows no preview', async () => {
    acceptHandshake.mockResolvedValue({ success: true })
    await render(record())

    expect(container.querySelector('[data-testid="connect-offer-preview"]')).toBeNull()
    await act(async () => acceptButton().click())
    await flush()
    expect(acceptHandshake.mock.calls[0][3]).not.toHaveProperty('expected_preview_hash')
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

describe('AcceptHandshakeModal — privacy information of the offer (read-only)', () => {
  it('shows the block from the same preview data, as plain text, without a new consent step', async () => {
    acceptHandshake.mockResolvedValue({ success: true })
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: { ...PREVIEW, privacy: PRIVACY }, preview_hash: HASH } }))

    const section = container.querySelector('[data-testid="connect-offer-privacy"]')
    // H3: a mutual agreement names the party; only a public offering says "from the sender".
    expect(section?.textContent).toContain('Privacy information from sender@test.com')
    expect(section?.textContent).toContain('Example Controller Ltd')
    expect(section?.textContent).toContain('Legitimate interest')
    expect(section?.textContent).toContain('30 days')
    expect(section?.textContent).toContain('t-2.1')
    expect(container.querySelector('[data-testid="connect-offer-privacy-notice"]')?.textContent).toBe('Notice line one.\nNotice line two.')
    // Display text only: no link, nothing clickable, no input inside the block.
    expect(section?.textContent).toContain('https://privacy.example.invalid/contact')
    expect(section?.querySelectorAll('a, [href], input, button, iframe, img').length).toBe(0)

    // Accepting means the same: same button, same hash, no extra step.
    await act(async () => acceptButton().click())
    await flush()
    expect(acceptHandshake).toHaveBeenCalledTimes(1)
    expect(acceptHandshake.mock.calls[0][3]).toMatchObject({ expected_preview_hash: HASH })
  })

  it('adds no checkbox to the dialog', async () => {
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))
    const without = container.querySelectorAll('input[type="checkbox"]').length
    act(() => root.unmount())
    root = createRoot(container)
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: { ...PREVIEW, privacy: PRIVACY }, preview_hash: HASH } }))
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(without)
  })

  it('an offer without the block shows none', async () => {
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))
    expect(container.querySelector('[data-testid="connect-offer-privacy"]')).toBeNull()
    expect(container.querySelector('[data-testid="internal-connection-note"]')).toBeNull()
  })

  it('H: an internal connection shows the internal note and no privacy section, even if a block is present', async () => {
    const internalPreview = { ...PREVIEW, bound_definition: { ...PREVIEW.bound_definition, profile_id: 'internal_device' }, privacy: PRIVACY }
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: internalPreview, preview_hash: HASH } }))
    expect(container.querySelector('[data-testid="connect-offer-privacy"]')).toBeNull()
    expect(container.textContent).not.toContain('Privacy information from')
    expect(container.querySelector('[data-testid="internal-connection-note"]')?.textContent).toBe(
      'Internal connection between your own devices under one account. No third party is involved; no separate privacy agreement applies.',
    )
  })
})

const SETTINGS_VALID = {
  success: true,
  config: {
    storage_period_basis: 'connection_lifetime',
    storage_period_days: 0,
    controller_name: 'Receiver Org',
    privacy_contact: 'privacy@receiver.example',
    objection_contact: 'object@receiver.example',
    purpose: 'document_exchange',
    legal_basis: 'contract',
    notice_text: 'Our notice.',
    notice_version: 'n-1',
    terms_text: 'Our terms.',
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
const SETTINGS_DRAFT = {
  ...SETTINGS_VALID,
  config: { ...SETTINGS_VALID.config, controller_name: '[DRAFT] Your organisation', notice_version: 'draft-0' },
  draft_fields: ['controller_name', 'notice_version'],
}

function q(id: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${id}"]`)
}

describe('AcceptHandshakeModal — H2/H3, G3, I and J', () => {
  beforeEach(() => {
    getPrivacy.mockReset()
    getPrivacy.mockResolvedValue(SETTINGS_VALID)
    acceptHandshake.mockResolvedValue({ success: true })
  })

  it('G3: storage line from the sender\'s block and the no-expiry line; signed rows read-only with the reason', async () => {
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: { ...PREVIEW, privacy: PRIVACY }, preview_hash: HASH } }))
    const lines = q('accept-overview-lines')?.textContent ?? ''
    expect(lines).toContain('Data storage: 30 days.')
    expect(lines).toContain('This connection does not expire. It stays active until one side revokes it.')
    // J: the other side's rows say why they cannot be edited and carry no pencil.
    expect(q('connect-offer-preview')?.textContent).toContain('Signed by the sender. To change this, the sender must send a new request.')
    expect(q('connect-offer-privacy')?.textContent).toContain('Signed by the sender. To change this, the sender must send a new request.')
    expect(q('connect-offer-preview')?.querySelectorAll('button').length).toBe(0)
    expect(q('connect-offer-privacy')?.querySelectorAll('button').length).toBe(0)
  })

  it('H3 mutual without a block: no privacy section, no placeholder; the no-expiry line still shows', async () => {
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))
    expect(q('connect-offer-privacy')).toBeNull()
    expect(container.textContent).not.toContain('Privacy information from')
    expect(q('accept-overview-lines')?.textContent).toBe('This connection does not expire. It stays active until one side revokes it.')
  })

  it('H3 public offering: "Privacy information from the sender"; the acceptor gets no switch', async () => {
    const pub = { ...PREVIEW, offering_kind: 'public_offering', privacy: PRIVACY }
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: pub, preview_hash: HASH } }))
    expect(q('connect-offer-privacy')?.textContent).toContain('Privacy information from the sender')
    expect(q('accept-attach-privacy-section')).toBeNull()
  })

  it('H2 mutual: the acceptor\'s switch is off by default and nothing is attached', async () => {
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))
    const sw = q('attach-privacy') as HTMLInputElement
    expect(sw).not.toBeNull()
    expect(sw.checked).toBe(false)
    expect(sw.disabled).toBe(false)
    await act(async () => acceptButton().click())
    await flush()
    expect(acceptHandshake.mock.calls[0][3]).not.toHaveProperty('attach_privacy')
  })

  it('H2 mutual: switched on, the accept asks main to attach this side\'s block', async () => {
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))
    await act(async () => (q('attach-privacy') as HTMLInputElement).click())
    expect((q('attach-privacy') as HTMLInputElement).checked).toBe(true)
    expect(q('acceptor-side-row-attach_privacy')?.textContent).toContain('Attached')
    await act(async () => acceptButton().click())
    await flush()
    expect(acceptHandshake.mock.calls[0][3]).toMatchObject({ attach_privacy: true, expected_preview_hash: HASH })
  })

  it('I: draft values block the switch, say so, and offer the editor', async () => {
    getPrivacy.mockResolvedValue(SETTINGS_DRAFT)
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))
    const sw = q('attach-privacy') as HTMLInputElement
    expect(sw.disabled).toBe(true)
    expect(q('attach-privacy-blocked')?.textContent).toContain('still holds draft values')
    await act(async () => (q('attach-privacy-open-editor') as HTMLButtonElement).click())
    await flush()
    expect(q('privacy-offering-editor')).not.toBeNull()
  })

  it('a refusal that names the privacy settings shows the reason and the editor button', async () => {
    acceptHandshake.mockResolvedValue({ success: false, error: 'Privacy information is not ready.', open_privacy_editor: true })
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: PREVIEW, preview_hash: HASH } }))
    await act(async () => (q('attach-privacy') as HTMLInputElement).click())
    await act(async () => acceptButton().click())
    await flush()
    expect(q('accept-error-text')?.textContent).toBe('Privacy information is not ready.')
    expect(q('accept-error-open-privacy-editor')).not.toBeNull()
  })

  it('J: pencils only on the acceptor\'s own fields', async () => {
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: { ...PREVIEW, privacy: PRIVACY }, preview_hash: HASH } }))
    const pencils = Array.from(container.querySelectorAll('[data-testid^="acceptor-side-edit-"]')).map((e) => e.getAttribute('data-testid'))
    expect(pencils).toEqual(['acceptor-side-edit-policy', 'acceptor-side-edit-context', 'acceptor-side-edit-attach_privacy'])
  })

  it('internal: device pencils, no switch, no privacy section', async () => {
    const internalPreview = { ...PREVIEW, bound_definition: { ...PREVIEW.bound_definition, profile_id: 'internal_device' } }
    await render(record({ connect_offer_id: 'offer-1', connect_offer_preview: { preview: internalPreview, preview_hash: HASH } }))
    expect(q('accept-attach-privacy-section')).toBeNull()
    expect(q('acceptor-side-edit-device_name')).not.toBeNull()
    expect(q('acceptor-side-edit-device_role')).not.toBeNull()
    expect(q('acceptor-side-edit-attach_privacy')).toBeNull()
  })
})
