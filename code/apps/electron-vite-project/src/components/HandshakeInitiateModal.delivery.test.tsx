// @vitest-environment jsdom
/**
 * Desktop "Handshake Request" dialog (App.tsx opens it without presetInternal): ticking
 * "Internal handshake" must switch delivery to "Send to my device", and the main button must call
 * handshake.initiate (relay push), not handshake.buildForDownload. build019 built a .beap file
 * instead, so the capsule never reached the relay.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const initiateHandshake = vi.fn()
const buildHandshakeForDownload = vi.fn()
// The shared form imports the extension's RPC module (relative import); in the desktop window it
// reaches main through the chrome shim (VAULT_RPC -> dashboard:vaultRpc). Mock that module.
vi.mock('../../../extension-chromium/src/handshake/handshakeRpc', () => ({
  initiateHandshake: (...a: unknown[]) => initiateHandshake(...a),
  buildHandshakeForDownload: (...a: unknown[]) => buildHandshakeForDownload(...a),
  getPrivacyOfferingSettings: async () => null,
  savePrivacyOfferingSettings: vi.fn(),
}))
vi.mock('@ext/handshake/components/HandshakeContextProfilePicker', () => ({ HandshakeContextProfilePicker: () => null }))
vi.mock('@ext/handshake/buildInitiateContextOptions', () => ({ buildInitiateContextOptions: async () => ({}) }))

import { setExternalMailParkedForTests } from '@shared/externalMail/externalMailSwitch'
import HandshakeInitiateModal from './HandshakeInitiateModal'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const buttons = (text: string) => [...container.querySelectorAll('button')].filter((b) => b.textContent?.includes(text))

/** The main "Send to my device" button (the delivery option card has the same label). */
function lastSendButton(): HTMLButtonElement | null {
  const all = [...container.querySelectorAll('button')].filter((b) => b.textContent?.includes('Send to my device'))
  return all.length ? all[all.length - 1] : null
}

async function click(el: HTMLElement | null | undefined): Promise<void> {
  if (!el) throw new Error('element not found')
  await act(async () => el.click())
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

async function render(props: { presetInternal?: boolean } = {}): Promise<void> {
  await act(async () => {
    root.render(<HandshakeInitiateModal onClose={() => {}} {...props} />)
  })
  await flush()
  await flush()
}

beforeEach(() => {
  initiateHandshake.mockReset()
  buildHandshakeForDownload.mockReset()
  setExternalMailParkedForTests(true)
  const w = window as unknown as Record<string, unknown>
  w.auth = { getStatus: async () => ({ email: 'me@example.com' }) }
  w.handshakeView = { getVaultStatus: async () => ({ isUnlocked: true, name: 'Vault', canUseHsContextProfiles: false }) }
  w.orchestratorMode = {
    getDeviceInfo: async () => ({ pairingCode: '111111', deviceName: 'Windows host', instanceId: 'instance-1', mode: 'host' }),
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  setExternalMailParkedForTests(null)
  const w = window as unknown as Record<string, unknown>
  delete w.auth
  delete w.handshakeView
  delete w.orchestratorMode
})

async function sendToMyDevice(): Promise<void> {
  typePairingCode('222222')
  await click(lastSendButton())
}

describe('HandshakeInitiateModal: internal handshakes are sent through the relay', () => {
  it('opened as non-internal, then "Internal handshake" ticked: the main button calls handshake.initiate', async () => {
    await render()
    expect(buttons('Download capsule')).toHaveLength(1)
    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement
    await click(checkbox)
    await flush()
    expect(checkbox.checked).toBe(true)
    expect(buttons('Download capsule')).toHaveLength(0)

    initiateHandshake.mockResolvedValue({ success: true, handshake_id: 'hs-1', relay_delivery: 'pushed_live' })
    await sendToMyDevice()
    expect(initiateHandshake).toHaveBeenCalledTimes(1)
    expect(buildHandshakeForDownload).not.toHaveBeenCalled()
    expect(initiateHandshake.mock.calls[0][3]).toMatchObject({
      profile_id: 'internal_device',
      device_role: 'host',
      device_name: 'Windows host',
      counterparty_pairing_code: '222222',
    })
  })

  it('opened with presetInternal: same result', async () => {
    await render({ presetInternal: true })
    expect(buttons('Download capsule')).toHaveLength(0)
    initiateHandshake.mockResolvedValue({ success: true, handshake_id: 'hs-2', relay_delivery: 'queued_recipient_offline' })
    await sendToMyDevice()
    expect(initiateHandshake).toHaveBeenCalledTimes(1)
    expect(buildHandshakeForDownload).not.toHaveBeenCalled()
  })

  it('a relay error stays an error in the dialog, not "sent"', async () => {
    await render({ presetInternal: true })
    initiateHandshake.mockResolvedValue({
      success: true,
      handshake_id: 'hs-3',
      relay_delivery: 'coordination_unavailable',
      relay_error: 'the relay answered HTTP 503',
    })
    await sendToMyDevice()
    expect(q('handshake-delivery-title')).toBeNull()
    expect(container.textContent).toContain('was not delivered to your other device: the relay answered HTTP 503')
    expect(container.textContent).not.toContain('Delivered to your other device')
  })
})
