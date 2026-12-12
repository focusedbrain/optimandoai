/**
 * Phase C — Host AI control plane over sealed service RPC v3 (purpose host_ai_signal), flag-gated.
 * Sender: trySendHostAiP2pSignalViaUnifiedRelay seals with the pinned peer keys; the peer ledger
 * opens it. Receiver: handleHostAiUnifiedServiceRpc gets the opened capsule from the dispatcher.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { resetUnifiedServiceRpcRelayFlagsForTests } from '../unifiedServiceRpcRelayFlags'
import {
  _setHostAiUnifiedRelaySendDepsForTests,
  trySendHostAiP2pSignalViaUnifiedRelay,
} from '../hostAiUnifiedServiceRpcRelay'
import {
  _setHostAiUnifiedRelayHandlerDepsForTests,
  handleHostAiUnifiedServiceRpc,
} from '../hostAiUnifiedServiceRpcRelayHandler'
import {
  HOST_AI_P2P_SIGNAL_UNIFIED_RELAY_INNER_TYPE,
  buildHostAiP2pSignalUnifiedRelayWire,
} from '../hostAiUnifiedServiceRpcRelayWire'
import {
  SEALED_SERVICE_RPC_CAPSULE_TYPE,
  SealedRpcErrorCode,
  openServiceRpc,
  type OpenedServiceRpc,
  type SealedServiceRpcEnvelope,
} from '../../serviceRpc/sealedServiceRpc'
import { P2P_SIGNAL_WIRE_SCHEMA_VERSION } from '../p2pSignalWireSchemaVersion'
import { InternalInferenceErrorCode } from '../errors'
import {
  HOST_DEVICE,
  PAIR_HID,
  SANDBOX_DEVICE,
  makeEligibleHostAiPair,
  sealOrThrow,
} from './hostAiServiceRpcV3Fixture'

const getInstanceId = vi.hoisted(() => vi.fn(() => 'dev-host-1'))
const isEffectiveSandboxNode = vi.hoisted(() => vi.fn((_db: unknown) => false))

vi.mock('../../orchestrator/orchestratorModeStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../orchestrator/orchestratorModeStore')>()),
  getInstanceId: () => getInstanceId(),
}))

vi.mock('../../sandbox/sandboxOutboundPolicy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../sandbox/sandboxOutboundPolicy')>()),
  isEffectiveSandboxNode: (db: unknown) => isEffectiveSandboxNode(db),
}))

vi.mock('../../email/ingestionPollTrigger/relaySend', () => ({
  sendSealedServiceRpcViaCoordinationRelay: vi.fn(async () => {
    throw new Error('real relay send must not be reached in this test')
  }),
}))

function p2pBody(sender: string, receiver: string): string {
  return JSON.stringify({
    schema_version: P2P_SIGNAL_WIRE_SCHEMA_VERSION,
    signal_type: 'p2p_inference_offer',
    handshake_id: PAIR_HID,
    correlation_id: 'corr-1',
    session_id: 'sid-1',
    sender_device_id: sender,
    receiver_device_id: receiver,
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    sdp: 'v=0',
  })
}

function enableUnifiedRelay(): void {
  vi.stubEnv('WRDESK_UNIFIED_SERVICE_RPC_RELAY', '1')
  resetUnifiedServiceRpcRelayFlagsForTests()
}

function resetAll(): void {
  resetUnifiedServiceRpcRelayFlagsForTests()
  _setHostAiUnifiedRelaySendDepsForTests(null)
  _setHostAiUnifiedRelayHandlerDepsForTests(null)
  vi.unstubAllEnvs()
}

describe('trySendHostAiP2pSignalViaUnifiedRelay (sender, v3)', () => {
  beforeEach(() => {
    resetAll()
    getInstanceId.mockReturnValue(HOST_DEVICE)
    isEffectiveSandboxNode.mockReturnValue(false)
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    resetAll()
    vi.restoreAllMocks()
  })

  it('flag OFF → null (caller uses /beap/p2p-signal unchanged); nothing is sealed or sent', async () => {
    const sendSealedRelay = vi.fn()
    _setHostAiUnifiedRelaySendDepsForTests({ sendSealedRelay })
    const { hostDb } = makeEligibleHostAiPair()
    const r = await trySendHostAiP2pSignalViaUnifiedRelay({
      db: hostDb,
      handshakeId: PAIR_HID,
      senderDeviceId: HOST_DEVICE,
      receiverDeviceId: SANDBOX_DEVICE,
      p2pSignalBodyJson: p2pBody(HOST_DEVICE, SANDBOX_DEVICE),
    })
    expect(r).toBeNull()
    expect(sendSealedRelay).not.toHaveBeenCalled()
  })

  it('flag ON → seals host_ai_p2p_signal_v1 (purpose host_ai_signal) that only the peer ledger opens', async () => {
    enableUnifiedRelay()
    const { hostDb, sandboxDb } = makeEligibleHostAiPair()
    const sendSealedRelay = vi.fn(async (..._a: unknown[]) => ({ ok: true as const }))
    _setHostAiUnifiedRelaySendDepsForTests({ sendSealedRelay })
    const body = p2pBody(HOST_DEVICE, SANDBOX_DEVICE)

    const r = await trySendHostAiP2pSignalViaUnifiedRelay({
      db: hostDb,
      handshakeId: PAIR_HID,
      senderDeviceId: HOST_DEVICE,
      receiverDeviceId: SANDBOX_DEVICE,
      p2pSignalBodyJson: body,
    })

    expect(r).toEqual({ ok: true, status: 200 })
    expect(sendSealedRelay).toHaveBeenCalledTimes(1)
    const [dbArg, recordArg, envelope] = sendSealedRelay.mock.calls[0]! as [unknown, any, SealedServiceRpcEnvelope]
    expect(dbArg).toBe(hostDb)
    expect(recordArg.handshake_id).toBe(PAIR_HID)
    expect(envelope).toMatchObject({
      capsule_type: SEALED_SERVICE_RPC_CAPSULE_TYPE,
      envelope_type: SEALED_SERVICE_RPC_CAPSULE_TYPE,
      schema_version: 3,
      purpose: 'host_ai_signal',
      handshake_id: PAIR_HID,
      sender_device_id: HOST_DEVICE,
      receiver_device_id: SANDBOX_DEVICE,
    })
    // The relay sees routing + ciphertext only.
    const wireJson = JSON.stringify(envelope)
    expect(wireJson).not.toContain('p2p_inference_offer')
    expect(wireJson).not.toContain('v=0')
    expect(wireJson).not.toContain('p2p_signal_body')

    const opened = await openServiceRpc(sandboxDb, JSON.parse(wireJson), { localDeviceId: SANDBOX_DEVICE })
    expect(opened.ok).toBe(true)
    if (opened.ok) {
      expect(opened.innerType).toBe(HOST_AI_P2P_SIGNAL_UNIFIED_RELAY_INNER_TYPE)
      expect(opened.inner).toMatchObject({ handshake_id: PAIR_HID, p2p_signal_body: body })
    }
    // The sender's own ledger cannot open what it sealed for the peer.
    const self = await openServiceRpc(hostDb, JSON.parse(wireJson), { localDeviceId: HOST_DEVICE })
    expect(self.ok).toBe(false)
  })

  it('flag ON, policy refuses the row → typed error, nothing sealed or sent', async () => {
    enableUnifiedRelay()
    const { hostDb } = makeEligibleHostAiPair()
    hostDb.prepare('UPDATE handshakes SET internal_coordination_repair_needed = 1 WHERE handshake_id = ?').run(PAIR_HID)
    const sendSealedRelay = vi.fn()
    _setHostAiUnifiedRelaySendDepsForTests({ sendSealedRelay })

    const r = await trySendHostAiP2pSignalViaUnifiedRelay({
      db: hostDb,
      handshakeId: PAIR_HID,
      senderDeviceId: HOST_DEVICE,
      receiverDeviceId: SANDBOX_DEVICE,
      p2pSignalBodyJson: p2pBody(HOST_DEVICE, SANDBOX_DEVICE),
    })
    expect(r).toMatchObject({ ok: false, code: InternalInferenceErrorCode.NO_ACTIVE_INTERNAL_HOST_HANDSHAKE })
    expect(sendSealedRelay).not.toHaveBeenCalled()
  })

  it('flag ON, no pinned peer KEM keys → typed seal error, nothing sent (no fallback key source)', async () => {
    enableUnifiedRelay()
    const { hostDb } = makeEligibleHostAiPair()
    hostDb.prepare('UPDATE handshakes SET peer_kem_keys = NULL WHERE handshake_id = ?').run(PAIR_HID)
    const sendSealedRelay = vi.fn()
    _setHostAiUnifiedRelaySendDepsForTests({ sendSealedRelay })

    const r = await trySendHostAiP2pSignalViaUnifiedRelay({
      db: hostDb,
      handshakeId: PAIR_HID,
      senderDeviceId: HOST_DEVICE,
      receiverDeviceId: SANDBOX_DEVICE,
      p2pSignalBodyJson: p2pBody(HOST_DEVICE, SANDBOX_DEVICE),
    })
    expect(r).toMatchObject({ ok: false, status: 0, code: SealedRpcErrorCode.NO_PEER_KEYS })
    expect(sendSealedRelay).not.toHaveBeenCalled()
  })

  it('flag ON, relay send fails → the send code is returned', async () => {
    enableUnifiedRelay()
    const { hostDb } = makeEligibleHostAiPair()
    _setHostAiUnifiedRelaySendDepsForTests({
      sendSealedRelay: async () => ({ ok: false as const, code: 'E_RELAY_DOWN', message: 'relay unreachable' }),
    })
    const r = await trySendHostAiP2pSignalViaUnifiedRelay({
      db: hostDb,
      handshakeId: PAIR_HID,
      senderDeviceId: HOST_DEVICE,
      receiverDeviceId: SANDBOX_DEVICE,
      p2pSignalBodyJson: p2pBody(HOST_DEVICE, SANDBOX_DEVICE),
    })
    expect(r).toEqual({ ok: false, status: 0, code: 'E_RELAY_DOWN', message: 'relay unreachable' })
  })
})

describe('handleHostAiUnifiedServiceRpc (receiver, v3)', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    resetAll()
    getInstanceId.mockReturnValue(HOST_DEVICE)
    isEffectiveSandboxNode.mockReturnValue(false)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    resetAll()
    vi.restoreAllMocks()
  })

  /** Sandbox seals a signal to the host; the host ledger opens it as the dispatcher would. */
  async function sandboxToHost(bodyJson: string): Promise<{ opened: OpenedServiceRpc; hostDb: any }> {
    const { sandboxDb, hostDb } = makeEligibleHostAiPair()
    const inner = buildHostAiP2pSignalUnifiedRelayWire({
      handshakeId: PAIR_HID,
      senderDeviceId: SANDBOX_DEVICE,
      receiverDeviceId: HOST_DEVICE,
      p2pSignalBodyJson: bodyJson,
    })
    const env = sealOrThrow(sandboxDb, 'host_ai_signal', SANDBOX_DEVICE, HOST_DEVICE, inner as never)
    const opened = await openServiceRpc(hostDb, env, { localDeviceId: HOST_DEVICE })
    if (!opened.ok) throw new Error(`open failed: ${opened.code}`)
    return { opened, hostDb }
  }

  function ctxFor(db: unknown) {
    return {
      relayMessageId: 'relay-sig-1',
      capsule: {},
      db,
      ssoSession: {} as never,
      sendAck: vi.fn(),
      getOidcToken: async () => 'tok',
    }
  }

  it('flag OFF → refuses with E_HOST_AI_UNIFIED_RELAY_DISABLED and dispatches nothing', async () => {
    const dispatchP2pSignal = vi.fn(() => true)
    _setHostAiUnifiedRelayHandlerDepsForTests({ dispatchP2pSignal })
    const { opened, hostDb } = await sandboxToHost(p2pBody(SANDBOX_DEVICE, HOST_DEVICE))

    const out = await handleHostAiUnifiedServiceRpc(ctxFor(hostDb), opened)

    expect(out).toMatchObject({ ok: false, code: 'E_HOST_AI_UNIFIED_RELAY_DISABLED' })
    expect(dispatchP2pSignal).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('refuse reason=unified_relay_disabled'))
  })

  it('flag ON (host) → dispatches the decrypted p2p_signal payload to the existing consumer', async () => {
    enableUnifiedRelay()
    const dispatchP2pSignal = vi.fn((..._a: unknown[]) => true)
    _setHostAiUnifiedRelayHandlerDepsForTests({ dispatchP2pSignal })
    const body = p2pBody(SANDBOX_DEVICE, HOST_DEVICE)
    const { opened, hostDb } = await sandboxToHost(body)
    const ctx = ctxFor(hostDb)

    const out = await handleHostAiUnifiedServiceRpc(ctx, opened)

    expect(out).toEqual({ ok: true })
    expect(dispatchP2pSignal).toHaveBeenCalledTimes(1)
    const [msg, relayId, getDb] = dispatchP2pSignal.mock.calls[0]! as [Record<string, unknown>, string, () => unknown]
    expect(msg).toEqual({ type: 'p2p_signal', id: 'relay-sig-1', payload: JSON.parse(body) })
    expect(relayId).toBe('relay-sig-1')
    expect(getDb()).toBe(hostDb)
    expect(ctx.sendAck).not.toHaveBeenCalled()
  })

  it('flag ON (sandbox receiver) → the sandbox inbound allowlist admits host_ai_p2p_signal_v1', async () => {
    enableUnifiedRelay()
    isEffectiveSandboxNode.mockReturnValue(true)
    const dispatchP2pSignal = vi.fn(() => true)
    _setHostAiUnifiedRelayHandlerDepsForTests({ dispatchP2pSignal })
    const { opened, hostDb } = await sandboxToHost(p2pBody(SANDBOX_DEVICE, HOST_DEVICE))
    expect(await handleHostAiUnifiedServiceRpc(ctxFor(hostDb), opened)).toEqual({ ok: true })
    expect(dispatchP2pSignal).toHaveBeenCalledTimes(1)
  })

  it('flag ON → refuses an inner type outside the receive allowlist (defence in depth)', async () => {
    enableUnifiedRelay()
    const dispatchP2pSignal = vi.fn(() => true)
    _setHostAiUnifiedRelayHandlerDepsForTests({ dispatchP2pSignal })
    const { opened, hostDb } = await sandboxToHost(p2pBody(SANDBOX_DEVICE, HOST_DEVICE))
    const out = await handleHostAiUnifiedServiceRpc(ctxFor(hostDb), { ...opened, innerType: 'ingestion_poll_request' })
    expect(out).toMatchObject({ ok: false, code: 'E_HOST_AI_UNIFIED_RELAY_FORBIDDEN' })
    expect(dispatchP2pSignal).not.toHaveBeenCalled()
  })

  it('flag ON → refuses a p2p_signal_body that is not a JSON object', async () => {
    enableUnifiedRelay()
    const dispatchP2pSignal = vi.fn(() => true)
    _setHostAiUnifiedRelayHandlerDepsForTests({ dispatchP2pSignal })
    const { opened, hostDb } = await sandboxToHost('not json')
    const out = await handleHostAiUnifiedServiceRpc(ctxFor(hostDb), opened)
    expect(out).toMatchObject({ ok: false, code: 'E_HOST_AI_UNIFIED_RELAY_INVALID' })
    expect(dispatchP2pSignal).not.toHaveBeenCalled()
  })

  it('flag ON → refuses a p2p body that names another handshake than the signed envelope', async () => {
    enableUnifiedRelay()
    const dispatchP2pSignal = vi.fn(() => true)
    _setHostAiUnifiedRelayHandlerDepsForTests({ dispatchP2pSignal })
    const body = JSON.stringify({ ...JSON.parse(p2pBody(SANDBOX_DEVICE, HOST_DEVICE)), handshake_id: 'hs-other' })
    const { opened, hostDb } = await sandboxToHost(body)
    const out = await handleHostAiUnifiedServiceRpc(ctxFor(hostDb), opened)
    expect(out).toMatchObject({ ok: false, code: 'E_HOST_AI_UNIFIED_RELAY_INVALID' })
    expect(dispatchP2pSignal).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('p2p_body_handshake_mismatch'))
  })

  it('flag ON → refuses an inner wire whose routing differs from the signed envelope', async () => {
    enableUnifiedRelay()
    const dispatchP2pSignal = vi.fn(() => true)
    _setHostAiUnifiedRelayHandlerDepsForTests({ dispatchP2pSignal })
    const { opened, hostDb } = await sandboxToHost(p2pBody(SANDBOX_DEVICE, HOST_DEVICE))
    const inner = { ...(opened.inner as Record<string, unknown>), sender_device_id: 'dev-someone-else' }
    const out = await handleHostAiUnifiedServiceRpc(ctxFor(hostDb), { ...opened, inner } as OpenedServiceRpc)
    expect(out).toMatchObject({ ok: false, code: 'E_HOST_AI_UNIFIED_RELAY_INVALID' })
    expect(dispatchP2pSignal).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('routing_mismatch'))
  })
})
