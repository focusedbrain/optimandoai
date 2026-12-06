/**
 * Electron dashboard shim: handshake.accept carries no key material. Main generates and keeps the
 * per-handshake key sets (step 8 removed `beap.getDevicePublicKey` and the ML-KEM HTTP routes).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { acceptHandshake } from '../handshakeRpc'

describe('handshakeRpc shim acceptHandshake — no keys from the renderer', () => {
  const acceptFn = vi.fn()

  beforeEach(() => {
    acceptFn.mockResolvedValue({ success: true, type: 'handshake-accept-result' })
    vi.stubGlobal('window', { handshakeView: { acceptHandshake: acceptFn } } as unknown as Window & typeof globalThis)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('forwards the caller options unchanged, without key fields', async () => {
    const opts = { policy_selections: { cloud_ai: false, internal_ai: false }, expected_preview_hash: 'a'.repeat(64) }
    const res = await acceptHandshake('hs-1', 'reciprocal', 'acct', opts)
    expect(res).toEqual({ success: true, type: 'handshake-accept-result' })
    expect(acceptFn).toHaveBeenCalledWith('hs-1', 'reciprocal', 'acct', opts)
    const sent = acceptFn.mock.calls[0][3] as Record<string, unknown>
    for (const k of ['senderX25519PublicKeyB64', 'senderMlkem768PublicKeyB64', 'senderMlkem768SecretKeyB64']) {
      expect(sent).not.toHaveProperty(k)
    }
  })

  it('works for internal (host/sandbox) accepts without any beap bridge', async () => {
    await acceptHandshake('hs-2', 'reciprocal', '', { device_role: 'sandbox', device_name: 'box' })
    expect(acceptFn).toHaveBeenCalledTimes(1)
  })
})
