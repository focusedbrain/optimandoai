/**
 * Sealed service RPC v3 dispatch: reject plaintext poll messages, open each capsule exactly once
 * (real seal/open with the pair ledgers), ack exactly once, route by the signed purpose to exactly
 * one handler. Capsules that fail any receiver check reach no handler.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { b64uDecode, b64uEncode } from '@repo/wr-crypto'
import { INGESTION_POLL_SCHEMA_VERSION } from '../wire'
import {
  SEALED_SERVICE_RPC_CAPSULE_TYPE,
  sealServiceRpc,
  type SealedServiceRpcEnvelope,
  type ServiceRpcPurpose,
} from '../../../serviceRpc/sealedServiceRpc'
import {
  HOST_DEVICE,
  PAIR_HID,
  SANDBOX_DEVICE,
  makeServiceRpcV3Pair,
} from '../../../serviceRpc/__tests__/serviceRpcV3Pair'
import type { IngestionPollRelayCapsuleContext } from '../relayCapsuleHandler'

const getInstanceId = vi.hoisted(() => vi.fn(() => 'dev-host-1'))

const handlers = vi.hoisted(() => {
  const mk = () => vi.fn(async (..._args: unknown[]) => ({ ok: true }) as { ok: boolean; code?: string; message?: string })
  return {
    host_ai_request: mk(),
    host_ai_response: mk(),
    host_ai_signal: mk(),
    ingestion_poll_request: mk(),
    ingestion_poll_result: mk(),
    mail_delivery: mk(),
    mail_delivery_ack: mk(),
  }
})

vi.mock('../../../orchestrator/orchestratorModeStore', () => ({
  getInstanceId: () => getInstanceId(),
}))
vi.mock('../relayCapsuleHandler', () => ({
  handleIngestionPollRelayRequest: (...a: unknown[]) => handlers.ingestion_poll_request(...a),
}))
vi.mock('../relayResultCapsuleHandler', () => ({
  handleIngestionPollRelayResult: (...a: unknown[]) => handlers.ingestion_poll_result(...a),
}))
vi.mock('../../../internalInference/hostAiSealedInferenceRelayHandler', () => ({
  handleHostAiSealedInferenceRequest: (...a: unknown[]) => handlers.host_ai_request(...a),
}))
vi.mock('../../../internalInference/hostAiSealedInferenceRelayResultHandler', () => ({
  handleHostAiSealedInferenceResult: (...a: unknown[]) => handlers.host_ai_response(...a),
}))
vi.mock('../../../internalInference/hostAiUnifiedServiceRpcRelayHandler', () => ({
  handleHostAiUnifiedServiceRpc: (...a: unknown[]) => handlers.host_ai_signal(...a),
}))
vi.mock('../../sandboxDelivery/relayDeliveryHostHandler', () => ({
  handleSandboxEmailDelivery: (...a: unknown[]) => handlers.mail_delivery(...a),
}))
vi.mock('../../sandboxDelivery/relayDelivery', () => ({
  handleSandboxEmailDeliveryAck: (...a: unknown[]) => handlers.mail_delivery_ack(...a),
}))

import { tryHandleSealedServiceRpcRelayCapsule } from '../sealedServiceRpcRelayDispatch'

/** Purpose → direction and an inner type the sealer accepts for it. */
const CASES: ReadonlyArray<{ purpose: ServiceRpcPurpose; innerType: string; from: 'host' | 'sandbox' }> = [
  { purpose: 'host_ai_request', innerType: 'host_ai_inference_request_v1', from: 'sandbox' },
  { purpose: 'host_ai_response', innerType: 'host_ai_inference_result_v1', from: 'host' },
  { purpose: 'host_ai_signal', innerType: 'host_ai_p2p_signal_v1', from: 'host' },
  { purpose: 'ingestion_poll_request', innerType: 'ingestion_poll_request', from: 'host' },
  { purpose: 'ingestion_poll_result', innerType: 'ingestion_poll_result', from: 'sandbox' },
  { purpose: 'mail_delivery', innerType: 'sandbox_email_delivery', from: 'sandbox' },
  { purpose: 'mail_delivery_ack', innerType: 'sandbox_email_delivery_ack', from: 'host' },
]

describe('tryHandleSealedServiceRpcRelayCapsule (v3 dispatch)', () => {
  let sandboxDb: any
  let hostDb: any

  function seal(from: 'host' | 'sandbox', purpose: ServiceRpcPurpose, inner: Record<string, unknown>): SealedServiceRpcEnvelope {
    const r = sealServiceRpc(from === 'host' ? hostDb : sandboxDb, {
      handshake_id: PAIR_HID,
      sender_device_id: from === 'host' ? HOST_DEVICE : SANDBOX_DEVICE,
      receiver_device_id: from === 'host' ? SANDBOX_DEVICE : HOST_DEVICE,
      purpose,
      plaintextJson: inner,
    })
    if (!r.ok) throw new Error(`${r.code} ${r.message}`)
    return JSON.parse(JSON.stringify(r.envelope))
  }

  /** Context as the coordination WS builds it on the receiving device. */
  function ctxOn(receiver: 'host' | 'sandbox', capsule: object, relayMessageId: string): IngestionPollRelayCapsuleContext {
    getInstanceId.mockReturnValue(receiver === 'host' ? HOST_DEVICE : SANDBOX_DEVICE)
    return {
      relayMessageId,
      capsule: capsule as Record<string, unknown>,
      db: receiver === 'host' ? hostDb : sandboxDb,
      ssoSession: { wrdesk_user_id: 'u1' } as never,
      sendAck: vi.fn(),
      getOidcToken: async () => 'tok',
      rejectToSender: vi.fn(),
    }
  }

  function totalHandlerCalls(): number {
    return Object.values(handlers).reduce((n, h) => n + h.mock.calls.length, 0)
  }

  beforeEach(() => {
    ;({ sandboxDb, hostDb } = makeServiceRpcV3Pair())
    getInstanceId.mockReturnValue(HOST_DEVICE)
    for (const h of Object.values(handlers)) {
      h.mockReset()
      h.mockResolvedValue({ ok: true })
    }
  })

  it('rejects plaintext ingestion_poll_result on relay (INV-ENCRYPT): acked, no handler', async () => {
    const ctx = ctxOn('host', {
      type: 'ingestion_poll_result',
      schema_version: INGESTION_POLL_SCHEMA_VERSION,
      request_id: 'req-plain',
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      target_device_id: HOST_DEVICE,
      created_at: new Date().toISOString(),
      account_id: 'acc-1',
      poll_status: 'ok',
      fetched: 1,
      depackaged: 1,
      delivered: 1,
      held: 0,
    }, 'relay-plain')

    await tryHandleSealedServiceRpcRelayCapsule(ctx)

    expect(ctx.sendAck).toHaveBeenCalledTimes(1)
    expect(ctx.sendAck).toHaveBeenCalledWith(['relay-plain'])
    expect(totalHandlerCalls()).toBe(0)
  })

  it('ignores capsules that are not sealed service RPC (no ack, no handler)', async () => {
    const ctx = ctxOn('host', { capsule_type: 'context_sync', handshake_id: PAIR_HID }, 'relay-other')
    await tryHandleSealedServiceRpcRelayCapsule(ctx)
    expect(ctx.sendAck).not.toHaveBeenCalled()
    expect(totalHandlerCalls()).toBe(0)
  })

  for (const c of CASES) {
    it(`routes purpose ${c.purpose} to exactly its handler, opened once and acked once`, async () => {
      const env = seal(c.from, c.purpose, { type: c.innerType, request_id: `req-${c.purpose}` })
      const ctx = ctxOn(c.from === 'host' ? 'sandbox' : 'host', env, `relay-${c.purpose}`)
      handlers[c.purpose].mockImplementation(async () => {
        // The dispatcher acks after opening, before the flow handler runs.
        expect(ctx.sendAck).toHaveBeenCalledTimes(1)
        return { ok: true }
      })

      await tryHandleSealedServiceRpcRelayCapsule(ctx)

      expect(ctx.sendAck).toHaveBeenCalledTimes(1)
      expect(ctx.sendAck).toHaveBeenCalledWith([`relay-${c.purpose}`])
      expect(handlers[c.purpose]).toHaveBeenCalledTimes(1)
      expect(totalHandlerCalls()).toBe(1)
      const [hCtx, opened] = handlers[c.purpose].mock.calls[0] as [IngestionPollRelayCapsuleContext, any]
      expect(hCtx).toBe(ctx)
      expect(opened.ok).toBe(true)
      expect(opened.envelope.purpose).toBe(c.purpose)
      expect(opened.envelope.message_id).toBe(env.message_id)
      expect(opened.innerType).toBe(c.innerType)
      expect(opened.inner).toMatchObject({ type: c.innerType, request_id: `req-${c.purpose}` })
      expect(opened.record.handshake_id).toBe(PAIR_HID)
    })
  }

  it('a tampered capsule is rejected: acked once, no handler runs', async () => {
    const env = seal('sandbox', 'ingestion_poll_result', { type: 'ingestion_poll_result', request_id: 'req-t' })
    const ct = b64uDecode(env.ct)
    ct[0] ^= 0x01
    const ctx = ctxOn('host', { ...env, ct: b64uEncode(ct) }, 'relay-tampered')

    await tryHandleSealedServiceRpcRelayCapsule(ctx)

    expect(ctx.sendAck).toHaveBeenCalledTimes(1)
    expect(ctx.sendAck).toHaveBeenCalledWith(['relay-tampered'])
    expect(totalHandlerCalls()).toBe(0)
    // Never ack-and-drop: the sender gets the typed code for its message_id.
    expect(ctx.rejectToSender).toHaveBeenCalledTimes(1)
    expect(ctx.rejectToSender).toHaveBeenCalledWith({
      handshakeId: PAIR_HID,
      messageId: env.message_id,
      code: 'E_SEALED_RPC_BAD_SIGNATURE',
    })
  })

  it('a changed purpose (re-routing attempt) fails the signature: no handler runs', async () => {
    const env = seal('sandbox', 'ingestion_poll_result', { type: 'ingestion_poll_result', request_id: 'req-r' })
    const ctx = ctxOn('host', { ...env, purpose: 'mail_delivery' }, 'relay-reroute')
    await tryHandleSealedServiceRpcRelayCapsule(ctx)
    expect(ctx.sendAck).toHaveBeenCalledTimes(1)
    expect(totalHandlerCalls()).toBe(0)
  })

  it('a relay redelivery of the same envelope reaches the handler only once (persistent replay claim)', async () => {
    const env = seal('sandbox', 'ingestion_poll_result', { type: 'ingestion_poll_result', request_id: 'req-replay' })
    const first = ctxOn('host', env, 'relay-replay-1')
    const second = ctxOn('host', JSON.parse(JSON.stringify(env)), 'relay-replay-2')

    await tryHandleSealedServiceRpcRelayCapsule(first)
    await tryHandleSealedServiceRpcRelayCapsule(second)

    expect(handlers.ingestion_poll_result).toHaveBeenCalledTimes(1)
    expect(first.sendAck).toHaveBeenCalledWith(['relay-replay-1'])
    expect(second.sendAck).toHaveBeenCalledTimes(1)
    expect(second.sendAck).toHaveBeenCalledWith(['relay-replay-2'])
    // A redelivery is not reported to the sender as a failure: the first delivery was processed.
    expect(first.rejectToSender).not.toHaveBeenCalled()
    expect(second.rejectToSender).not.toHaveBeenCalled()
  })

  it('a capsule addressed to another device reaches no handler', async () => {
    const env = seal('sandbox', 'ingestion_poll_result', { type: 'ingestion_poll_result', request_id: 'req-w' })
    const ctx = ctxOn('host', env, 'relay-wrong-receiver')
    getInstanceId.mockReturnValue('dev-other-host')

    await tryHandleSealedServiceRpcRelayCapsule(ctx)

    expect(ctx.sendAck).toHaveBeenCalledTimes(1)
    expect(totalHandlerCalls()).toBe(0)
  })

  it('a legacy v1/v2 capsule (X25519 shape) is malformed for v3: no handler, no fallback', async () => {
    const ctx = ctxOn('host', {
      capsule_type: SEALED_SERVICE_RPC_CAPSULE_TYPE,
      schema_version: 2,
      envelope_type: SEALED_SERVICE_RPC_CAPSULE_TYPE,
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      receiver_device_id: HOST_DEVICE,
      sender_ephemeral_x25519_pub_b64: 'AA==',
      salt_b64: 'AA==',
      nonce_b64: 'AA==',
      ciphertext_b64: 'AA==',
    }, 'relay-legacy')

    await tryHandleSealedServiceRpcRelayCapsule(ctx)

    expect(ctx.sendAck).toHaveBeenCalledTimes(1)
    expect(ctx.sendAck).toHaveBeenCalledWith(['relay-legacy'])
    expect(totalHandlerCalls()).toBe(0)
    // Unparsed envelope: the raw handshake_id is used, but there is no message_id to answer.
    expect(ctx.rejectToSender).not.toHaveBeenCalled()
  })

  it('a handler refusal or exception is contained: one ack, no rethrow', async () => {
    handlers.ingestion_poll_result.mockResolvedValueOnce({ ok: false, code: 'E_X', message: 'refused' })
    const refused = ctxOn('host', seal('sandbox', 'ingestion_poll_result', { type: 'ingestion_poll_result' }), 'relay-refused')
    await expect(tryHandleSealedServiceRpcRelayCapsule(refused)).resolves.toBeUndefined()
    expect(refused.sendAck).toHaveBeenCalledTimes(1)
    expect(refused.rejectToSender).toHaveBeenCalledWith(expect.objectContaining({ handshakeId: PAIR_HID, code: 'E_X' }))

    handlers.ingestion_poll_result.mockRejectedValueOnce(new Error('boom'))
    const thrown = ctxOn('host', seal('sandbox', 'ingestion_poll_result', { type: 'ingestion_poll_result' }), 'relay-thrown')
    await expect(tryHandleSealedServiceRpcRelayCapsule(thrown)).resolves.toBeUndefined()
    expect(thrown.sendAck).toHaveBeenCalledTimes(1)
    expect(thrown.rejectToSender).toHaveBeenCalledWith(expect.objectContaining({ code: 'E_SEALED_RPC_HANDLER_FAILED' }))
    expect(handlers.ingestion_poll_result).toHaveBeenCalledTimes(2)
  })

  it('a capsule that cannot be opened because the ledger is not open answers vault locked', async () => {
    const env = seal('sandbox', 'ingestion_poll_result', { type: 'ingestion_poll_result', request_id: 'req-locked' })
    const ctx = { ...ctxOn('host', env, 'relay-locked'), db: null }
    await tryHandleSealedServiceRpcRelayCapsule(ctx)
    expect(ctx.sendAck).toHaveBeenCalledWith(['relay-locked'])
    expect(ctx.rejectToSender).toHaveBeenCalledWith({
      handshakeId: PAIR_HID,
      messageId: env.message_id,
      code: 'E_SEALED_RPC_VAULT_LOCKED',
    })
    expect(totalHandlerCalls()).toBe(0)
  })
})
