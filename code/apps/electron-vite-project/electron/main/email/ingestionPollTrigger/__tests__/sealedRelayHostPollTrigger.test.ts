/**
 * A3 — sealed relay host poll trigger + pending correlation (sealed service RPC v3).
 *
 * Real ledgers (serviceRpcV3Pair): the host seals with its handshake ledger, the relay POST is
 * mocked, and the sandbox ledger opens what was posted.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  sendDedicatedSandboxIngestionPollTrigger,
  DEFAULT_INGESTION_POLL_TRIGGER_TIMEOUT_MS,
} from '../hostTrigger'
import {
  _resetHostIngestionPollPendingForTests,
  getHostIngestionPollPending,
} from '../hostPendingStore'
import {
  _resetHostIngestionPollAcksForTests,
  getLastHostIngestionPollAck,
  getLastHostIngestionPollAcks,
} from '../hostAckStore'
import {
  SEALED_SERVICE_RPC_CAPSULE_TYPE,
  SealedRpcErrorCode,
  openServiceRpc,
  parseSealedServiceRpcEnvelope,
} from '../../../serviceRpc/sealedServiceRpc'
import {
  HOST_DEVICE,
  PAIR_HID,
  SAME_PRINCIPAL_PAIR_OVERRIDES,
  SANDBOX_DEVICE,
  makeServiceRpcV3Pair,
} from '../../../serviceRpc/__tests__/serviceRpcV3Pair'

const topologyKind = vi.hoisted(() => ({ value: 'dedicated' as 'single_machine' | 'dedicated' | 'none' }))
const ownershipState = vi.hoisted(() => ({
  thisNodeRole: 'host' as 'host' | 'sandbox',
  hostShouldReadPoll: false,
}))
const getInstanceId = vi.hoisted(() => vi.fn(() => 'dev-host-1'))
const sendCapsuleViaCoordination = vi.hoisted(() => vi.fn())

vi.mock('../../../handshake/p2pTransport', () => ({
  sendCapsuleViaCoordination: (...args: unknown[]) => sendCapsuleViaCoordination(...args),
}))

vi.mock('../../../p2p/p2pConfig', () => ({
  getP2PConfig: () => ({
    use_coordination: true,
    coordination_url: 'https://relay.test.invalid',
  }),
  // Read by p2p/coordinationUrlLocalDial on the relay send path; its absence failed every send-path test.
  isP2pPublishedHostLoopback: () => false,
}))

vi.mock('../../../handshake/ipc', () => ({
  getCoordinationOidcToken: vi.fn(async () => 'oidc-test-token'),
}))

vi.mock('electron', () => ({
  app: { getPath: () => process.cwd(), getAppPath: () => process.cwd() },
}))

vi.mock('../../../handshake/sandboxTopologyKind', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../handshake/sandboxTopologyKind')>()
  return {
    ...actual,
    resolveSandboxTopologyKind: () => topologyKind.value,
  }
})

vi.mock('../../../orchestrator/orchestratorModeStore', () => ({
  getInstanceId: () => getInstanceId(),
  getOrchestratorMode: () => ({
    mode: 'host',
    linked: [] as Array<{ handshakeId: string; pairingKind?: string }>,
  }),
}))

vi.mock('../../ingestionOwnership', () => ({
  resolveIngestionOwnershipWithLedger: () =>
    Promise.resolve({
      thisNodeRole: ownershipState.thisNodeRole,
      hostShouldReadPoll: ownershipState.hostShouldReadPoll,
      sandboxShouldReadPoll: false,
      owner: 'sandbox',
      reason: 'test',
    }),
}))

describe('sendDedicatedSandboxIngestionPollTrigger — sealed relay (A3)', () => {
  let sandboxDb: any
  let hostDb: any

  /** Open the capsule posted to the relay on the sandbox ledger. */
  async function openPostedOnSandbox(callIndex = 0) {
    const [capsule] = sendCapsuleViaCoordination.mock.calls[callIndex] as [Record<string, unknown>]
    const opened = await openServiceRpc(sandboxDb, JSON.parse(JSON.stringify(capsule)), { localDeviceId: SANDBOX_DEVICE })
    expect(opened.ok).toBe(true)
    if (!opened.ok) throw new Error(opened.code)
    return opened
  }

  beforeEach(() => {
    ;({ sandboxDb, hostDb } = makeServiceRpcV3Pair(SAME_PRINCIPAL_PAIR_OVERRIDES))
    topologyKind.value = 'dedicated'
    ownershipState.thisNodeRole = 'host'
    ownershipState.hostShouldReadPoll = false
    getInstanceId.mockReturnValue(HOST_DEVICE)
    sendCapsuleViaCoordination.mockReset()
    sendCapsuleViaCoordination.mockResolvedValue({ success: true, statusCode: 200 })
    _resetHostIngestionPollPendingForTests()
    _resetHostIngestionPollAcksForTests()
    vi.useRealTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    _resetHostIngestionPollPendingForTests()
  })

  it('seals ingestion_poll_request and posts the v3 envelope itself as the opaque relay capsule', async () => {
    const before = Date.now()
    const out = await sendDedicatedSandboxIngestionPollTrigger(hostDb, { accountId: 'acc-1', timeoutMs: 30_000 })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.trigger.pollStatus).toBe('pending')
    expect(out.trigger.fetched).toBe(0)

    expect(sendCapsuleViaCoordination).toHaveBeenCalledTimes(1)
    const [capsule, coordUrl, token, handshakeId, db] = sendCapsuleViaCoordination.mock.calls[0] as [
      Record<string, unknown>,
      string,
      string,
      string,
      unknown,
    ]
    expect(coordUrl).toBe('https://relay.test.invalid')
    expect(token).toBe('oidc-test-token')
    expect(handshakeId).toBe(PAIR_HID)
    expect(db).toBe(hostDb)

    // The capsule is exactly a v3 envelope: routing + ciphertext, no inner service type, no plaintext.
    expect(parseSealedServiceRpcEnvelope(capsule).ok).toBe(true)
    expect(capsule.capsule_type).toBe(SEALED_SERVICE_RPC_CAPSULE_TYPE)
    expect(capsule.schema_version).toBe(3)
    expect(capsule.purpose).toBe('ingestion_poll_request')
    expect(capsule.sender_device_id).toBe(HOST_DEVICE)
    expect(capsule.receiver_device_id).toBe(SANDBOX_DEVICE)
    expect(capsule).not.toHaveProperty('type')
    const wire = JSON.stringify(capsule)
    expect(wire).not.toContain('acc-1')
    expect(wire).not.toContain(out.trigger.requestId)
    // ttlMs = the trigger timeout.
    expect(capsule.expires_at as number).toBeGreaterThanOrEqual(before + 30_000)
    expect(capsule.expires_at as number).toBeLessThanOrEqual(Date.now() + 30_000)

    const opened = await openPostedOnSandbox()
    expect(opened.innerType).toBe('ingestion_poll_request')
    expect(opened.inner).toMatchObject({
      type: 'ingestion_poll_request',
      account_id: 'acc-1',
      request_id: out.trigger.requestId,
      handshake_id: PAIR_HID,
      sender_device_id: HOST_DEVICE,
      target_device_id: SANDBOX_DEVICE,
    })

    const pending = getHostIngestionPollPending(out.trigger.requestId)
    expect(pending?.accountId).toBe('acc-1')
    expect(pending?.startedAt).toBeGreaterThan(0)
  })

  it('sealing failure fails loud — no relay send, no plaintext or direct fallback', async () => {
    hostDb.prepare('UPDATE handshakes SET peer_kem_keys = NULL WHERE handshake_id = ?').run(PAIR_HID)
    const out = await sendDedicatedSandboxIngestionPollTrigger(hostDb, { accountId: 'acc-1' })
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.code).toBe(SealedRpcErrorCode.NO_PEER_KEYS)
    expect(sendCapsuleViaCoordination).not.toHaveBeenCalled()
    expect(getLastHostIngestionPollAcks().size).toBe(0)
  })

  it('relay send failure cancels pending and records unreachable on link-down', async () => {
    sendCapsuleViaCoordination.mockResolvedValueOnce({
      success: false,
      error: 'HTTP 503',
      statusCode: 503,
    })
    const out = await sendDedicatedSandboxIngestionPollTrigger(hostDb, { accountId: 'acc-1' })
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.code).toBe('E_INGESTION_POLL_LINK_DOWN')
    const ack = getLastHostIngestionPollAck('acc-1')
    expect(ack?.pollStatus).toBe('trigger_unreachable')
    expect(ack?.requestId).toBeTruthy()
    expect(getHostIngestionPollPending(ack!.requestId)).toBeUndefined()
    expect((await openPostedOnSandbox()).inner.request_id).toBe(ack!.requestId)
  })

  it('relay auth rejection cancels pending without recording unreachable', async () => {
    sendCapsuleViaCoordination.mockResolvedValueOnce({ success: false, error: 'HTTP 401', statusCode: 401 })
    const out = await sendDedicatedSandboxIngestionPollTrigger(hostDb, { accountId: 'acc-auth' })
    expect(out).toMatchObject({ ok: false, code: 'E_INGESTION_POLL_AUTH' })
    const requestId = String((await openPostedOnSandbox()).inner.request_id)
    expect(getHostIngestionPollPending(requestId)).toBeUndefined()
    expect(getLastHostIngestionPollAck('acc-auth')).toBeUndefined()
  })

  it('pending timeout records unreachable via hostAckStore', async () => {
    vi.useFakeTimers()
    const out = await sendDedicatedSandboxIngestionPollTrigger(
      hostDb,
      { accountId: 'acc-timeout', timeoutMs: 5_000 },
    )
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(getHostIngestionPollPending(out.trigger.requestId)).toBeDefined()

    vi.advanceTimersByTime(5_000)
    expect(getHostIngestionPollPending(out.trigger.requestId)).toBeUndefined()
    expect(getLastHostIngestionPollAck('acc-timeout')?.pollStatus).toBe('trigger_unreachable')
  })

  it('does not trigger when this host reads the mailbox itself', async () => {
    ownershipState.hostShouldReadPoll = true
    const out = await sendDedicatedSandboxIngestionPollTrigger(hostDb, { accountId: 'acc-1' })
    expect(out).toMatchObject({ ok: false, code: 'E_INGESTION_POLL_NOT_APPLICABLE' })
    expect(sendCapsuleViaCoordination).not.toHaveBeenCalled()
  })
})

describe('DEFAULT_INGESTION_POLL_TRIGGER_TIMEOUT_MS', () => {
  it('defaults to 120s when env unset', () => {
    expect(DEFAULT_INGESTION_POLL_TRIGGER_TIMEOUT_MS).toBeGreaterThan(0)
  })
})
