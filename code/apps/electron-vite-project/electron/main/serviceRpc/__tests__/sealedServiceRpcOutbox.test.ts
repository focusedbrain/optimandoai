import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  _resetSealedServiceRpcOutboxForTests,
  handleSealedServiceRpcRejection,
  trackSealedServiceRpcSend,
  untrackSealedServiceRpcSend,
} from '../sealedServiceRpcOutbox'

const env = (message_id: string) => ({
  handshake_id: 'hs-1',
  message_id,
  purpose: 'host_ai_request' as const,
  expires_at: Date.now() + 60_000,
})

describe('sealed service RPC outbox (sender side of the reject path)', () => {
  afterEach(() => {
    _resetSealedServiceRpcOutboxForTests()
    vi.restoreAllMocks()
  })

  it('a rejection for a tracked send reaches its flow once, with the typed code', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const onRejected = vi.fn()
    trackSealedServiceRpcSend(env('m1'), onRejected)
    expect(handleSealedServiceRpcRejection('hs-1', 'm1', 'E_SEALED_RPC_BAD_SIGNATURE')).toBe(true)
    expect(onRejected).toHaveBeenCalledWith({
      handshakeId: 'hs-1',
      messageId: 'm1',
      purpose: 'host_ai_request',
      code: 'E_SEALED_RPC_BAD_SIGNATURE',
    })
    expect(handleSealedServiceRpcRejection('hs-1', 'm1', 'E_SEALED_RPC_BAD_SIGNATURE')).toBe(false)
    expect(onRejected).toHaveBeenCalledTimes(1)
  })

  it('a rejection naming another handshake or an unknown message is not ours', () => {
    const onRejected = vi.fn()
    trackSealedServiceRpcSend(env('m2'), onRejected)
    expect(handleSealedServiceRpcRejection('hs-other', 'm2', 'E_X')).toBe(false)
    expect(handleSealedServiceRpcRejection('hs-1', 'm-unknown', 'E_X')).toBe(false)
    expect(onRejected).not.toHaveBeenCalled()
  })

  it('an untyped or malformed reason becomes E_SEALED_RPC_REJECTED_BY_PEER; without a flow hook it is logged as an error', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    trackSealedServiceRpcSend(env('m3'))
    expect(handleSealedServiceRpcRejection('hs-1', 'm3', 'not a code; <script>')).toBe(true)
    expect(err).toHaveBeenCalledWith(expect.stringContaining('rejected_by_peer code=E_SEALED_RPC_REJECTED_BY_PEER'))
  })

  it('a send whose POST failed is no longer tracked', () => {
    const onRejected = vi.fn()
    trackSealedServiceRpcSend(env('m4'), onRejected)
    untrackSealedServiceRpcSend('m4')
    expect(handleSealedServiceRpcRejection('hs-1', 'm4', 'E_X')).toBe(false)
  })
})
