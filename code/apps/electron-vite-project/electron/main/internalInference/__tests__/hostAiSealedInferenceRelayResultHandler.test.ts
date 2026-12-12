/**
 * Sandbox-side handler for sealed Host AI inference RESULT/ERROR (purpose host_ai_response, v3).
 * Real envelopes: the host ledger seals, the sandbox ledger opens (openServiceRpc), the handler
 * gets the opened capsule. Ledger-authoritative sandbox gate (Fix 1), policy and routing gates,
 * and request_id → pending resolution.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { openServiceRpc, type OpenedServiceRpc } from '../../serviceRpc/sealedServiceRpc'
import { _resetPendingForTests, registerInternalInferenceRequest } from '../pendingRequests'
import { HOST_AI_INFERENCE_RELAY_SCHEMA_VERSION } from '../hostAiSealedInferenceRelayWire'
import { InternalInferenceErrorCode } from '../errors'
import { handleHostAiSealedInferenceResult } from '../hostAiSealedInferenceRelayResultHandler'
import {
  HOST_DEVICE,
  PAIR_HID,
  SANDBOX_DEVICE,
  makeEligibleHostAiPair,
  sealOrThrow,
} from './hostAiServiceRpcV3Fixture'

const getInstanceId = vi.hoisted(() => vi.fn(() => 'dev-sandbox-1'))
const isEffectiveSandboxNode = vi.hoisted(() => vi.fn((_db: unknown) => false))

vi.mock('../../orchestrator/orchestratorModeStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../orchestrator/orchestratorModeStore')>()),
  getInstanceId: () => getInstanceId(),
  // Orchestrator file says "host": the handler must not rely on it (ledger is authoritative).
  isHostMode: () => true,
  isSandboxMode: () => false,
}))

vi.mock('../../sandbox/sandboxOutboundPolicy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../sandbox/sandboxOutboundPolicy')>()),
  isEffectiveSandboxNode: (db: unknown) => isEffectiveSandboxNode(db),
}))

// The dispatcher statically imports the ingestion-poll flow handlers; their import graph is
// unrelated to this flow, so stub them for the end-to-end dispatch case.
vi.mock('../../email/ingestionPollTrigger/relayCapsuleHandler', () => ({
  handleIngestionPollRelayRequest: vi.fn(async () => ({ ok: true })),
}))
vi.mock('../../email/ingestionPollTrigger/relayResultCapsuleHandler', () => ({
  handleIngestionPollRelayResult: vi.fn(async () => ({ ok: true })),
}))

function resultInner(requestId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'host_ai_inference_result_v1',
    schema_version: HOST_AI_INFERENCE_RELAY_SCHEMA_VERSION,
    request_id: requestId,
    handshake_id: PAIR_HID,
    sender_device_id: HOST_DEVICE,
    receiver_device_id: SANDBOX_DEVICE,
    model: 'llama3',
    output: 'analysis json output',
    duration_ms: 42,
    ...over,
  }
}

function errorInner(requestId: string): Record<string, unknown> {
  return {
    type: 'host_ai_inference_error_v1',
    schema_version: HOST_AI_INFERENCE_RELAY_SCHEMA_VERSION,
    request_id: requestId,
    handshake_id: PAIR_HID,
    sender_device_id: HOST_DEVICE,
    receiver_device_id: SANDBOX_DEVICE,
    code: 'MODEL_UNAVAILABLE',
    message: 'no model',
    retryable: false,
    duration_ms: 3,
  }
}

/** Host seals the response; the sandbox ledger opens it exactly as the dispatcher would. */
async function hostToSandbox(inner: Record<string, unknown>, before?: (sandboxDb: any) => void) {
  const { sandboxDb, hostDb } = makeEligibleHostAiPair()
  before?.(sandboxDb)
  const env = sealOrThrow(hostDb, 'host_ai_response', HOST_DEVICE, SANDBOX_DEVICE, inner)
  const opened = await openServiceRpc(sandboxDb, env, { localDeviceId: SANDBOX_DEVICE })
  if (!opened.ok) throw new Error(`open failed: ${opened.code} ${opened.message}`)
  return { opened: opened as OpenedServiceRpc, sandboxDb }
}

function ctxFor(db: unknown) {
  return {
    relayMessageId: 'relay-1',
    capsule: {},
    db,
    ssoSession: { wrdesk_user_id: 'u1' } as never,
    sendAck: vi.fn(),
    getOidcToken: async () => 'tok',
  }
}

describe('handleHostAiSealedInferenceResult (v3)', () => {
  let warn: ReturnType<typeof vi.spyOn>
  let log: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.restoreAllMocks()
    getInstanceId.mockReturnValue(SANDBOX_DEVICE)
    isEffectiveSandboxNode.mockReturnValue(true)
    _resetPendingForTests()
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('resolves the pending request when the ledger proves sandbox (orchestrator file says host)', async () => {
    const requestId = 'req-ledger-sandbox-result-1'
    const pending = registerInternalInferenceRequest(requestId, 60_000)
    const { opened, sandboxDb } = await hostToSandbox(resultInner(requestId))
    const ctx = ctxFor(sandboxDb)

    const out = await handleHostAiSealedInferenceResult(ctx, opened)

    expect(out).toEqual({ ok: true })
    expect(isEffectiveSandboxNode).toHaveBeenCalledWith(sandboxDb)
    await expect(pending).resolves.toMatchObject({ kind: 'result', output: 'analysis json output', model: 'llama3', duration_ms: 42 })
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('[HOST_AI_SEALED_INFERENCE_RESULT_RELAY] resolved request_id=req-ledger-sandbox-result-1'),
    )
    // The handler never acks: the dispatcher does.
    expect(ctx.sendAck).not.toHaveBeenCalled()
  })

  it('resolves the pending request with an error result for host_ai_inference_error_v1', async () => {
    const pending = registerInternalInferenceRequest('req-err', 60_000)
    const { opened, sandboxDb } = await hostToSandbox(errorInner('req-err'))
    expect(await handleHostAiSealedInferenceResult(ctxFor(sandboxDb), opened)).toEqual({ ok: true })
    await expect(pending).resolves.toEqual({ kind: 'error', code: 'MODEL_UNAVAILABLE', message: 'no model' })
  })

  it('refuses with INVALID_INTERNAL_ROLE when this node is not the ledger-authoritative sandbox', async () => {
    isEffectiveSandboxNode.mockReturnValue(false)
    const pending = registerInternalInferenceRequest('req-not-sandbox', 60_000)
    let settled = false
    void pending.then(() => (settled = true), () => (settled = true))
    const { opened, sandboxDb } = await hostToSandbox(resultInner('req-not-sandbox'))

    const out = await handleHostAiSealedInferenceResult(ctxFor(sandboxDb), opened)

    expect(out).toMatchObject({ ok: false, code: InternalInferenceErrorCode.INVALID_INTERNAL_ROLE })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('refuse reason=not_sandbox_receiver'))
    await Promise.resolve()
    expect(settled).toBe(false)
  })

  it('refuses with the policy code when the handshake row is not an eligible pair', async () => {
    const { opened, sandboxDb } = await hostToSandbox(resultInner('req-policy'), (db) =>
      db.prepare('UPDATE handshakes SET internal_coordination_repair_needed = 1 WHERE handshake_id = ?').run(PAIR_HID),
    )
    const out = await handleHostAiSealedInferenceResult(ctxFor(sandboxDb), opened)
    expect(out).toMatchObject({ ok: false, code: InternalInferenceErrorCode.NO_ACTIVE_INTERNAL_HOST_HANDSHAKE })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('refuse reason=policy'))
  })

  it('refuses with MALFORMED_SERVICE_MESSAGE when the inner routing names another receiver', async () => {
    const pending = registerInternalInferenceRequest('req-route', 60_000)
    let settled = false
    void pending.then(() => (settled = true), () => (settled = true))
    const { opened, sandboxDb } = await hostToSandbox(resultInner('req-route', { receiver_device_id: 'dev-other' }))

    const out = await handleHostAiSealedInferenceResult(ctxFor(sandboxDb), opened)

    expect(out).toMatchObject({ ok: false, code: InternalInferenceErrorCode.MALFORMED_SERVICE_MESSAGE })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('refuse reason=routing_mismatch'))
    await Promise.resolve()
    expect(settled).toBe(false)
  })

  it('returns ok and logs no_pending when no waiter is registered for request_id', async () => {
    const { opened, sandboxDb } = await hostToSandbox(resultInner('req-no-pending-map'))
    expect(await handleHostAiSealedInferenceResult(ctxFor(sandboxDb), opened)).toEqual({ ok: true })
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[HOST_AI_SEALED_INFERENCE_RESULT_RELAY] no_pending request_id=req-no-pending-map'),
    )
  })

  it('end to end through the dispatcher: opened once, acked, routed by purpose, pending resolved', async () => {
    const { tryHandleSealedServiceRpcRelayCapsule } = await import(
      '../../email/ingestionPollTrigger/sealedServiceRpcRelayDispatch'
    )
    const { sandboxDb, hostDb } = makeEligibleHostAiPair()
    const pending = registerInternalInferenceRequest('req-dispatch', 60_000)
    const env = sealOrThrow(hostDb, 'host_ai_response', HOST_DEVICE, SANDBOX_DEVICE, resultInner('req-dispatch'))
    const ctx = { ...ctxFor(sandboxDb), relayMessageId: 'relay-dispatch', capsule: JSON.parse(JSON.stringify(env)) }

    await tryHandleSealedServiceRpcRelayCapsule(ctx)

    expect(ctx.sendAck).toHaveBeenCalledWith(['relay-dispatch'])
    await expect(pending).resolves.toMatchObject({ kind: 'result', output: 'analysis json output' })

    // Same capsule again: rejected as a replay by the persistent table, still acked, no second resolve.
    const again = registerInternalInferenceRequest('req-dispatch', 60_000)
    let settled = false
    void again.then(() => (settled = true), () => (settled = true))
    await tryHandleSealedServiceRpcRelayCapsule({ ...ctx, relayMessageId: 'relay-dispatch-2' })
    expect(ctx.sendAck).toHaveBeenCalledWith(['relay-dispatch-2'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('code=E_SEALED_RPC_REPLAY'))
    await Promise.resolve()
    expect(settled).toBe(false)
  })
})
