/**
 * A4 — sandbox handler for an opened sealed poll trigger (purpose ingestion_poll_request):
 * inner-type gate, idempotent poll, sealed result (purpose ingestion_poll_result) back to the host.
 *
 * Real v3 seal/open with the pair ledgers (serviceRpcV3Pair): the host seals the trigger, the sandbox
 * opens it as the dispatcher would, the handler runs, and the host opens what the handler sent.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { HandshakeRecord } from '../../../handshake/types'
// Load relaySend first: importing receiver.ts first hits a load-order-sensitive production import cycle
// (listInferenceTargets ↔ p2pEndpointRepair: "registerP2pEnsureCacheInvalidator is not a function").
import '../relaySend'
import { makeIngestionPollRequestWire } from '../receiver'
import { _resetPollIdempotencyCacheForTests } from '../pollIdempotencyCache'
import {
  _setIngestionPollRelayHandlerDepsForTests,
  handleIngestionPollRelayRequest,
  type IngestionPollRelayCapsuleContext,
  type IngestionPollRelayHandlerDeps,
} from '../relayCapsuleHandler'
import {
  SEALED_SERVICE_RPC_CAPSULE_TYPE,
  SealedRpcErrorCode,
  openServiceRpc,
  sealServiceRpc,
  type OpenedServiceRpc,
  type SealedServiceRpcEnvelope,
  type ServiceRpcPurpose,
} from '../../../serviceRpc/sealedServiceRpc'
import {
  HOST_DEVICE,
  PAIR_HID,
  SAME_PRINCIPAL_PAIR_OVERRIDES,
  SANDBOX_DEVICE,
  makeServiceRpcV3Pair,
} from '../../../serviceRpc/__tests__/serviceRpcV3Pair'
import { INGESTION_POLL_SCHEMA_VERSION } from '../wire'

const getInstanceId = vi.hoisted(() => vi.fn(() => 'dev-sandbox-1'))

vi.mock('../../../orchestrator/orchestratorModeStore', () => ({
  getInstanceId: () => getInstanceId(),
  getOrchestratorMode: () => ({ mode: 'sandbox', linked: [] }),
}))

function sealFromHost(hostDb: unknown, purpose: ServiceRpcPurpose, inner: object): SealedServiceRpcEnvelope {
  const sealed = sealServiceRpc(hostDb, {
    handshake_id: PAIR_HID,
    sender_device_id: HOST_DEVICE,
    receiver_device_id: SANDBOX_DEVICE,
    purpose,
    plaintextJson: inner,
  })
  if (!sealed.ok) throw new Error(`${sealed.code} ${sealed.message}`)
  return sealed.envelope
}

/** What the dispatcher does before it calls the handler. */
async function openOnSandbox(sandboxDb: unknown, envelope: SealedServiceRpcEnvelope): Promise<OpenedServiceRpc> {
  const opened = await openServiceRpc(sandboxDb, JSON.parse(JSON.stringify(envelope)), { localDeviceId: SANDBOX_DEVICE })
  if (!opened.ok) throw new Error(`${opened.code} ${opened.message}`)
  return opened
}

function makeCtx(db: unknown, capsule: SealedServiceRpcEnvelope, relayMessageId: string): IngestionPollRelayCapsuleContext {
  return {
    relayMessageId,
    capsule: capsule as unknown as Record<string, unknown>,
    db,
    ssoSession: { wrdesk_user_id: 'u1' } as never,
    sendAck: vi.fn(),
    getOidcToken: async () => 'tok',
  }
}

function pollRequest(requestId: string, accountId = 'acc-a4') {
  return makeIngestionPollRequestWire({
    handshake_id: PAIR_HID,
    account_id: accountId,
    sender_device_id: HOST_DEVICE,
    target_device_id: SANDBOX_DEVICE,
    request_id: requestId,
  })
}

describe('handleIngestionPollRelayRequest (A4, sealed service RPC v3)', () => {
  const runPoll = vi.fn()
  const sendSealedRelay = vi.fn()
  let sandboxDb: any
  let hostDb: any

  function deps(over: Partial<IngestionPollRelayHandlerDeps> = {}): IngestionPollRelayHandlerDeps {
    return {
      receiverDeps: { runPoll, buildDeps: () => ({}) as never },
      sendSealedRelay: (...args) => sendSealedRelay(...args),
      ...over,
    }
  }

  /** The one envelope the handler sent, opened on the host. */
  async function openSentOnHost(callIndex = 0) {
    const [db, record, envelope] = sendSealedRelay.mock.calls[callIndex] as [unknown, HandshakeRecord, SealedServiceRpcEnvelope]
    expect(db).toBe(sandboxDb)
    expect(record.handshake_id).toBe(PAIR_HID)
    const opened = await openServiceRpc(hostDb, JSON.parse(JSON.stringify(envelope)), { localDeviceId: HOST_DEVICE })
    expect(opened.ok).toBe(true)
    if (!opened.ok) throw new Error(opened.code)
    return { envelope, opened }
  }

  beforeEach(() => {
    ;({ sandboxDb, hostDb } = makeServiceRpcV3Pair(SAME_PRINCIPAL_PAIR_OVERRIDES))
    runPoll.mockReset()
    sendSealedRelay.mockReset()
    sendSealedRelay.mockResolvedValue({ ok: true })
    _resetPollIdempotencyCacheForTests()
    _setIngestionPollRelayHandlerDepsForTests(null)
    getInstanceId.mockReturnValue(SANDBOX_DEVICE)
    runPoll.mockResolvedValue({ status: 'ok', fetched: 2, depackaged: 2, delivered: 1, held: 0 })
  })

  it('runs the poll once and sends a sealed ingestion_poll_result the host can open (no plaintext on the wire)', async () => {
    const trigger = sealFromHost(hostDb, 'ingestion_poll_request', pollRequest('req-a4-1'))
    const opened = await openOnSandbox(sandboxDb, trigger)
    const ctx = makeCtx(sandboxDb, trigger, 'relay-1')

    const outcome = await handleIngestionPollRelayRequest(ctx, opened, deps())

    expect(outcome).toEqual({ ok: true })
    expect(runPoll).toHaveBeenCalledTimes(1)
    expect(runPoll.mock.calls[0][0]).toMatchObject({ accountId: 'acc-a4' })
    // The dispatcher acks; the handler never does.
    expect(ctx.sendAck).not.toHaveBeenCalled()
    expect(sendSealedRelay).toHaveBeenCalledTimes(1)

    const { envelope, opened: result } = await openSentOnHost()
    expect(envelope.capsule_type).toBe(SEALED_SERVICE_RPC_CAPSULE_TYPE)
    expect(envelope.schema_version).toBe(3)
    expect(envelope.purpose).toBe('ingestion_poll_result')
    expect(envelope.sender_device_id).toBe(SANDBOX_DEVICE)
    expect(envelope.receiver_device_id).toBe(HOST_DEVICE)
    expect(envelope).not.toHaveProperty('type')
    const wire = JSON.stringify(envelope)
    expect(wire).not.toContain('req-a4-1')
    expect(wire).not.toContain('acc-a4')

    expect(result.innerType).toBe('ingestion_poll_result')
    expect(result.inner).toMatchObject({
      type: 'ingestion_poll_result',
      request_id: 'req-a4-1',
      account_id: 'acc-a4',
      sender_device_id: SANDBOX_DEVICE,
      target_device_id: HOST_DEVICE,
      fetched: 2,
      delivered: 1,
    })
  })

  it('duplicate request_id (re-sent in a new envelope) returns the cached outcome without re-running the provider fetch', async () => {
    const first = sealFromHost(hostDb, 'ingestion_poll_request', pollRequest('req-dup-1', 'acc-dup'))
    const retry = sealFromHost(hostDb, 'ingestion_poll_request', pollRequest('req-dup-1', 'acc-dup'))
    expect(retry.message_id).not.toBe(first.message_id)

    await handleIngestionPollRelayRequest(makeCtx(sandboxDb, first, 'relay-dup'), await openOnSandbox(sandboxDb, first), deps())
    await handleIngestionPollRelayRequest(makeCtx(sandboxDb, retry, 'relay-dup-2'), await openOnSandbox(sandboxDb, retry), deps())

    expect(runPoll).toHaveBeenCalledTimes(1)
    expect(sendSealedRelay).toHaveBeenCalledTimes(2)
    const a = (await openSentOnHost(0)).opened
    const b = (await openSentOnHost(1)).opened
    expect(a.inner).toEqual(b.inner)
  })

  it('refuses a forbidden inner type (host result type) without running the poll or sending anything', async () => {
    // A host → sandbox envelope whose inner type the sandbox must never act on, handed to this handler.
    const forbidden = {
      type: 'ingestion_poll_result',
      schema_version: INGESTION_POLL_SCHEMA_VERSION,
      request_id: 'req-bad-inner',
      handshake_id: PAIR_HID,
      sender_device_id: HOST_DEVICE,
      target_device_id: SANDBOX_DEVICE,
      created_at: new Date().toISOString(),
      account_id: 'acc-x',
      poll_status: 'ok',
      fetched: 0,
      depackaged: 0,
      delivered: 0,
      held: 0,
    }
    const env = sealFromHost(hostDb, 'ingestion_poll_result', forbidden)
    const opened = await openOnSandbox(sandboxDb, env)
    expect(opened.innerType).toBe('ingestion_poll_result')

    const outcome = await handleIngestionPollRelayRequest(makeCtx(sandboxDb, env, 'relay-bad'), opened, deps())

    expect(outcome).toMatchObject({ ok: false, code: 'E_INGESTION_POLL_FORBIDDEN' })
    expect(runPoll).not.toHaveBeenCalled()
    expect(sendSealedRelay).not.toHaveBeenCalled()
  })

  it('answers a structurally invalid ingestion_poll_request with a sealed ingestion_poll_error', async () => {
    // Right inner type for the purpose, but missing the base envelope fields.
    const env = sealFromHost(hostDb, 'ingestion_poll_request', { type: 'ingestion_poll_request', request_id: 'req-broken' })
    const opened = await openOnSandbox(sandboxDb, env)

    const outcome = await handleIngestionPollRelayRequest(makeCtx(sandboxDb, env, 'relay-broken'), opened, deps())

    expect(outcome).toEqual({ ok: true })
    expect(runPoll).not.toHaveBeenCalled()
    expect(sendSealedRelay).toHaveBeenCalledTimes(1)
    const { envelope, opened: result } = await openSentOnHost()
    expect(envelope.purpose).toBe('ingestion_poll_result')
    expect(result.inner).toMatchObject({
      type: 'ingestion_poll_error',
      request_id: 'req-broken',
      code: 'E_INGESTION_POLL_PROTOCOL',
      target_device_id: HOST_DEVICE,
    })
  })

  it('fails closed when the response cannot be sealed — no send, no plaintext fallback', async () => {
    const trigger = sealFromHost(hostDb, 'ingestion_poll_request', pollRequest('req-no-seal'))
    const opened = await openOnSandbox(sandboxDb, trigger)
    sandboxDb.prepare('UPDATE handshakes SET peer_kem_keys = NULL WHERE handshake_id = ?').run(PAIR_HID)

    const outcome = await handleIngestionPollRelayRequest(makeCtx(sandboxDb, trigger, 'relay-no-seal'), opened, deps())

    expect(outcome).toMatchObject({ ok: false, code: SealedRpcErrorCode.NO_PEER_KEYS })
    expect(sendSealedRelay).not.toHaveBeenCalled()
  })

  it('returns the relay send failure to the dispatcher', async () => {
    sendSealedRelay.mockResolvedValueOnce({ ok: false, code: 'E_INGESTION_POLL_LINK_DOWN', message: 'HTTP 503' })
    const trigger = sealFromHost(hostDb, 'ingestion_poll_request', pollRequest('req-send-fail'))
    const opened = await openOnSandbox(sandboxDb, trigger)

    const outcome = await handleIngestionPollRelayRequest(makeCtx(sandboxDb, trigger, 'relay-send-fail'), opened, deps())

    expect(outcome).toMatchObject({ ok: false, code: 'E_INGESTION_POLL_LINK_DOWN' })
    expect(runPoll).toHaveBeenCalledTimes(1)
  })

  it('answers a trigger from a device that is not the paired host with a sealed policy error (poll not run)', async () => {
    // The envelope is genuine (signed by the pinned host), but the inner request names another sender.
    const req = { ...pollRequest('req-wrong-sender'), sender_device_id: 'dev-intruder' }
    const env = sealFromHost(hostDb, 'ingestion_poll_request', req)
    const opened = await openOnSandbox(sandboxDb, env)

    await handleIngestionPollRelayRequest(makeCtx(sandboxDb, env, 'relay-wrong-sender'), opened, deps())

    expect(runPoll).not.toHaveBeenCalled()
    const { opened: result } = await openSentOnHost()
    expect(result.inner).toMatchObject({ type: 'ingestion_poll_error', request_id: 'req-wrong-sender' })
  })
})
