/**
 * Internal pairing between two devices of one account, end to end: host and sandbox, each with its
 * own database, device id, pairing code and hybrid key sets, through the real RPCs and the real
 * inbound pipeline.
 *
 *   host     handshake.initiate (profile internal_device, sandbox's pairing code) → signed v4 initiate
 *   sandbox  ingest → staged offer → handshake.accept (consent, pins the host) → signed v4 accept
 *   host     ingests the accept (pins the sandbox)
 *   both     context_sync built as tryEnqueueContextSync builds it (internal routing fields), ingested
 *            by the other side → both ACTIVE
 *
 * Every capsule is handed over byte for byte, which is what the coordination relay does (the relay
 * rig suites prove the relay carries the signed wire unchanged).
 *
 * What it asserts (regression for 94c74ebd: an internal handshake reached ACTIVE with
 * peer_x25519_public_key_b64 and peer_mlkem768_public_key_b64 empty on both sides, so the composer
 * showed "Key material incomplete"): both rows end ACTIVE holding both peer keys, and those are
 * exactly the other device's published KEM keys for this handshake. Also: a row without them is
 * refused ACTIVE with a visible step issue, and rows pinned before the fix get their keys on open.
 *
 * The two devices share this process, so the orchestrator identity store is replaced by an
 * in-memory one that the test switches per step (it never writes orchestrator-mode.json).
 *
 * Run under Electron's Node ABI: `pnpm test:native-db <thisFile>`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'

interface Device {
  mode: 'host' | 'sandbox'
  instanceId: string
  pairingCode: string
  deviceName: string
}

const HOST: Device = { mode: 'host', instanceId: '11111111-1111-4111-8111-111111111111', pairingCode: '100200', deviceName: 'Rig-Host' }
const SANDBOX: Device = { mode: 'sandbox', instanceId: '22222222-2222-4222-8222-222222222222', pairingCode: '482917', deviceName: 'Rig-Sandbox' }

const identity = vi.hoisted(() => ({ current: null as null | { mode: 'host' | 'sandbox'; instanceId: string; pairingCode: string; deviceName: string } }))

vi.mock('../../orchestrator/orchestratorModeStore', () => {
  const cur = () => {
    if (!identity.current) throw new Error('test: no device identity set')
    return identity.current
  }
  const mode = () => ({ ...cur(), connectedPeers: [] as unknown[] })
  return {
    getOrchestratorMode: mode,
    setOrchestratorMode: () => undefined,
    isHostMode: () => cur().mode === 'host',
    isSandboxMode: () => cur().mode === 'sandbox',
    getInstanceId: () => cur().instanceId,
    getDeviceName: () => cur().deviceName,
    setDeviceName: () => undefined,
    getPairingCode: () => cur().pairingCode,
    generatePairingCode: () => '123456',
    ensurePairingCodeRegistered: async () => cur().pairingCode,
    regeneratePairingCode: async () => cur().pairingCode,
    getPairingCodeRegistrationStatus: () => ({ state: 'registered' }),
    _resetPairingCodeRegistrationForTests: () => undefined,
    setPairingCodeRegistrar: () => undefined,
    addConnectedPeer: () => undefined,
    removeConnectedPeer: () => undefined,
    addLinkedTopologyEntry: () => undefined,
    removeLinkedTopologyEntry: () => undefined,
    updatePeerStatus: () => undefined,
  }
})

import { migrateHandshakeTables, getHandshakeRecord } from '../db'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { handleIngestionRPC } from '../../ingestion/ipc'
import { installInMemoryConnectOffers, uninstallInMemoryConnectOffers } from './connectOfferConsentTestKit'
import { setEmailSendFn, _resetEmailSendFn } from '../emailTransport'
import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider } from '../ipc'
import { buildContextSyncCapsuleWithContent } from '../capsuleBuilder'
import { internalRelayCapsuleWireOptsFromRecord } from '../internalCoordinationWire'
import { buildTestSession } from '../sessionFactory'
import { getHandshakePins, peerKeyColumnsFromKem } from '../peerKeyPins'
import { commitSentV4, emitHandshakeV4 } from '../outboundV4'
import { getHandshakeHybridPublicKeys } from '../hybridKeyStore'
import { getHandshakeStepIssue, _resetHandshakeStepIssuesForTests } from '../handshakeStepIssues'
import { HandshakeState } from '../types'
import type { SSOSession } from '../types'

// One principal: both devices sign in as the same user.
const USER = 'pairuser'
const user: SSOSession = buildTestSession({ wrdesk_user_id: USER, sub: USER, email: `${USER}@dev.test` })

function makeDb(): any {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrateHandshakeTables(db)
  migrateIngestionTables(db)
  return db
}

function on(device: Device): void {
  identity.current = { ...device }
}

function ingest(json: string, db: any) {
  return handleIngestionRPC(
    'ingestion.ingest',
    { rawInput: { body: json, mime_type: 'application/vnd.beap+json' }, sourceType: 'email', transportMeta: { channel_id: 'relay:test' } },
    db,
    user,
  )
}

/** context_sync from the current device, as tryEnqueueContextSync builds it (internal routing included). */
function contextSync(db: any, device: Device, hsId: string) {
  const rec = getHandshakeRecord(db, hsId)!
  const internalWire = internalRelayCapsuleWireOptsFromRecord(rec, device.instanceId)
  expect(internalWire, 'internal routing fields complete').toBeTruthy()
  const { capsule, sealBlocks } = buildContextSyncCapsuleWithContent(user, {
    handshake_id: hsId,
    counterpartyUserId: USER,
    counterpartyEmail: user.email,
    last_seq_sent: rec.last_seq_sent ?? 0,
    last_seq_received: rec.last_seq_received ?? 0,
    last_capsule_hash_received: rec.last_capsule_hash_received,
    context_blocks: [],
    local_public_key: rec.local_public_key!,
    local_private_key: rec.local_private_key!,
    ...(internalWire ?? {}),
  })
  return emitHandshakeV4(db, capsule, { sealBlocks })
}

/** The keys a device published for this handshake, as the peer's row must hold them. */
function publishedKeys(db: any, hsId: string) {
  const pub = getHandshakeHybridPublicKeys(db, hsId)
  expect(pub, 'local hybrid key sets exist').toBeTruthy()
  return peerKeyColumnsFromKem(pub!.kem_keys)
}

describe('internal pairing host ↔ sandbox: both sides end ACTIVE with both peer keys', () => {
  const mailed: Array<{ to: string; body: string }> = []

  beforeEach(() => {
    installInMemoryConnectOffers()
    _resetHandshakeStepIssuesForTests()
    mailed.length = 0
    _resetEmailSendFn()
    setEmailSendFn(
      vi.fn().mockImplementation(async (_acct: string, payload: any) => {
        mailed.push({ to: payload.to[0], body: payload.bodyText })
        return { success: true, messageId: `m${mailed.length}` }
      }),
    )
    setSSOSessionProvider(() => user)
  })
  afterEach(() => {
    uninstallInMemoryConnectOffers()
    _resetSSOSessionProvider()
    identity.current = null
  })

  /** initiate (host) → accept (sandbox) → host ingests accept; both ACCEPTED. */
  async function pairToAccepted() {
    const hostDb = makeDb()
    const sandboxDb = makeDb()

    on(HOST)
    const init = (await handleHandshakeRPC(
      'handshake.initiate',
      {
        receiverUserId: USER,
        receiverEmail: user.email,
        fromAccountId: 'acct-host',
        profile_id: 'internal_device',
        device_name: HOST.deviceName,
        device_role: 'host',
        counterparty_device_id: SANDBOX.instanceId,
        counterparty_device_role: 'sandbox',
        counterparty_computer_name: SANDBOX.deviceName,
        counterparty_pairing_code: SANDBOX.pairingCode,
      },
      hostDb,
    )) as any
    expect(init.success, JSON.stringify(init)).toBe(true)
    const hsId: string = init.handshake_id
    expect(mailed).toHaveLength(1)
    const initiateWire = JSON.parse(mailed[0].body)
    expect(initiateWire.capsule_type).toBe('initiate')
    // The keys travel only as the signed core's kem_keys, never as the flat legacy fields.
    expect(initiateWire.core.kem_keys).toBeTruthy()
    expect(JSON.stringify(initiateWire)).not.toMatch(/sender_x25519_public_key_b64|sender_mlkem768_public_key_b64/)
    expect(initiateWire.core.receiver_device_id).toBe(SANDBOX.instanceId)

    on(SANDBOX)
    const staged = await ingest(mailed[0].body, sandboxDb)
    expect(staged?.handshake_result?.staged, JSON.stringify(staged)).toBe(true)
    const listed = (await handleHandshakeRPC('handshake.list', {}, sandboxDb)) as any
    const offerRow = (listed.records as any[]).find((r) => r.handshake_id === hsId)
    expect(offerRow, 'staged offer listed on the sandbox').toBeTruthy()
    const acc = (await handleHandshakeRPC(
      'handshake.accept',
      {
        handshake_id: hsId,
        sharing_mode: 'reciprocal',
        fromAccountId: 'acct-sandbox',
        device_name: SANDBOX.deviceName,
        device_role: 'sandbox',
        expected_preview_hash: offerRow.connect_offer_preview.preview_hash,
      },
      sandboxDb,
    )) as any
    expect(acc.success, JSON.stringify(acc)).toBe(true)
    const acceptWire = JSON.parse(mailed[mailed.length - 1].body)
    expect(acceptWire.capsule_type).toBe('accept')
    expect(acceptWire.core.kem_keys).toBeTruthy()

    const sandboxRec = getHandshakeRecord(sandboxDb, hsId)!
    expect(sandboxRec.state).toBe(HandshakeState.ACCEPTED)
    expect(sandboxRec.local_role).toBe('acceptor')
    expect(sandboxRec.same_principal).toBe(true)

    on(HOST)
    const hostAccept = await ingest(JSON.stringify(acceptWire), hostDb)
    expect(hostAccept.success, JSON.stringify(hostAccept.handshake_result ?? hostAccept)).toBe(true)
    const hostRec = getHandshakeRecord(hostDb, hsId)!
    expect(hostRec.state).toBe(HandshakeState.ACCEPTED)
    expect(hostRec.local_role).toBe('initiator')
    expect(hostRec.same_principal).toBe(true)
    expect(hostRec.acceptor_coordination_device_id).toBe(SANDBOX.instanceId)

    return { hostDb, sandboxDb, hsId }
  }

  /** Bilateral context_sync; each side sends its own first (the ACTIVE gate needs last_seq_sent >= 1). */
  async function contextSyncRoundtrip(hostDb: any, sandboxDb: any, hsId: string) {
    on(SANDBOX)
    const sandboxCs = contextSync(sandboxDb, SANDBOX, hsId)
    commitSentV4(sandboxDb, sandboxCs)
    on(HOST)
    const hostCs = contextSync(hostDb, HOST, hsId)
    commitSentV4(hostDb, hostCs)

    on(SANDBOX)
    const sandboxIn = await ingest(JSON.stringify(hostCs.wire), sandboxDb)
    on(HOST)
    const hostIn = await ingest(JSON.stringify(sandboxCs.wire), hostDb)
    return { sandboxIn, hostIn }
  }

  it('initiate → accept → context_sync: both ACTIVE, each row holds the other device\'s X25519 and ML-KEM-768 keys', async () => {
    const { hostDb, sandboxDb, hsId } = await pairToAccepted()

    // Already after accept both rows hold the peer's keys (the accept gate requires it).
    const hostAccepted = getHandshakeRecord(hostDb, hsId)!
    const sandboxAccepted = getHandshakeRecord(sandboxDb, hsId)!
    expect(hostAccepted.peer_x25519_public_key_b64).toBeTruthy()
    expect(hostAccepted.peer_mlkem768_public_key_b64).toBeTruthy()
    expect(sandboxAccepted.peer_x25519_public_key_b64).toBeTruthy()
    expect(sandboxAccepted.peer_mlkem768_public_key_b64).toBeTruthy()

    const { sandboxIn, hostIn } = await contextSyncRoundtrip(hostDb, sandboxDb, hsId)
    expect(sandboxIn.success, JSON.stringify(sandboxIn.handshake_result ?? sandboxIn)).toBe(true)
    expect(hostIn.success, JSON.stringify(hostIn.handshake_result ?? hostIn)).toBe(true)

    const hostRec = getHandshakeRecord(hostDb, hsId)!
    const sandboxRec = getHandshakeRecord(sandboxDb, hsId)!
    expect(hostRec.state).toBe(HandshakeState.ACTIVE)
    expect(sandboxRec.state).toBe(HandshakeState.ACTIVE)

    // Each row holds exactly the keys the other device published for this handshake.
    const sandboxPublished = publishedKeys(sandboxDb, hsId)
    const hostPublished = publishedKeys(hostDb, hsId)
    expect(hostRec.peer_x25519_public_key_b64).toBe(sandboxPublished.peer_x25519_public_key_b64)
    expect(hostRec.peer_mlkem768_public_key_b64).toBe(sandboxPublished.peer_mlkem768_public_key_b64)
    expect(sandboxRec.peer_x25519_public_key_b64).toBe(hostPublished.peer_x25519_public_key_b64)
    expect(sandboxRec.peer_mlkem768_public_key_b64).toBe(hostPublished.peer_mlkem768_public_key_b64)
    expect(Buffer.from(hostRec.peer_x25519_public_key_b64!, 'base64')).toHaveLength(32)
    expect(Buffer.from(hostRec.peer_mlkem768_public_key_b64!, 'base64')).toHaveLength(1184)
    // Never this side's own keys.
    expect(hostRec.peer_x25519_public_key_b64).not.toBe(hostPublished.peer_x25519_public_key_b64)
    expect(sandboxRec.peer_x25519_public_key_b64).not.toBe(sandboxPublished.peer_x25519_public_key_b64)

    // The columns agree with the v4 pins the send path seals to.
    expect(peerKeyColumnsFromKem(getHandshakePins(hostDb, hsId)!.peer_kem_keys!)).toEqual(sandboxPublished)
    expect(peerKeyColumnsFromKem(getHandshakePins(sandboxDb, hsId)!.peer_kem_keys!)).toEqual(hostPublished)

    // What the composer's recipient list sees: both keys present on both sides.
    on(HOST)
    const hostList = (await handleHandshakeRPC('handshake.list', { filter: { state: 'ACTIVE' } }, hostDb)) as any
    const hostRow = (hostList.records as any[]).find((r) => r.handshake_id === hsId)
    expect(hostRow.peer_x25519_public_key_b64 ?? hostRow.peerX25519PublicKey).toBeTruthy()
    expect(hostRow.peer_mlkem768_public_key_b64 ?? hostRow.peerPQPublicKey).toBeTruthy()
    expect(getHandshakeStepIssue(hsId)).toBeNull()
  })

  it('a row without the peer keys is refused ACTIVE (stays ACCEPTED) and says why', async () => {
    const { hostDb, sandboxDb, hsId } = await pairToAccepted()
    // Simulate the 94c74ebd state on the host: pinned, but the two key columns empty.
    hostDb.prepare('UPDATE handshakes SET peer_x25519_public_key_b64 = NULL, peer_mlkem768_public_key_b64 = NULL WHERE handshake_id = ?').run(hsId)

    const { sandboxIn, hostIn } = await contextSyncRoundtrip(hostDb, sandboxDb, hsId)
    expect(sandboxIn.success).toBe(true)
    expect(getHandshakeRecord(sandboxDb, hsId)!.state).toBe(HandshakeState.ACTIVE)

    expect(hostIn.success).toBe(false)
    expect(hostIn.handshake_result?.failedStep).toBe('peer_keys')
    expect(getHandshakeRecord(hostDb, hsId)!.state).toBe(HandshakeState.ACCEPTED)
    const issue = getHandshakeStepIssue(hsId)
    expect(issue?.step).toBe('peer_keys')
    expect(issue?.message).toMatch(/x25519, mlkem768 missing/)
    expect(issue?.message).toMatch(/Delete it and establish it again/)
  })

  it('rows pinned before the fix get both key columns from their KEM pin on the next open', async () => {
    const { hostDb, sandboxDb, hsId } = await pairToAccepted()
    await contextSyncRoundtrip(hostDb, sandboxDb, hsId)
    expect(getHandshakeRecord(hostDb, hsId)!.state).toBe(HandshakeState.ACTIVE)
    const expected = publishedKeys(sandboxDb, hsId)

    hostDb.prepare('UPDATE handshakes SET peer_x25519_public_key_b64 = NULL, peer_mlkem768_public_key_b64 = NULL WHERE handshake_id = ?').run(hsId)
    migrateHandshakeTables(hostDb) // what every open runs
    const rec = getHandshakeRecord(hostDb, hsId)!
    expect(rec.peer_x25519_public_key_b64).toBe(expected.peer_x25519_public_key_b64)
    expect(rec.peer_mlkem768_public_key_b64).toBe(expected.peer_mlkem768_public_key_b64)
  })
})
