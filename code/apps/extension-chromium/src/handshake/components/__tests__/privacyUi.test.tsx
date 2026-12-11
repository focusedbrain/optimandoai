// @vitest-environment jsdom
/**
 * H1/H3, I and J outside the accept dialogs:
 *   - the send overview (same rows the receiver sees, "Not configured", pencils, never stale);
 *   - the send form's "Attach privacy information" switch, its draft guard and the refusal
 *     that opens the editor;
 *   - the formed handshake's privacy sections (none / initiator / acceptor / both) and the
 *     initiator's one-time notice;
 *   - the editor: every settings field, hashes read-only, saves the values only.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const initiateHandshake = vi.fn()
const buildHandshakeForDownload = vi.fn()
const getPrivacy = vi.fn()
const savePrivacy = vi.fn()
vi.mock('../../handshakeRpc', () => ({
  initiateHandshake: (...a: unknown[]) => initiateHandshake(...a),
  buildHandshakeForDownload: (...a: unknown[]) => buildHandshakeForDownload(...a),
  getPrivacyOfferingSettings: (...a: unknown[]) => getPrivacy(...a),
  savePrivacyOfferingSettings: (...a: unknown[]) => savePrivacy(...a),
}))
vi.mock('../../../vault/api', () => ({ getVaultStatus: async () => ({ isUnlocked: true }) }))
vi.mock('../HandshakeContextProfilePicker', () => ({ HandshakeContextProfilePicker: () => null }))
vi.mock('../../buildInitiateContextOptions', () => ({ buildInitiateContextOptions: async () => ({}) }))

import { setExternalMailParkedForTests } from '@shared/externalMail/externalMailSwitch'
import { SendHandshakeDelivery } from '../SendHandshakeDelivery'
import { sendOverviewLines, sendOverviewRows, type SendOverviewInput } from '../SendOverview'
import { HandshakePrivacySections, handshakePrivacySections, takeOtherSideAttachedNotice } from '../HandshakePrivacySections'
import { PrivacyOfferingEditor } from '../PrivacyOfferingEditor'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NO_EXPIRY = 'This connection does not expire. It stays active until one side revokes it.'
const LIFETIME_LINE = 'Data storage: for as long as this connection exists; deleted after it is revoked.'

const SETTINGS_VALID = {
  success: true as const,
  config: {
    storage_period_basis: 'connection_lifetime' as const,
    storage_period_days: 0,
    controller_name: 'Sender Org',
    privacy_contact: 'privacy@sender.example',
    objection_contact: 'object@sender.example',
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
  lists: { purpose: ['document_exchange', 'support'], legal_basis: ['contract', 'consent'], storage_period_basis: ['connection_lifetime', 'fixed_days'] },
  limits: { controller_name: 200 },
}
const SETTINGS_DRAFT = {
  ...SETTINGS_VALID,
  config: { ...SETTINGS_VALID.config, controller_name: '[DRAFT] Your organisation', terms_version: 'draft-0' },
  draft_fields: ['controller_name', 'terms_version'],
}

function overviewInput(extra: Partial<SendOverviewInput> = {}): SendOverviewInput {
  return {
    isInternal: false,
    recipientEmail: 'bob@example.org',
    recipientLocked: false,
    pairingCode: '',
    deviceName: '',
    deviceRole: '',
    deliveryLabel: 'Email as attachment (.beap file)',
    contextSummary: 'None',
    policyLabel: '',
    attachPrivacy: false,
    privacy: SETTINGS_VALID,
    ...extra,
  }
}

describe('J: sendOverviewRows / sendOverviewLines', () => {
  it('internal: the internal note, no privacy rows, unconfigured pairing code marked with a pencil', () => {
    const input = overviewInput({ isInternal: true, deviceName: 'Host PC', deviceRole: 'host' })
    const rows = sendOverviewRows(input)
    expect(rows.find((r) => r.key === 'pairing_code')).toMatchObject({ value: 'Not configured', notConfigured: true, edit: 'pairing_code' })
    expect(rows.find((r) => r.key === 'this_device')?.value).toBe('Host PC · host')
    expect(rows.some((r) => r.key.startsWith('privacy') || r.key === 'attach_privacy')).toBe(false)
    const lines = sendOverviewLines(input)
    expect(lines[0]).toContain('Internal connection between your own devices')
    expect(lines).toContain(NO_EXPIRY)
  })

  it('mutual without a block: "Not attached" with a pencil, no privacy rows, no storage line', () => {
    const input = overviewInput()
    const rows = sendOverviewRows(input)
    expect(rows.find((r) => r.key === 'attach_privacy')).toMatchObject({ value: 'Not attached', edit: 'attach_privacy' })
    expect(rows.some((r) => r.key.startsWith('privacy_'))).toBe(false)
    expect(sendOverviewLines(input)).toEqual([NO_EXPIRY])
  })

  it('mutual with the block: the receiver\'s rows, each with a pencil to the editor, and the storage line', () => {
    const input = overviewInput({ attachPrivacy: true })
    const rows = sendOverviewRows(input)
    expect(rows.find((r) => r.key === 'privacy_controller_name')).toMatchObject({ value: 'Sender Org', edit: 'privacy_editor' })
    expect(rows.find((r) => r.key === 'privacy_storage')?.value).toBe('for as long as this connection exists; deleted after it is revoked.')
    expect(sendOverviewLines(input)).toEqual([LIFETIME_LINE, NO_EXPIRY])
  })

  it('draft values show as "Not configured" next to a pencil', () => {
    const rows = sendOverviewRows(overviewInput({ attachPrivacy: true, privacy: SETTINGS_DRAFT }))
    expect(rows.find((r) => r.key === 'privacy_controller_name')).toMatchObject({ value: 'Not configured', notConfigured: true, edit: 'privacy_editor' })
    expect(rows.find((r) => r.key === 'privacy_terms_version')).toMatchObject({ value: 'Not configured', notConfigured: true })
  })

  it('recipient: empty is "Not configured"; a locked recipient has no pencil', () => {
    expect(sendOverviewRows(overviewInput({ recipientEmail: '' })).find((r) => r.key === 'recipient')).toMatchObject({ value: 'Not configured', edit: 'recipient' })
    expect(sendOverviewRows(overviewInput({ recipientLocked: true })).find((r) => r.key === 'recipient')?.edit).toBeUndefined()
  })
})

let container: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null

beforeEach(() => {
  initiateHandshake.mockReset()
  buildHandshakeForDownload.mockReset()
  getPrivacy.mockReset()
  savePrivacy.mockReset()
  getPrivacy.mockResolvedValue(SETTINGS_VALID)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
  setExternalMailParkedForTests(null)
})

async function renderSend(props: Record<string, unknown> = {}): Promise<void> {
  setExternalMailParkedForTests(true)
  await act(async () => {
    root.render(<SendHandshakeDelivery emailAccounts={[]} {...props} />)
  })
  await flush()
}

function setInput(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function clickDownload(): Promise<void> {
  const btn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Download capsule'))
  if (!btn) throw new Error('Download button not found')
  await act(async () => btn.click())
  await flush()
}

describe('SendHandshakeDelivery — H1, I, J', () => {
  it('the overview follows every edit (no stale overview)', async () => {
    await renderSend()
    expect(q('send-overview-row-recipient')?.textContent).toContain('Not configured')
    setInput(container.querySelector('input[type="email"]') as HTMLInputElement, 'carol@example.org')
    expect(q('send-overview-row-recipient')?.textContent).toContain('carol@example.org')
    await act(async () => (q('attach-privacy') as HTMLInputElement).click())
    expect(q('send-overview-row-attach_privacy')?.textContent).toContain('Attached')
    expect(q('send-overview-row-privacy_controller_name')?.textContent).toContain('Sender Org')
    expect(q('send-overview')?.textContent).toContain(LIFETIME_LINE)
  })

  it('the recipient pencil focuses the recipient field', async () => {
    await renderSend()
    await act(async () => (q('send-overview-edit-recipient') as HTMLButtonElement).click())
    expect(document.activeElement).toBe(container.querySelector('input[type="email"]'))
  })

  it('mutual, switch off (default): the capsule is built without a block', async () => {
    buildHandshakeForDownload.mockResolvedValue({ success: false, error: 'stop here' })
    await renderSend()
    expect((q('attach-privacy') as HTMLInputElement).checked).toBe(false)
    setInput(container.querySelector('input[type="email"]') as HTMLInputElement, 'carol@example.org')
    await clickDownload()
    expect(buildHandshakeForDownload).toHaveBeenCalledTimes(1)
    expect(buildHandshakeForDownload.mock.calls[0]![2]).not.toHaveProperty('attach_privacy')
  })

  it('mutual, switch on: main is asked to attach this side\'s block', async () => {
    buildHandshakeForDownload.mockResolvedValue({ success: false, error: 'stop here' })
    await renderSend()
    setInput(container.querySelector('input[type="email"]') as HTMLInputElement, 'carol@example.org')
    await act(async () => (q('attach-privacy') as HTMLInputElement).click())
    await clickDownload()
    expect(buildHandshakeForDownload.mock.calls[0]![2]).toMatchObject({ attach_privacy: true })
  })

  it('I: draft values block the switch, say so, and the button opens the editor', async () => {
    getPrivacy.mockResolvedValue(SETTINGS_DRAFT)
    await renderSend()
    expect((q('attach-privacy') as HTMLInputElement).disabled).toBe(true)
    expect(q('attach-privacy-blocked')?.textContent).toContain('still holds draft values')
    await act(async () => (q('attach-privacy-open-editor') as HTMLButtonElement).click())
    await flush()
    expect(q('privacy-offering-editor')).not.toBeNull()
  })

  it('a refusal from main that names the privacy settings shows the reason and the editor button', async () => {
    buildHandshakeForDownload.mockResolvedValue({
      success: false,
      error: 'Your privacy information still holds draft values.',
      code: 'PRIVACY_SETTINGS_DRAFT',
      open_privacy_editor: true,
    })
    await renderSend()
    setInput(container.querySelector('input[type="email"]') as HTMLInputElement, 'carol@example.org')
    await act(async () => (q('attach-privacy') as HTMLInputElement).click())
    await clickDownload()
    expect(q('send-error-text')?.textContent).toBe('Your privacy information still holds draft values.')
    expect(q('send-error-open-privacy-editor')).not.toBeNull()
  })

  it('internal: no switch, never blocked by the privacy settings', async () => {
    getPrivacy.mockResolvedValue(SETTINGS_DRAFT)
    await renderSend({ isInternalHandshake: true, deviceName: 'Host PC', deviceRole: 'host', localInstanceId: 'dev-1', localPairingCode: '111222', lockedRecipientEmail: 'me@example.com' })
    expect(q('attach-privacy')).toBeNull()
    expect(q('send-overview-internal-note')).not.toBeNull()
    expect(q('send-overview')?.textContent).not.toContain('Privacy information')
  })
})

const BLOCK_A = {
  controller_name: 'Initiator Org',
  privacy_contact: 'privacy@a.example',
  purpose: 'document_exchange',
  legal_basis: 'contract',
  storage_period_basis: 'connection_lifetime',
  storage_place: 'provider_relay',
  objection_contact: 'object@a.example',
  notice_text: 'Notice A.',
  notice_version: 'n-a',
  notice_hash: 'a'.repeat(64),
  terms_version: 't-a',
  terms_hash: 'b'.repeat(64),
}
const BLOCK_B = { ...BLOCK_A, controller_name: 'Acceptor Org', storage_period_basis: 'fixed_days', storage_period_days: 14 }

function sectionsInput(kind: 'internal' | 'public_offering' | 'mutual', initiator: unknown, acceptor: unknown, localRole: 'initiator' | 'acceptor' = 'initiator') {
  return {
    handshakeId: 'hs-1',
    localRole,
    initiatorParty: 'alice@a.example',
    acceptorParty: 'bob@b.example',
    blocks: { offering_kind: kind, initiator: initiator as Record<string, unknown> | null, acceptor: acceptor as Record<string, unknown> | null },
  }
}

describe('H3: the formed handshake\'s privacy sections', () => {
  it('none, initiator only, acceptor only, both; internal never; public "from the sender"', () => {
    expect(handshakePrivacySections(sectionsInput('mutual', null, null))).toEqual([])
    expect(handshakePrivacySections(sectionsInput('mutual', BLOCK_A, null)).map((s) => s.title)).toEqual(['Privacy information from alice@a.example'])
    expect(handshakePrivacySections(sectionsInput('mutual', null, BLOCK_B)).map((s) => s.title)).toEqual(['Privacy information from bob@b.example'])
    expect(handshakePrivacySections(sectionsInput('mutual', BLOCK_A, BLOCK_B)).map((s) => s.title)).toEqual([
      'Privacy information from alice@a.example',
      'Privacy information from bob@b.example',
    ])
    expect(handshakePrivacySections(sectionsInput('internal', BLOCK_A, BLOCK_B))).toEqual([])
    expect(handshakePrivacySections(sectionsInput('public_offering', BLOCK_A, null)).map((s) => s.title)).toEqual(['Privacy information from the sender'])
  })

  it('mutual without blocks renders nothing (no placeholder)', async () => {
    await act(async () => {
      root.render(<HandshakePrivacySections input={sectionsInput('mutual', null, null)} colors={{ text: '#000', muted: '#555', border: '#ccc', background: '#fff', warn: '#b45309' }} />)
    })
    expect(container.innerHTML).toBe('')
  })

  it('both blocks: two read-only sections with their storage lines', async () => {
    await act(async () => {
      root.render(<HandshakePrivacySections input={sectionsInput('mutual', BLOCK_A, BLOCK_B, 'acceptor')} colors={{ text: '#000', muted: '#555', border: '#ccc', background: '#fff', warn: '#b45309' }} />)
    })
    expect(q('handshake-privacy-initiator')?.textContent).toContain('Initiator Org')
    expect(q('handshake-privacy-initiator')?.textContent).toContain('for as long as this connection exists')
    expect(q('handshake-privacy-acceptor')?.textContent).toContain('Acceptor Org')
    expect(q('handshake-privacy-acceptor')?.textContent).toContain('14 days.')
    expect(container.querySelectorAll('input, button, a').length).toBe(0)
    // The acceptor attached it themself: no notice for them.
    expect(q('other-side-attached-privacy-notice')).toBeNull()
  })

  it('the initiator sees "The other side attached privacy information" once, with no confirmation step', async () => {
    const colors = { text: '#000', muted: '#555', border: '#ccc', background: '#fff', warn: '#b45309' }
    await act(async () => {
      root.render(<HandshakePrivacySections input={sectionsInput('mutual', null, BLOCK_B)} colors={colors} />)
    })
    expect(q('other-side-attached-privacy-notice')?.textContent).toBe('The other side attached privacy information')
    expect(container.querySelectorAll('button, input').length).toBe(0)
    act(() => root.unmount())
    root = createRoot(container)
    await act(async () => {
      root.render(<HandshakePrivacySections input={sectionsInput('mutual', null, BLOCK_B)} colors={colors} />)
    })
    expect(q('other-side-attached-privacy-notice')).toBeNull()
    expect(q('handshake-privacy-acceptor')).not.toBeNull()
  })

  it('takeOtherSideAttachedNotice: true once per handshake; without storage it still shows', () => {
    const m = new Map<string, string>()
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }
    expect(takeOtherSideAttachedNotice('hs-9', store)).toBe(true)
    expect(takeOtherSideAttachedNotice('hs-9', store)).toBe(false)
    expect(takeOtherSideAttachedNotice('hs-10', store)).toBe(true)
    expect(takeOtherSideAttachedNotice('hs-11', null)).toBe(true)
  })
})

describe('I: the privacy settings editor', () => {
  it('edits every field, shows hashes read-only, and saves the values only', async () => {
    savePrivacy.mockResolvedValue({ ...SETTINGS_VALID, config: { ...SETTINGS_VALID.config, controller_name: 'New Org' } })
    const rpc = { load: getPrivacy, save: savePrivacy }
    await act(async () => {
      root.render(<PrivacyOfferingEditor onClose={() => {}} rpc={rpc} />)
    })
    await flush()
    for (const f of ['controller_name', 'privacy_contact', 'objection_contact', 'purpose', 'legal_basis', 'notice_text', 'notice_version', 'terms_text', 'terms_version']) {
      expect(q(`privacy-field-${f}`), f).not.toBeNull()
    }
    expect(q('privacy-field-storage_period_basis-connection_lifetime')).not.toBeNull()
    expect(q('privacy-field-storage_period_basis-fixed_days')).not.toBeNull()
    // Hashes are computed, shown, never an input.
    expect(q('privacy-computed-notice-hash')?.tagName).toBe('CODE')
    expect(container.querySelector('input[data-testid*="hash"], textarea[data-testid*="hash"]')).toBeNull()

    setInput(q('privacy-field-controller_name') as HTMLInputElement, 'New Org')
    await act(async () => (q('privacy-editor-save') as HTMLButtonElement).click())
    await flush()
    const saved = savePrivacy.mock.calls[0]![0] as Record<string, unknown>
    expect(saved.controller_name).toBe('New Org')
    expect(saved).not.toHaveProperty('notice_hash')
    expect(saved).not.toHaveProperty('terms_hash')
    // connection_lifetime carries no day count.
    expect(saved).not.toHaveProperty('storage_period_days')
    expect(q('privacy-editor-saved')).not.toBeNull()
  })

  it('a refused save names the reason; draft fields are marked', async () => {
    getPrivacy.mockResolvedValue(SETTINGS_DRAFT)
    savePrivacy.mockResolvedValue({ success: false, error: 'controller_name is required', field: 'controller_name' })
    await act(async () => {
      root.render(<PrivacyOfferingEditor onClose={() => {}} rpc={{ load: getPrivacy, save: savePrivacy }} />)
    })
    await flush()
    expect(q('privacy-editor-draft')).not.toBeNull()
    expect(q('privacy-field-draft-controller_name')).not.toBeNull()
    await act(async () => (q('privacy-editor-save') as HTMLButtonElement).click())
    await flush()
    expect(q('privacy-editor-save-error')?.textContent).toContain('controller_name is required')
  })
})
