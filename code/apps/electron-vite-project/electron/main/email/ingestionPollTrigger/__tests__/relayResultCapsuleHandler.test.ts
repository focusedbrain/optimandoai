/**
 * A5 — host handler for an opened sealed poll result (purpose ingestion_poll_result):
 * match pending, record ack, resolve waiter, async UI notify. Host only.
 *
 * Real v3 seal/open with the pair ledgers (serviceRpcV3Pair): the sandbox seals the result and the
 * host opens it as the dispatcher would before calling the handler.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  openServiceRpc,
  sealServiceRpc,
  type OpenedServiceRpc,
  type SealedServiceRpcEnvelope,
} from '../../../serviceRpc/sealedServiceRpc'
import {
  HOST_DEVICE,
  PAIR_HID,
  SANDBOX_DEVICE,
  makeServiceRpcV3Pair,
} from '../../../serviceRpc/__tests__/serviceRpcV3Pair'
import { INGESTION_POLL_SCHEMA_VERSION } from '../wire'
import {
  _resetHostIngestionPollAcksForTests,
  getLastHostIngestionPollAck,
} from '../hostAckStore'
import {
  _resetHostIngestionPollPendingForTests,
  getHostIngestionPollPending,
  registerHostIngestionPollPending,
} from '../hostPendingStore'
import {
  _resetHostIngestionPollCompletionForTests,
  waitForHostIngestionPollResult,
} from '../hostIngestionPollCompletion'
import {
  _setIngestionPollResultRelayHandlerDepsForTests,
  handleIngestionPollRelayResult,
  mapIngestionPollWireToHostAck,
} from '../relayResultCapsuleHandler'
import type { IngestionPollRelayCapsuleContext } from '../relayCapsuleHandler'
import type { IngestionPollErrorWire, IngestionPollResultWire } from '../wire'

const getInstanceId = vi.hoisted(() => vi.fn(() => 'dev-host-1'))
const isEffectiveSandboxNode = vi.hoisted(() => vi.fn((_db: unknown) => false))
const webContentsSend = vi.hoisted(() => vi.fn())

vi.mock('../../../orchestrator/orchestratorModeStore', () => ({
  getInstanceId: () => getInstanceId(),
}))

vi.mock('../../../sandbox/sandboxOutboundPolicy', () => ({
  isEffectiveSandboxNode: (db: unknown) => isEffectiveSandboxNode(db),
}))

vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('electron')>()
  return {
    ...actual,
    BrowserWindow: {
      getAllWindows: () => [
        {
          isDestroyed: () => false,
          webContents: { send: webContentsSend },
        },
      ],
    },
  }
})

function makeResultWire(requestId: string, overrides: Partial<IngestionPollResultWire> = {}): IngestionPollResultWire {
  return {
    type: 'ingestion_poll_result',
    schema_version: INGESTION_POLL_SCHEMA_VERSION,
    request_id: requestId,
    handshake_id: PAIR_HID,
    sender_device_id: SANDBOX_DEVICE,
    target_device_id: HOST_DEVICE,
    created_at: new Date().toISOString(),
    account_id: 'acc-a5',
    poll_status: 'ok',
    fetched: 3,
    depackaged: 3,
    delivered: 2,
    held: 0,
    ...overrides,
  }
}

describe('handleIngestionPollRelayResult (A5, sealed service RPC v3)', () => {
  let sandboxDb: any
  let hostDb: any

  function sealFromSandbox(inner: object): SealedServiceRpcEnvelope {
    const sealed = sealServiceRpc(sandboxDb, {
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      receiver_device_id: HOST_DEVICE,
      purpose: 'ingestion_poll_result',
      plaintextJson: inner,
    })
    if (!sealed.ok) throw new Error(`${sealed.code} ${sealed.message}`)
    return sealed.envelope
  }

  /** Seal on the sandbox and open on the host, as the dispatcher does before routing. */
  async function deliver(inner: object): Promise<{ ctx: IngestionPollRelayCapsuleContext; opened: OpenedServiceRpc }> {
    const envelope = sealFromSandbox(inner)
    const opened = await openServiceRpc(hostDb, JSON.parse(JSON.stringify(envelope)), { localDeviceId: HOST_DEVICE })
    if (!opened.ok) throw new Error(`${opened.code} ${opened.message}`)
    const ctx: IngestionPollRelayCapsuleContext = {
      relayMessageId: `relay-${envelope.message_id}`,
      capsule: envelope as unknown as Record<string, unknown>,
      db: hostDb,
      ssoSession: { wrdesk_user_id: 'u1' } as never,
      sendAck: vi.fn(),
      getOidcToken: async () => 'tok',
    }
    return { ctx, opened }
  }

  beforeEach(() => {
    ;({ sandboxDb, hostDb } = makeServiceRpcV3Pair())
    webContentsSend.mockReset()
    getInstanceId.mockReturnValue(HOST_DEVICE)
    isEffectiveSandboxNode.mockReturnValue(false)
    _resetHostIngestionPollAcksForTests()
    _resetHostIngestionPollPendingForTests()
    _resetHostIngestionPollCompletionForTests()
    _setIngestionPollResultRelayHandlerDepsForTests(null)
  })

  it('matches pending, records ack, resolves the waiter and notifies the UI', async () => {
    const requestId = 'req-a5-ok'
    registerHostIngestionPollPending({ requestId, accountId: 'acc-a5', timeoutMs: 60_000 })
    const waiter = waitForHostIngestionPollResult(requestId, 60_000)
    const onAckRecorded = vi.fn()
    const { ctx, opened } = await deliver(makeResultWire(requestId))

    const outcome = await handleIngestionPollRelayResult(ctx, opened, { onAckRecorded })

    expect(outcome).toEqual({ ok: true })
    // The dispatcher acks; the handler never does.
    expect(ctx.sendAck).not.toHaveBeenCalled()
    expect(getHostIngestionPollPending(requestId)).toBeUndefined()

    const ack = getLastHostIngestionPollAck('acc-a5')
    expect(ack?.requestId).toBe(requestId)
    expect(ack?.pollStatus).toBe('ok')
    expect(ack?.delivered).toBe(2)
    expect(onAckRecorded).toHaveBeenCalledWith(expect.objectContaining({ requestId, delivered: 2 }))

    await expect(waiter).resolves.toMatchObject({ requestId, delivered: 2, pollStatus: 'ok' })
    expect(webContentsSend).toHaveBeenCalledWith(
      'email:hostIngestionPollComplete',
      expect.objectContaining({ accountId: 'acc-a5', requestId, delivered: 2 }),
    )
  })

  it('HELD poll_status maps to loud failure ack shape', async () => {
    const requestId = 'req-a5-held'
    registerHostIngestionPollPending({ requestId, accountId: 'acc-held', timeoutMs: 60_000 })
    const wire = makeResultWire(requestId, {
      poll_status: 'held_read_consent_missing',
      fetched: 0,
      delivered: 0,
      held: 1,
    })
    const ack = mapIngestionPollWireToHostAck('acc-held', wire)
    expect(ack.pollStatus).toBe('held_read_consent_missing')
    expect(ack.held).toBe(1)

    const { ctx, opened } = await deliver(wire)
    await handleIngestionPollRelayResult(ctx, opened)

    expect(getLastHostIngestionPollAck('acc-held')?.pollStatus).toBe('held_read_consent_missing')
  })

  it('ingestion_poll_error maps to trigger_unreachable / held_fetch_failed', async () => {
    const requestId = 'req-a5-err'
    registerHostIngestionPollPending({ requestId, accountId: 'acc-err', timeoutMs: 60_000 })
    const errorWire: IngestionPollErrorWire = {
      type: 'ingestion_poll_error',
      schema_version: INGESTION_POLL_SCHEMA_VERSION,
      request_id: requestId,
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      target_device_id: HOST_DEVICE,
      created_at: new Date().toISOString(),
      code: 'E_INGESTION_POLL_LINK_DOWN',
      message: 'link down',
    }
    const { ctx, opened } = await deliver(errorWire)
    expect(opened.innerType).toBe('ingestion_poll_error')

    expect(await handleIngestionPollRelayResult(ctx, opened)).toEqual({ ok: true })
    expect(getLastHostIngestionPollAck('acc-err')?.pollStatus).toBe('trigger_unreachable')

    const authId = 'req-a5-auth'
    registerHostIngestionPollPending({ requestId: authId, accountId: 'acc-auth', timeoutMs: 60_000 })
    const auth = await deliver({ ...errorWire, request_id: authId, code: 'E_INGESTION_POLL_AUTH' })
    await handleIngestionPollRelayResult(auth.ctx, auth.opened)
    expect(getLastHostIngestionPollAck('acc-auth')?.pollStatus).toBe('held_fetch_failed')
  })

  it('a second result for the same request_id (new envelope) is ignored idempotently', async () => {
    const requestId = 'req-a5-dup'
    registerHostIngestionPollPending({ requestId, accountId: 'acc-dup', timeoutMs: 60_000 })

    const first = await deliver(makeResultWire(requestId))
    expect(await handleIngestionPollRelayResult(first.ctx, first.opened)).toEqual({ ok: true })
    const firstAck = getLastHostIngestionPollAck('acc-dup')
    webContentsSend.mockClear()

    const second = await deliver(makeResultWire(requestId, { delivered: 99 }))
    expect(await handleIngestionPollRelayResult(second.ctx, second.opened)).toEqual({ ok: true })

    expect(webContentsSend).not.toHaveBeenCalled()
    expect(getLastHostIngestionPollAck('acc-dup')).toEqual(firstAck)
  })

  it('an unmatched result (no pending request) records nothing', async () => {
    const { ctx, opened } = await deliver(makeResultWire('req-never-sent'))
    expect(await handleIngestionPollRelayResult(ctx, opened)).toEqual({ ok: true })
    expect(getLastHostIngestionPollAck('acc-a5')).toBeUndefined()
    expect(webContentsSend).not.toHaveBeenCalled()
  })

  it('is host only: a ledger-proven sandbox refuses poll results without touching pending state', async () => {
    const requestId = 'req-sbx-refuse'
    registerHostIngestionPollPending({ requestId, accountId: 'acc-sbx', timeoutMs: 60_000 })
    const { ctx, opened } = await deliver(makeResultWire(requestId, { account_id: 'acc-sbx' }))
    isEffectiveSandboxNode.mockReturnValue(true)

    const outcome = await handleIngestionPollRelayResult(ctx, opened)

    expect(outcome).toMatchObject({ ok: false, code: 'E_INGESTION_POLL_FORBIDDEN' })
    expect(isEffectiveSandboxNode).toHaveBeenCalledWith(hostDb)
    expect(getHostIngestionPollPending(requestId)).toBeDefined()
    expect(getLastHostIngestionPollAck('acc-sbx')).toBeUndefined()
    expect(webContentsSend).not.toHaveBeenCalled()
  })

  it('refuses an inner poll wire that is not a valid poll envelope', async () => {
    const requestId = 'req-a5-invalid'
    registerHostIngestionPollPending({ requestId, accountId: 'acc-inv', timeoutMs: 60_000 })
    // Right inner type for the purpose, missing the base envelope fields.
    const { ctx, opened } = await deliver({ type: 'ingestion_poll_result', request_id: requestId })

    const outcome = await handleIngestionPollRelayResult(ctx, opened)

    expect(outcome).toMatchObject({ ok: false, code: 'E_INGESTION_POLL_PROTOCOL' })
    expect(getHostIngestionPollPending(requestId)).toBeDefined()
    expect(getLastHostIngestionPollAck('acc-inv')).toBeUndefined()
  })
})
