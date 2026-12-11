// @vitest-environment jsdom
/**
 * Delivery mode of the send form for internal handshakes (build019 bug): a form that mounted as
 * non-internal kept "Email as attachment" after "Internal handshake" was ticked, so the main
 * button built a .beap file (handshake.buildForDownload) and nothing was pushed to the relay.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const initiateHandshake = vi.fn()
const buildHandshakeForDownload = vi.fn()
vi.mock('../../handshakeRpc', () => ({
  initiateHandshake: (...a: unknown[]) => initiateHandshake(...a),
  buildHandshakeForDownload: (...a: unknown[]) => buildHandshakeForDownload(...a),
  getPrivacyOfferingSettings: async () => null,
  savePrivacyOfferingSettings: async () => ({ success: true }),
}))
vi.mock('../../../vault/api', () => ({ getVaultStatus: async () => ({ isUnlocked: true }) }))
vi.mock('../HandshakeContextProfilePicker', () => ({ HandshakeContextProfilePicker: () => null }))
vi.mock('../../buildInitiateContextOptions', () => ({ buildInitiateContextOptions: async () => ({}) }))

import { setExternalMailParkedForTests } from '@shared/externalMail/externalMailSwitch'
import { SendHandshakeDelivery } from '../SendHandshakeDelivery'
import { resolveDeliveryMode } from '../../deliveryMode'

let container: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const button = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) ?? null

const INTERNAL_PROPS = {
  isInternalHandshake: true,
  lockedRecipientEmail: 'me@example.com',
  deviceName: 'Windows host',
  deviceRole: 'host' as const,
  localPairingCode: '111111',
  localInstanceId: 'instance-1',
}

async function render(props: Record<string, unknown>): Promise<void> {
  await act(async () => {
    root.render(<SendHandshakeDelivery emailAccounts={[]} fromAccountId="" {...props} />)
  })
  await flush()
}

function typePairingCode(code: string): void {
  const input = q('internal-counterparty-pairing-code') as HTMLInputElement
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, code)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** The main "Send to my device" button (the delivery option card has the same label). */
function lastSendButton(): HTMLButtonElement | null {
  const all = [...container.querySelectorAll('button')].filter((b) => b.textContent?.includes('Send to my device'))
  return all.length ? all[all.length - 1] : null
}

async function click(el: HTMLElement | null): Promise<void> {
  if (!el) throw new Error('element not found')
  await act(async () => el.click())
  await flush()
}

beforeEach(() => {
  initiateHandshake.mockReset()
  buildHandshakeForDownload.mockReset()
  setExternalMailParkedForTests(true)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  setExternalMailParkedForTests(null)
})

describe('resolveDeliveryMode (single source of truth)', () => {
  it('internal is relay unless the download was chosen for the internal form', () => {
    expect(resolveDeliveryMode(true, null)).toBe('relay')
    expect(resolveDeliveryMode(true, { internal: false, mode: 'attachment' })).toBe('relay')
    expect(resolveDeliveryMode(true, { internal: false, mode: 'api' })).toBe('relay')
    expect(resolveDeliveryMode(true, { internal: true, mode: 'attachment' })).toBe('attachment')
    expect(resolveDeliveryMode(true, { internal: true, mode: 'api' })).toBe('relay')
  })

  it('non-internal never uses the relay', () => {
    expect(resolveDeliveryMode(false, null)).toBe('attachment')
    expect(resolveDeliveryMode(false, { internal: true, mode: 'relay' })).toBe('attachment')
    expect(resolveDeliveryMode(false, { internal: false, mode: 'api' })).toBe('api')
  })
})

describe('SendHandshakeDelivery: internal handshakes push through the relay', () => {
  it('mounted as non-internal, then made internal: mode is relay and the main button calls handshake.initiate', async () => {
    await render({ isInternalHandshake: false })
    expect(button('Download capsule')).not.toBeNull()
    // The user explicitly picks "Email as attachment" before ticking "Internal handshake".
    await click(button('Email as attachment'))

    await render(INTERNAL_PROPS)
    expect(button('Download capsule')).toBeNull()
    const send = button('Send to my device')
    expect(send?.tagName).toBe('BUTTON')

    initiateHandshake.mockResolvedValue({ success: true, handshake_id: 'hs-1', relay_delivery: 'pushed_live' })
    typePairingCode('222222')
    await click(lastSendButton())
    expect(initiateHandshake).toHaveBeenCalledTimes(1)
    expect(buildHandshakeForDownload).not.toHaveBeenCalled()
    expect(initiateHandshake.mock.calls[0][3]).toMatchObject({ counterparty_pairing_code: '222222', device_role: 'host' })
    expect(q('handshake-delivery-title')?.textContent).toBe('Delivered to your other device')
  })

  it('opened as internal from the start: same result', async () => {
    await render(INTERNAL_PROPS)
    initiateHandshake.mockResolvedValue({ success: true, handshake_id: 'hs-2', relay_delivery: 'queued_recipient_offline' })
    typePairingCode('222222')
    await click(lastSendButton())
    expect(initiateHandshake).toHaveBeenCalledTimes(1)
    expect(buildHandshakeForDownload).not.toHaveBeenCalled()
    expect(q('handshake-delivery-title')?.textContent).toBe('Queued for your other device')
  })

  it('a relay error is shown as an error with the next step, never as "sent"', async () => {
    await render(INTERNAL_PROPS)
    initiateHandshake.mockResolvedValue({
      success: true,
      handshake_id: 'hs-3',
      relay_delivery: 'coordination_unavailable',
      relay_error: 'the relay answered HTTP 503',
    })
    typePairingCode('222222')
    await click(lastSendButton())
    expect(q('handshake-delivery-title')).toBeNull()
    expect(q('handshake-delivery-result')).toBeNull()
    expect(container.textContent).toContain('was not delivered to your other device: the relay answered HTTP 503')
    expect(container.textContent).toContain('then send again')
  })

  it('a relay send with no delivery result is an error too', async () => {
    await render(INTERNAL_PROPS)
    initiateHandshake.mockResolvedValue({ success: true, handshake_id: 'hs-4' })
    typePairingCode('222222')
    await click(lastSendButton())
    expect(q('handshake-delivery-title')).toBeNull()
    expect(container.textContent).toContain('the relay reported no delivery result')
  })

  it('the .beap download stays available as an explicit choice and says nothing was sent', async () => {
    await render(INTERNAL_PROPS)
    await click(button('Email as attachment'))
    buildHandshakeForDownload.mockResolvedValue({ success: true, handshake_id: 'hs-5', capsule_json: '{}' })
    const createObjectURL = vi.fn(() => 'blob:x')
    Object.assign(URL, { createObjectURL, revokeObjectURL: () => {} })
    typePairingCode('222222')
    await click(button('Download capsule'))
    expect(buildHandshakeForDownload).toHaveBeenCalledTimes(1)
    expect(initiateHandshake).not.toHaveBeenCalled()
    expect(q('handshake-delivery-title')?.textContent).toBe('Capsule file created')
    expect(q('handshake-delivery-result')?.textContent).toContain('Nothing was sent to your other device.')
  })
})
