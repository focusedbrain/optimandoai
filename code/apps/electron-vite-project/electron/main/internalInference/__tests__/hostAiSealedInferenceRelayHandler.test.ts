/**
 * Host-side handler for sealed Host AI inference REQUESTs (purpose host_ai_request, v3).
 * Real envelopes from the v3 pair: the sandbox ledger seals the request, the host ledger opens it
 * (as the dispatcher does) and the handler answers with a sealed host_ai_response that the sandbox
 * ledger must be able to open. Only the local LLM run and the relay POST are mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  SealedRpcErrorCode,
  openServiceRpc,
  type OpenedServiceRpc,
  type SealedServiceRpcEnvelope,
} from '../../serviceRpc/sealedServiceRpc'
import { hostAiRequestInner } from '../../serviceRpc/__tests__/serviceRpcV3Pair'
import { InternalInferenceErrorCode } from '../errors'
import { handleHostAiSealedInferenceRequest } from '../hostAiSealedInferenceRelayHandler'
import {
  HOST_DEVICE,
  PAIR_HID,
  SANDBOX_DEVICE,
  makeEligibleHostAiPair,
  sealOrThrow,
} from './hostAiServiceRpcV3Fixture'

const getInstanceId = vi.hoisted(() => vi.fn(() => 'dev-host-1'))
const isHostMode = vi.hoisted(() => vi.fn(() => true))
const runHostInternalInference = vi.hoisted(() => vi.fn())
const sendSealed = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]): Promise<{ ok: true } | { ok: false; code: string; message: string }> => ({ ok: true })),
)

vi.mock('../../orchestrator/orchestratorModeStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../orchestrator/orchestratorModeStore')>()),
  getInstanceId: () => getInstanceId(),
  isHostMode: () => isHostMode(),
}))

vi.mock('../hostInferenceExecute', () => ({
  runHostInternalInference: (...a: unknown[]) => runHostInternalInference(...a),
}))

vi.mock('../../email/ingestionPollTrigger/relaySend', () => ({
  sendSealedServiceRpcViaCoordinationRelay: (...a: unknown[]) => sendSealed(...a),
}))

function inferenceOk(output = 'host completion') {
  return {
    wire: {
      type: 'internal_inference_result',
      schema_version: 1,
      request_id: 'ignored',
      handshake_id: PAIR_HID,
      sender_device_id: HOST_DEVICE,
      target_device_id: SANDBOX_DEVICE,
      created_at: new Date().toISOString(),
      model: 'llama3',
      output,
      duration_ms: 17,
    },
    log: { prompt_bytes: 10, message_count: 1, duration_ms: 17 },
  }
}

type Pair = ReturnType<typeof makeEligibleHostAiPair>

/** Sandbox seals the request; the host ledger opens it exactly as the dispatcher would. */
async function sandboxRequestToHost(
  inner: Record<string, unknown>,
  before?: (pair: Pair) => void,
): Promise<{ opened: OpenedServiceRpc; pair: Pair }> {
  const pair = makeEligibleHostAiPair()
  before?.(pair)
  const env = sealOrThrow(pair.sandboxDb, 'host_ai_request', SANDBOX_DEVICE, HOST_DEVICE, inner)
  const opened = await openServiceRpc(pair.hostDb, env, { localDeviceId: HOST_DEVICE })
  if (!opened.ok) throw new Error(`open failed: ${opened.code} ${opened.message}`)
  return { opened, pair }
}

const getOidcToken = async () => 'tok'

function ctxFor(db: unknown) {
  return {
    relayMessageId: 'relay-req-1',
    capsule: {},
    db,
    ssoSession: {} as never,
    sendAck: vi.fn(),
    getOidcToken,
  }
}

/** The one envelope handed to the relay, opened on the sandbox ledger. */
async function openSentOnSandbox(sandboxDb: any) {
  expect(sendSealed).toHaveBeenCalledTimes(1)
  const [, record, envelope, deps] = sendSealed.mock.calls[0]! as [unknown, any, SealedServiceRpcEnvelope, any]
  expect(record.handshake_id).toBe(PAIR_HID)
  expect(deps).toMatchObject({ getOidcToken })
  expect(envelope).toMatchObject({
    purpose: 'host_ai_response',
    handshake_id: PAIR_HID,
    sender_device_id: HOST_DEVICE,
    receiver_device_id: SANDBOX_DEVICE,
  })
  const opened = await openServiceRpc(sandboxDb, JSON.parse(JSON.stringify(envelope)), { localDeviceId: SANDBOX_DEVICE })
  if (!opened.ok) throw new Error(`sandbox could not open the response: ${opened.code} ${opened.message}`)
  return { envelope, opened }
}

describe('handleHostAiSealedInferenceRequest (v3)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    getInstanceId.mockReset().mockReturnValue(HOST_DEVICE)
    isHostMode.mockReset().mockReturnValue(true)
    runHostInternalInference.mockReset().mockResolvedValue(inferenceOk())
    sendSealed.mockReset().mockResolvedValue({ ok: true })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('valid request → runs inference once and sends ONE sealed host_ai_response the sandbox opens', async () => {
    const { opened, pair } = await sandboxRequestToHost(hostAiRequestInner('req-ok'))
    const ctx = ctxFor(pair.hostDb)

    const out = await handleHostAiSealedInferenceRequest(ctx, opened)

    expect(out).toEqual({ ok: true })
    expect(runHostInternalInference).toHaveBeenCalledTimes(1)
    expect(runHostInternalInference.mock.calls[0]![0]).toMatchObject({
      handshakeId: PAIR_HID,
      requestId: 'req-ok',
      messages: [{ role: 'user', content: 'hi' }],
      peerDeviceId: SANDBOX_DEVICE,
      hostDeviceId: HOST_DEVICE,
    })
    const { envelope, opened: back } = await openSentOnSandbox(pair.sandboxDb)
    expect(JSON.stringify(envelope)).not.toContain('host completion')
    expect(back.innerType).toBe('host_ai_inference_result_v1')
    expect(back.inner).toMatchObject({
      request_id: 'req-ok',
      handshake_id: PAIR_HID,
      sender_device_id: HOST_DEVICE,
      receiver_device_id: SANDBOX_DEVICE,
      model: 'llama3',
      output: 'host completion',
      duration_ms: 17,
    })
    // The handler does not ack; the dispatcher already did.
    expect(ctx.sendAck).not.toHaveBeenCalled()
  })

  it('inference error → sealed host_ai_inference_error_v1 carrying the inference code', async () => {
    runHostInternalInference.mockResolvedValue({
      wire: {
        type: 'internal_inference_error',
        schema_version: 1,
        request_id: 'x',
        handshake_id: PAIR_HID,
        sender_device_id: HOST_DEVICE,
        target_device_id: SANDBOX_DEVICE,
        created_at: new Date().toISOString(),
        code: 'MODEL_UNAVAILABLE',
        message: 'no model loaded',
        retryable: true,
        duration_ms: 2,
      },
      log: { prompt_bytes: 1, message_count: 1, duration_ms: 2 },
    })
    const { opened, pair } = await sandboxRequestToHost(hostAiRequestInner('req-model-err'))

    expect(await handleHostAiSealedInferenceRequest(ctxFor(pair.hostDb), opened)).toEqual({ ok: true })
    const { opened: back } = await openSentOnSandbox(pair.sandboxDb)
    expect(back.innerType).toBe('host_ai_inference_error_v1')
    expect(back.inner).toMatchObject({ request_id: 'req-model-err', code: 'MODEL_UNAVAILABLE', retryable: true })
  })

  describe('refusals are answered with a sealed host_ai_inference_error_v1 and never run inference', () => {
    const cases: Array<{
      name: string
      code: string
      reason: string
      inner?: (i: Record<string, unknown>) => Record<string, unknown>
      before?: (pair: Pair) => void
      setup?: () => void
    }> = [
      {
        name: 'not in host mode',
        code: InternalInferenceErrorCode.INVALID_INTERNAL_ROLE,
        reason: 'not_host_mode',
        setup: () => isHostMode.mockReturnValue(false),
      },
      {
        name: 'policy: handshake is not same-principal',
        code: InternalInferenceErrorCode.POLICY_FORBIDDEN,
        reason: 'policy',
        before: ({ hostDb }) => hostDb.prepare('UPDATE handshakes SET handshake_type = NULL WHERE handshake_id = ?').run(PAIR_HID),
      },
      {
        name: 'policy: internal row needs repair',
        code: InternalInferenceErrorCode.NO_ACTIVE_INTERNAL_HOST_HANDSHAKE,
        reason: 'policy',
        before: ({ hostDb }) =>
          hostDb.prepare('UPDATE handshakes SET internal_coordination_repair_needed = 1 WHERE handshake_id = ?').run(PAIR_HID),
      },
      {
        name: 'role: this device is the sandbox of the handshake row',
        code: InternalInferenceErrorCode.INVALID_INTERNAL_ROLE,
        reason: 'role_mismatch',
        before: ({ hostDb }) =>
          hostDb
            .prepare(
              "UPDATE handshakes SET initiator_device_role = 'sandbox', acceptor_device_role = 'host' WHERE handshake_id = ?",
            )
            .run(PAIR_HID),
      },
      {
        name: 'request expired before the host received it',
        code: InternalInferenceErrorCode.REQUEST_EXPIRED,
        reason: 'expired',
        inner: (i) => ({ ...i, expires_at: new Date(Date.now() - 1_000).toISOString() }),
      },
      {
        name: 'inner routing does not repeat the envelope routing',
        code: InternalInferenceErrorCode.MALFORMED_SERVICE_MESSAGE,
        reason: 'routing_mismatch',
        inner: (i) => ({ ...i, receiver_device_id: 'dev-someone-else' }),
      },
    ]

    for (const c of cases) {
      it(c.name, async () => {
        c.setup?.()
        const base = hostAiRequestInner(`req-${c.code}`)
        const { opened, pair } = await sandboxRequestToHost(c.inner ? c.inner(base) : base, c.before)

        const out = await handleHostAiSealedInferenceRequest(ctxFor(pair.hostDb), opened)

        expect(out).toEqual({ ok: true })
        expect(runHostInternalInference).not.toHaveBeenCalled()
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`refuse reason=${c.reason} code=${c.code}`))
        const { opened: back } = await openSentOnSandbox(pair.sandboxDb)
        expect(back.innerType).toBe('host_ai_inference_error_v1')
        expect(back.inner).toMatchObject({
          request_id: `req-${c.code}`,
          handshake_id: PAIR_HID,
          sender_device_id: HOST_DEVICE,
          receiver_device_id: SANDBOX_DEVICE,
          code: c.code,
          retryable: false,
        })
      })
    }
  })

  it('invalid request wire (no request id to answer) → typed outcome, nothing sent, no inference', async () => {
    const { opened, pair } = await sandboxRequestToHost({ ...hostAiRequestInner('req-bad'), messages: [] })
    const out = await handleHostAiSealedInferenceRequest(ctxFor(pair.hostDb), opened)
    expect(out).toMatchObject({ ok: false, code: InternalInferenceErrorCode.MALFORMED_SERVICE_MESSAGE })
    expect(runHostInternalInference).not.toHaveBeenCalled()
    expect(sendSealed).not.toHaveBeenCalled()
  })

  describe('response seal or send failure → typed { ok: false } outcome', () => {
    it('response seal fails (peer KEM keys gone after open) → seal code, nothing sent', async () => {
      const { opened, pair } = await sandboxRequestToHost(hostAiRequestInner('req-seal-fail'))
      pair.hostDb.prepare('UPDATE handshakes SET peer_kem_keys = NULL WHERE handshake_id = ?').run(PAIR_HID)

      const out = await handleHostAiSealedInferenceRequest(ctxFor(pair.hostDb), opened)

      expect(out).toMatchObject({ ok: false, code: SealedRpcErrorCode.NO_PEER_KEYS })
      expect(runHostInternalInference).toHaveBeenCalledTimes(1)
      expect(sendSealed).not.toHaveBeenCalled()
    })

    it('relay send fails → the send failure is returned', async () => {
      sendSealed.mockResolvedValue({ ok: false, code: 'E_RELAY_DOWN', message: 'relay unreachable' })
      const { opened, pair } = await sandboxRequestToHost(hostAiRequestInner('req-send-fail'))

      const out = await handleHostAiSealedInferenceRequest(ctxFor(pair.hostDb), opened)

      expect(out).toEqual({ ok: false, code: 'E_RELAY_DOWN', message: 'relay unreachable' })
      expect(sendSealed).toHaveBeenCalledTimes(1)
    })

    it('a refusal whose error response cannot be sealed → seal code, no inference, nothing sent', async () => {
      isHostMode.mockReturnValue(false)
      const { opened, pair } = await sandboxRequestToHost(hostAiRequestInner('req-refuse-seal-fail'))
      pair.hostDb.prepare('UPDATE handshakes SET peer_kem_keys = NULL WHERE handshake_id = ?').run(PAIR_HID)

      const out = await handleHostAiSealedInferenceRequest(ctxFor(pair.hostDb), opened)

      expect(out).toMatchObject({ ok: false, code: SealedRpcErrorCode.NO_PEER_KEYS })
      expect(runHostInternalInference).not.toHaveBeenCalled()
      expect(sendSealed).not.toHaveBeenCalled()
    })

    it('a refusal whose error response cannot be sent → send code, no inference', async () => {
      isHostMode.mockReturnValue(false)
      sendSealed.mockResolvedValue({ ok: false, code: 'E_RELAY_DOWN', message: 'relay unreachable' })
      const { opened, pair } = await sandboxRequestToHost(hostAiRequestInner('req-refuse-send-fail'))

      const out = await handleHostAiSealedInferenceRequest(ctxFor(pair.hostDb), opened)

      expect(out).toMatchObject({ ok: false, code: 'E_RELAY_DOWN' })
      expect(runHostInternalInference).not.toHaveBeenCalled()
    })
  })
})
