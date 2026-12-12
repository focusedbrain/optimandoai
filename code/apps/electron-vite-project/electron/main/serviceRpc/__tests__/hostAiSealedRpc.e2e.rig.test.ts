/**
 * Regression gate — Host AI over sealed service RPC v3, end to end through a REAL relay.
 *
 * Two real handshake instances (separate sqlite ledgers, separate identities) form a v4
 * handshake over the local coordination relay (pinned hybrid keys on both sides). Then:
 *   1. the sandbox sends "hi" with the production sender (sendSealedHostAiInferenceRequest):
 *      sealServiceRpc → relaySend → p2pTransport POST → relay → host WebSocket;
 *   2. the host dispatches the pushed capsule (tryHandleSealedServiceRpcRelayCapsule):
 *      open → Host AI handler → (mocked) local model → sealed host_ai_response → relay;
 *   3. the sandbox dispatches the response; the pending request resolves with the decrypted answer.
 * A tampered capsule is answered by the host with the relay error ack; the relay forwards it to the
 * sandbox device and the pending request resolves with the typed code (not a timeout).
 *
 * Boundary: the internal same-principal Host↔Sandbox pair needs two OS processes (two orchestrator
 * instance ids), see handshake/__tests__/rig/README.md. Here the two rows formed by the real v4
 * handshake are given the internal host/sandbox routing columns afterwards; every key, pin,
 * signature and ciphertext is the real handshake's. Only the local model run is mocked.
 *
 * Run under Electron's Node ABI: `node scripts/vitest-electron.cjs run <thisFile>`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import WebSocket from 'ws'

import { startRelayHarness, type RelayHarness } from '../../handshake/__tests__/rig/coordinationRelayHarness'
import { installInMemoryConnectOffers, uninstallInMemoryConnectOffers } from '../../handshake/__tests__/connectOfferConsentTestKit'
import { formActiveV4, makeRigDb } from '../../handshake/__tests__/v4RigHelpers'
import { _resetEmailSendFn } from '../../handshake/emailTransport'
import { _resetSSOSessionProvider, setOidcTokenProvider } from '../../handshake/ipc'
import { buildTestSession } from '../../handshake/sessionFactory'
import { getHandshakePins } from '../../handshake/peerKeyPins'
import type { SSOSession } from '../../handshake/types'

// ── The two devices of the run (set once the v4 handshake is ACTIVE) ──
const HOST_DEVICE = 'dev-host-e2e'
const SANDBOX_DEVICE = 'dev-sandbox-e2e'
const HOST_USER = 'hostaiowner'
const SANDBOX_USER = 'hostaisandbox'
const HOST_TOKEN = `test-${HOST_USER}-pro`
const SANDBOX_TOKEN = `test-${SANDBOX_USER}-pro`

const e2e = vi.hoisted(() => ({
  device: null as null | 'dev-host-e2e' | 'dev-sandbox-e2e',
  relayUrl: '',
  sandboxDb: null as unknown,
}))

vi.mock('../../orchestrator/orchestratorModeStore', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../orchestrator/orchestratorModeStore')>()
  return {
    ...real,
    getInstanceId: () => e2e.device ?? real.getInstanceId(),
    isHostMode: () => (e2e.device ? e2e.device === 'dev-host-e2e' : real.isHostMode()),
    isSandboxMode: () => (e2e.device ? e2e.device === 'dev-sandbox-e2e' : real.isSandboxMode()),
    getOrchestratorMode: () =>
      e2e.device
        ? { ...real.getOrchestratorMode(), mode: e2e.device === 'dev-host-e2e' ? 'host' : 'sandbox' }
        : real.getOrchestratorMode(),
  }
})

vi.mock('../../p2p/p2pConfig', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../p2p/p2pConfig')>()
  return {
    ...real,
    getP2PConfig: (db: unknown) =>
      e2e.relayUrl
        ? { ...real.getP2PConfig(db as never), use_coordination: true, coordination_enabled: true, coordination_url: e2e.relayUrl }
        : real.getP2PConfig(db as never),
  }
})

vi.mock('../../internalInference/dbAccess', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../internalInference/dbAccess')>()
  return { ...real, getHandshakeDbForInternalInference: async () => e2e.sandboxDb }
})

/** The Host's local model: answers from the decrypted prompt (proves the Host read it). */
vi.mock('../../internalInference/hostInferenceExecute', () => ({
  runHostInternalInference: async (ctx: { requestId: string; handshakeId: string; hostDeviceId: string; peerDeviceId: string; messages: Array<{ content: string }> }) => ({
    wire: {
      type: 'internal_inference_result',
      schema_version: 1,
      request_id: ctx.requestId,
      handshake_id: ctx.handshakeId,
      sender_device_id: ctx.hostDeviceId,
      target_device_id: ctx.peerDeviceId,
      created_at: new Date().toISOString(),
      model: 'host-model',
      output: `host answer to: ${ctx.messages.map((m) => m.content).join(' ')}`,
      duration_ms: 5,
    },
    log: { prompt_bytes: 2, message_count: 1, duration_ms: 5 },
  }),
}))

import { sendSealedHostAiInferenceRequest } from '../../internalInference/hostAiSealedInferenceRelaySend'
import { tryHandleSealedServiceRpcRelayCapsule } from '../../email/ingestionPollTrigger/sealedServiceRpcRelayDispatch'
import { handleSealedServiceRpcRejection, _resetSealedServiceRpcOutboxForTests } from '../sealedServiceRpcOutbox'
import { _resetPendingForTests } from '../../internalInference/pendingRequests'
import { b64uDecode, b64uEncode } from '@repo/wr-crypto'

function session(user: string): SSOSession {
  return buildTestSession({ wrdesk_user_id: user, sub: user, email: `${user}@dev.test` })
}

const SAME_PRINCIPAL = JSON.stringify({
  email: `${HOST_USER}@dev.test`,
  wrdesk_user_id: HOST_USER,
  iss: 'https://auth.wrdesk.com',
  sub: HOST_USER,
})

/** Give the real v4 rows the internal Host↔Sandbox routing (see the boundary note above). */
function makeInternalHostSandboxRow(db: any, hid: string): void {
  db.prepare(
    `UPDATE handshakes
        SET handshake_type = 'internal', initiator_json = ?, acceptor_json = ?,
            initiator_coordination_device_id = ?, acceptor_coordination_device_id = ?,
            initiator_device_role = 'host', acceptor_device_role = 'sandbox',
            internal_coordination_identity_complete = 1, internal_coordination_repair_needed = 0
      WHERE handshake_id = ?`,
  ).run(SAME_PRINCIPAL, SAME_PRINCIPAL, HOST_DEVICE, SANDBOX_DEVICE, hid)
}

type Inbox = { capsules: Array<{ id: string; capsule: Record<string, unknown> }>; ingestAcks: Array<Record<string, unknown>> }

function connectDevice(relay: RelayHarness, token: string, deviceId: string): Promise<{ ws: WebSocket; inbox: Inbox }> {
  return new Promise((resolve, reject) => {
    const q = new URLSearchParams({ device_id: deviceId })
    const ws = new WebSocket(`${relay.wsUrl()}?${q.toString()}`, { headers: { Authorization: `Bearer ${token}` } })
    const inbox: Inbox = { capsules: [], ingestAcks: [] }
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as Record<string, unknown>
      if (msg.type === 'capsule' && typeof msg.id === 'string') inbox.capsules.push({ id: msg.id, capsule: msg.capsule as Record<string, unknown> })
      if (msg.type === 'beap_ingest_ack') inbox.ingestAcks.push(msg)
    })
    ws.on('open', () => resolve({ ws, inbox }))
    ws.on('error', reject)
  })
}

/** The sealed service RPC capsule with this purpose (the relay also pushes the stored handshake capsules on connect). */
function sealed(inbox: Inbox, purpose: string) {
  return () => inbox.capsules.find((c) => c.capsule.capsule_type === 'sealed_service_rpc' && c.capsule.purpose === purpose)
}

async function waitFor<T>(what: string, take: () => T | undefined, ms = 5000): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const v = take()
    if (v !== undefined) return v
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** One device's coordination client, as p2p/coordinationWs builds the dispatcher context. */
function dispatchOn(
  device: typeof HOST_DEVICE | typeof SANDBOX_DEVICE,
  conn: { ws: WebSocket },
  db: unknown,
  who: SSOSession,
  token: string,
  msg: { id: string; capsule: Record<string, unknown> },
): Promise<void> {
  e2e.device = device
  return tryHandleSealedServiceRpcRelayCapsule({
    relayMessageId: msg.id,
    capsule: msg.capsule,
    db,
    ssoSession: who,
    sendAck: (ids) => conn.ws.send(JSON.stringify({ type: 'ack', ids })),
    getOidcToken: async () => token,
    rejectToSender: (r) =>
      conn.ws.send(
        JSON.stringify({
          type: 'beap_ingest_ack',
          relay_id: msg.id,
          handshake_id: r.handshakeId,
          row_id: r.messageId,
          status: 'error',
          reason_code: r.code,
        }),
      ),
  })
}

describe('Host AI sealed RPC v3 end to end (real v4 handshake, real relay)', () => {
  let relay: RelayHarness

  beforeAll(async () => {
    relay = await startRelayHarness()
  })
  afterAll(async () => {
    if (relay) await relay.dispose()
  })
  beforeEach(async () => {
    await relay.resetState()
    _resetEmailSendFn()
    installInMemoryConnectOffers()
    e2e.device = null
    e2e.relayUrl = ''
    e2e.sandboxDb = null
  })
  afterEach(() => {
    uninstallInMemoryConnectOffers()
    _resetSSOSessionProvider()
    _resetSealedServiceRpcOutboxForTests()
    _resetPendingForTests()
    e2e.device = null
    e2e.relayUrl = ''
  })

  async function formPair() {
    const host = session(HOST_USER)
    const sandbox = session(SANDBOX_USER)
    const hostDb = makeRigDb()
    const sandboxDb = makeRigDb()
    // Host = initiator, Sandbox = acceptor; v4 accept + context_sync carried by the real relay.
    const { hsId, alicePins, bobPins } = await formActiveV4({
      relay, alice: host, bob: sandbox, aliceToken: HOST_TOKEN, bobToken: SANDBOX_TOKEN, aliceDb: hostDb, bobDb: sandboxDb,
    })
    expect(alicePins.peer_kem_kid).toBe(bobPins.local_kem_kid)
    expect(bobPins.peer_kem_kid).toBe(alicePins.local_kem_kid)
    makeInternalHostSandboxRow(hostDb, hsId)
    makeInternalHostSandboxRow(sandboxDb, hsId)
    // The sealer uses exactly the pins the v4 handshake wrote (no legacy key on the rows).
    expect(getHandshakePins(sandboxDb, hsId)?.peer_kem_keys).toBeTruthy()
    expect(getHandshakePins(hostDb, hsId)?.peer_kem_keys).toBeTruthy()

    e2e.relayUrl = relay.baseUrl()
    e2e.sandboxDb = sandboxDb
    // Each device's coordination bearer (the relay harness accepts test-<user>-<tier> tokens).
    setOidcTokenProvider(async () => (e2e.device === HOST_DEVICE ? HOST_TOKEN : SANDBOX_TOKEN))
    const hostConn = await connectDevice(relay, HOST_TOKEN, HOST_DEVICE)
    const sandboxConn = await connectDevice(relay, SANDBOX_TOKEN, SANDBOX_DEVICE)
    return { hsId, host, sandbox, hostDb, sandboxDb, hostConn, sandboxConn }
  }

  it('the sandbox sends "hi"; the Host answers; the decrypted answer resolves the request', async () => {
    const p = await formPair()
    try {
      e2e.device = SANDBOX_DEVICE
      const sent = await sendSealedHostAiInferenceRequest({
        handshakeId: p.hsId,
        messages: [{ role: 'user', content: 'hi' }],
        model: 'host-model',
        timeoutMs: 15_000,
      })
      expect(sent.ok, JSON.stringify(sent)).toBe(true)
      if (!sent.ok) return

      // Host: the relay pushed the sealed request; nothing of the prompt is in clear.
      const req = await waitFor('request at the host', sealed(p.hostConn.inbox, 'host_ai_request'))
      expect(req.capsule.capsule_type).toBe('sealed_service_rpc')
      expect(req.capsule.purpose).toBe('host_ai_request')
      expect(JSON.stringify(req.capsule)).not.toContain('"hi"')
      await dispatchOn(HOST_DEVICE, p.hostConn, p.hostDb, p.host, HOST_TOKEN, req)

      // Sandbox: the sealed response arrives and resolves the pending request.
      const res = await waitFor('response at the sandbox', sealed(p.sandboxConn.inbox, 'host_ai_response'))
      expect(res.capsule.purpose).toBe('host_ai_response')
      expect(JSON.stringify(res.capsule)).not.toContain('host answer to')
      await dispatchOn(SANDBOX_DEVICE, p.sandboxConn, p.sandboxDb, p.sandbox, SANDBOX_TOKEN, res)

      await expect(sent.promise).resolves.toMatchObject({ kind: 'result', output: 'host answer to: hi' })
      expect(p.sandboxConn.inbox.ingestAcks).toHaveLength(0)
    } finally {
      p.hostConn.ws.close()
      p.sandboxConn.ws.close()
    }
  })

  it('a tampered capsule is answered with the typed error through the relay, not a timeout', async () => {
    const p = await formPair()
    try {
      e2e.device = SANDBOX_DEVICE
      const sent = await sendSealedHostAiInferenceRequest({
        handshakeId: p.hsId,
        messages: [{ role: 'user', content: 'hi' }],
        model: 'host-model',
        timeoutMs: 15_000,
      })
      expect(sent.ok, JSON.stringify(sent)).toBe(true)
      if (!sent.ok) return

      const req = await waitFor('request at the host', sealed(p.hostConn.inbox, 'host_ai_request'))
      const ct = b64uDecode(String(req.capsule.ct))
      ct[0] ^= 0x01
      await dispatchOn(HOST_DEVICE, p.hostConn, p.hostDb, p.host, HOST_TOKEN, { id: req.id, capsule: { ...req.capsule, ct: b64uEncode(ct) } })

      // The relay forwards the Host's error ack to the sandbox device; the sandbox's coordination
      // client hands it to the outbox exactly as p2p/coordinationWs does.
      const ack = await waitFor('error ack at the sandbox', () => p.sandboxConn.inbox.ingestAcks[0])
      expect(ack).toMatchObject({
        handshake_id: p.hsId,
        row_id: req.capsule.message_id,
        status: 'error',
        reason_code: 'E_SEALED_RPC_BAD_SIGNATURE',
      })
      e2e.device = SANDBOX_DEVICE
      expect(handleSealedServiceRpcRejection(String(ack.handshake_id), String(ack.row_id), ack.reason_code)).toBe(true)

      await expect(sent.promise).resolves.toMatchObject({ kind: 'error', code: 'E_SEALED_RPC_BAD_SIGNATURE' })
      expect(sealed(p.sandboxConn.inbox, 'host_ai_response')()).toBeUndefined()
    } finally {
      p.hostConn.ws.close()
      p.sandboxConn.ws.close()
    }
  })
})
