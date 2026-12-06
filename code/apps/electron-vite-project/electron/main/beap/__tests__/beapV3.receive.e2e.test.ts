/**
 * BEAP v3 end to end (steps 9-10, part of the step-17 test): two real instances (separate SQLite
 * databases, identities and handshake key sets) and the REAL coordination relay in process.
 *
 *   Alice  beap.composeAndSend (qBEAP, two attachments, one over 1 MB) → relay POST /beap/capsule
 *   Bob    coordination WS receive path (processIncomingInput → processBeapPackageInline)
 *          → signature against the pinned key, inner envelope enforced, PoAE, attachments stored
 *          → inbox row with signature_verified + signer kid; relay acknowledged after the write
 *
 * Negative cases: tampered package and a missing inner envelope go to quarantine (acknowledged,
 * permanent); a storage failure is not acknowledged and succeeds on redelivery; revoked
 * handshake. pBEAP through beap.importPackage (verified_counterparty); qBEAP by email (.beap
 * attachment over 64 KB).
 *
 * Run under Electron's Node ABI (node scripts/vitest-electron.cjs run <thisFile>).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { createHash, createHmac } from 'crypto'

const sandbox = vi.hoisted(() => ({ on: false }))
vi.mock('../../sandbox/sandboxOutboundPolicy', async (orig) => ({
  ...(await orig<typeof import('../../sandbox/sandboxOutboundPolicy')>()),
  isEffectiveSandboxNode: () => sandbox.on,
}))
// The vault capability gate has its own tests; allow receive and send here.
vi.mock('../../vault/capabilityBroker', async (orig) => ({
  ...(await orig<typeof import('../../vault/capabilityBroker')>()),
  canPerform: () => ({ allowed: true, reasonCode: 'ok', userMessage: '', retryStrategy: 'transient' }),
}))
vi.mock('../../handshake/handshakeConfidentiality', async (io) => ({
  ...(await io<typeof import('../../handshake/handshakeConfidentiality')>()),
  getHandshakeClassification: () => 'non_confidential' as const,
}))
// Attachment files: kept in memory (the real writer needs Electron's userData path).
const files = vi.hoisted(() => ({ store: new Map<string, Buffer>(), failNext: false }))
vi.mock('../../email/attachmentBlobCrypto', async (orig) => ({
  ...(await orig<typeof import('../../email/attachmentBlobCrypto')>()),
  writeEncryptedAttachmentFile: (messageId: string, attId: string, _name: string, content: Buffer) => {
    if (files.failNext) {
      files.failNext = false
      throw new Error('disk full (test)')
    }
    const p = `mem://${messageId}/${attId}`
    files.store.set(p, Buffer.from(content))
    return { storagePath: p, encryptionKeyStored: 'k', ivB64: 'i', tagB64: 't' }
  },
}))
vi.mock('../../email/gateway', () => ({ emailGateway: { getProviderSync: () => 'gmail' } }))
vi.mock('../../email/pdf-extractor', () => ({
  extractPdfText: vi.fn(async () => ({ text: '', status: 'skipped' })),
  isPdfFile: () => false,
  resolveInboxPdfExtractionStatus: () => ({ status: 'skipped', error: null }),
}))

import { startRelayHarness, type RelayHarness } from '../../handshake/__tests__/rig/coordinationRelayHarness'
import { migrateHandshakeTables, getHandshakeRecord } from '../../handshake/db'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { handleIngestionRPC } from '../../ingestion/ipc'
import { installInMemoryConnectOffers, uninstallInMemoryConnectOffers } from '../../handshake/__tests__/connectOfferConsentTestKit'
import { setEmailSendFn, _resetEmailSendFn } from '../../handshake/emailTransport'
import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider } from '../../handshake/ipc'
import { buildContextSyncCapsuleWithContent } from '../../handshake/capsuleBuilder'
import { commitSentV4, emitHandshakeV4 } from '../../handshake/outboundV4'
import { buildTestSession } from '../../handshake/sessionFactory'
import { getHandshakePins } from '../../handshake/peerKeyPins'
import { HandshakeState } from '../../handshake/types'
import type { SSOSession } from '../../handshake/types'
import { bindKeyProvider, unbindKeyProvider } from '../../sealed-storage'
import { processCoordinationInboundCapsuleForTest } from '../../p2p/coordinationWs'
import { detectAndRouteMessageInline } from '../../email/messageRouter'
import { composeAndSend, type ComposeAndSendParams } from '../composeAndSend'
import { importBeapPackage } from '../importPackage'

const ALICE = 'aliceuser'
const BOB = 'bobuser'
const ALICE_TOKEN = `test-${ALICE}-pro`
const TEST_DEK = Buffer.from('11'.repeat(32), 'hex')

const session = (u: string): SSOSession => buildTestSession({ wrdesk_user_id: u, sub: u, email: `${u}@dev.test` })

function makeDb(): any {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrateHandshakeTables(db)
  migrateIngestionTables(db)
  return db
}

function ingest(json: string, db: any, as: SSOSession) {
  return handleIngestionRPC(
    'ingestion.ingest',
    { rawInput: { body: json, mime_type: 'application/vnd.beap+json' }, sourceType: 'email', transportMeta: { channel_id: 'email:test' } },
    db,
    as,
  )
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

/** Validator stand-in for the quarantine rows (the real one is a subprocess). */
async function mockValidator() {
  const orch = await import('../../validator-process/orchestrator')
  return vi.spyOn(orch.validatorOrchestrator, 'validate').mockImplementation(async (args: any) => {
    const rowId = String(args.target_row_id ?? 'row')
    const canonical = args.plaintext_or_encrypted?.content ?? '{}'
    const seal_input_json = JSON.stringify({ content_sha256: createHash('sha256').update(canonical, 'utf8').digest('hex'), row_id: rowId })
    const seal = createHmac('sha256', TEST_DEK).update(seal_input_json, 'utf8').digest('base64')
    return {
      outcome: { ok: true, sealed: { seal, seal_input_json, canonical_json: canonical, validated_at: new Date().toISOString(), validator_version: 'test' } },
    } as any
  })
}

describe('BEAP v3 between two instances over the real relay', () => {
  let relay: RelayHarness
  const mailed: any[] = []
  let validateSpy: Awaited<ReturnType<typeof mockValidator>>

  beforeAll(async () => {
    relay = await startRelayHarness()
  })
  afterAll(async () => {
    if (relay) await relay.dispose()
  })

  beforeEach(async () => {
    relay.resetState()
    installInMemoryConnectOffers()
    files.store.clear()
    files.failNext = false
    mailed.length = 0
    _resetEmailSendFn()
    setEmailSendFn(
      vi.fn().mockImplementation(async (acct: string, payload: any) => {
        mailed.push({ acct, ...payload })
        return { success: true, messageId: `m${mailed.length}` }
      }),
    )
    bindKeyProvider(() => TEST_DEK, 'inner')
    bindKeyProvider(() => TEST_DEK, 'outer')
    validateSpy = await mockValidator()
  })
  afterEach(() => {
    validateSpy.mockRestore()
    unbindKeyProvider('inner')
    unbindKeyProvider('outer')
    uninstallInMemoryConnectOffers()
    _resetSSOSessionProvider()
  })

  async function formActive() {
    const alice = session(ALICE)
    const bob = session(BOB)
    const aliceDb = makeDb()
    const bobDb = makeDb()
    setSSOSessionProvider(() => alice)
    const init = (await handleHandshakeRPC(
      'handshake.initiate',
      { receiverUserId: BOB, receiverEmail: bob.email, fromAccountId: 'acct-a' },
      aliceDb,
    )) as any
    expect(init.success, JSON.stringify(init)).toBe(true)
    const hsId: string = init.handshake_id
    const reg = await relay.request('POST', '/beap/register-handshake', {
      auth: ALICE_TOKEN,
      contentType: 'application/json',
      body: JSON.stringify({ handshake_id: hsId, initiator_user_id: ALICE, acceptor_user_id: BOB, initiator_email: alice.email, acceptor_email: bob.email }),
    })
    expect(reg.status).toBe(200)
    expect((await ingest(mailed[0].bodyText, bobDb, bob))?.handshake_result?.staged).toBe(true)
    setSSOSessionProvider(() => bob)
    const listed = (await handleHandshakeRPC('handshake.list', {}, bobDb)) as any
    const offerRow = (listed.records as any[]).find((r) => r.handshake_id === hsId)
    const acc = (await handleHandshakeRPC(
      'handshake.accept',
      { handshake_id: hsId, sharing_mode: 'reciprocal', fromAccountId: 'acct-b', expected_preview_hash: offerRow.connect_offer_preview.preview_hash },
      bobDb,
    )) as any
    expect(acc.success, JSON.stringify(acc)).toBe(true)
    expect((await ingest(mailed[1].bodyText, aliceDb, alice)).success).toBe(true)
    const cs = (db: any, who: SSOSession, peer: SSOSession) => {
      const rec = getHandshakeRecord(db, hsId)!
      const { capsule, sealBlocks } = buildContextSyncCapsuleWithContent(who, {
        handshake_id: hsId,
        counterpartyUserId: peer.wrdesk_user_id,
        counterpartyEmail: peer.email,
        last_seq_sent: rec.last_seq_sent ?? 0,
        last_seq_received: rec.last_seq_received ?? 0,
        context_blocks: [],
      })
      const e = emitHandshakeV4(db, capsule, { sealBlocks })
      commitSentV4(db, e)
      return e
    }
    const bobCs = cs(bobDb, bob, alice)
    const aliceCs = cs(aliceDb, alice, bob)
    expect((await ingest(JSON.stringify(aliceCs.wire), bobDb, bob)).success).toBe(true)
    expect((await ingest(JSON.stringify(bobCs.wire), aliceDb, alice)).success).toBe(true)
    expect(getHandshakeRecord(aliceDb, hsId)!.state).toBe(HandshakeState.ACTIVE)
    expect(getHandshakeRecord(bobDb, hsId)!.state).toBe(HandshakeState.ACTIVE)
    aliceDb.prepare('UPDATE handshakes SET p2p_endpoint = ? WHERE handshake_id = ?').run(`${relay.baseUrl()}/beap/capsule`, hsId)
    mailed.length = 0
    return { alice, bob, aliceDb, bobDb, hsId }
  }

  const allow = async () => ({ allowed: true })
  const small = new Uint8Array([1, 2, 3, 4, 5])
  const big = new Uint8Array(1_100_000).map((_, i) => (i * 7) % 251)

  const qParams = (hsId: string, extra: Partial<ComposeAndSendParams> = {}): ComposeAndSendParams => ({
    encoding: 'qBEAP',
    handshakeId: hsId,
    content: {
      subject: 'Quarterly',
      body: 'secret body ü',
      transport_plaintext: '',
      // A processing offer in the content is ignored: the sealed inner envelope decides.
      processing_events: { declarations: [{ class: 'semantic', boundary: 'REMOTE' }] },
      artefacts: [
        { index: 0, class: 'original', attachmentId: 'att-a', filename: 'a.pdf', mime: 'application/pdf' },
        { index: 1, class: 'original', attachmentId: 'att-b', filename: 'big.bin', mime: 'application/octet-stream' },
      ],
    },
    attachments: [
      { class: 'original', mime: 'application/pdf', data_b64: b64(small) },
      { class: 'original', mime: 'application/octet-stream', data_b64: b64(big) },
    ],
    inner: {
      schema_version: 1,
      processing_events: { declarations: [{ class: 'semantic', boundary: 'LOCAL', scope: 'MINIMAL' }] },
      retention_declarations: { semantic: 'NONE', actuating: 'NONE' },
    },
    delivery: { method: 'p2p' },
    sendSource: 'user_package_builder',
    ...extra,
  })

  /** Alice sends over the relay (the sender's queue adds the transport handshake_id). */
  async function sendViaRelay(aliceDb: any, params: ComposeAndSendParams) {
    let posted: any = null
    const r = await composeAndSend(aliceDb, params, {
      canSend: allow,
      deliverP2P: async (_db, hsId, _endpoint, pkg) => {
        posted = { ...(pkg as object), handshake_id: hsId }
        const res = await relay.request('POST', '/beap/capsule', { auth: ALICE_TOKEN, contentType: 'application/json', body: JSON.stringify(posted) })
        return { success: res.status === 200 || res.status === 202, status: res.status, body: res.body }
      },
    })
    return { r, posted }
  }

  function stored(hsId: string): string {
    const row = relay
      .db()
      .prepare('SELECT capsule_json FROM coordination_capsules WHERE handshake_id = ? ORDER BY received_at DESC, rowid DESC LIMIT 1')
      .get(hsId) as { capsule_json: string } | undefined
    expect(row, 'relay stored the capsule').toBeTruthy()
    return row!.capsule_json
  }

  async function bobReceives(bobDb: any, bob: SSOSession, relayId: string, capsuleJson: string) {
    const acks: string[] = []
    await processCoordinationInboundCapsuleForTest(relayId, JSON.parse(capsuleJson), bobDb, bob, undefined, undefined, (ids) => acks.push(...ids))
    return acks
  }

  const inboxRows = (db: any) => db.prepare(`SELECT * FROM inbox_messages WHERE pending_reason_code IS NULL`).all() as any[]
  const quarantineRows = (db: any) => db.prepare(`SELECT * FROM quarantine_messages`).all() as any[]

  it('qBEAP: relay → receive → verified, opened, attachments stored, relay acknowledged after the write', async () => {
    const { aliceDb, bobDb, bob, hsId } = await formActive()
    const { r, posted } = await sendViaRelay(aliceDb, qParams(hsId))
    expect(r.success, JSON.stringify(r)).toBe(true)
    const wire = stored(hsId)
    expect(JSON.parse(wire)).toEqual(posted)
    expect(wire).not.toContain('secret body')

    const acks = await bobReceives(bobDb, bob, 'relay-1', wire)
    expect(acks).toEqual(['relay-1'])
    const rows = inboxRows(bobDb)
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row.handshake_id).toBe(hsId)
    expect(row.subject).toBe('Quarterly')
    expect(row.body_text).toBe('secret body ü')
    expect(row.has_attachments).toBe(1)
    expect(row.attachment_count).toBe(2)

    const meta = JSON.parse(row.depackaged_metadata)
    expect(meta.signature_verified).toBe(true)
    expect(meta.signer_kid).toBe(getHandshakePins(aliceDb, hsId)!.local_sig_kid)
    expect(meta.trust).toBe('verified_counterparty')
    expect(meta.poae_verified).toBe(true)
    expect(meta.beap_version).toBe(3)
    expect(meta.package_id).toBe(r.package_id)

    const dep = JSON.parse(row.depackaged_json)
    // The sealed inner envelope is authoritative for processing events.
    expect(dep.processing_events).toEqual({ declarations: [{ class: 'semantic', boundary: 'LOCAL', scope: 'MINIMAL' }] })
    expect(dep.retention_declarations).toEqual({ semantic: 'NONE', actuating: 'NONE' })
    expect(dep.received_artefacts.map((a: any) => a.bytes)).toEqual([5, 1_100_000])

    const atts = bobDb.prepare('SELECT * FROM inbox_attachments WHERE message_id = ? ORDER BY size_bytes').all(row.id) as any[]
    expect(atts.map((a) => a.filename)).toEqual(['a.pdf', 'big.bin'])
    expect(atts.map((a) => a.content_id)).toEqual(['att-a', 'att-b'])
    expect(atts[0].content_sha256).toBe(hex(small))
    expect(atts[1].content_sha256).toBe(hex(big))
    expect(atts.every((a) => a.storage_encrypted === 1)).toBe(true)
    expect(hex(files.store.get(atts[1].storage_path)!)).toBe(hex(big))
  })

  it('tampered package and a missing inner envelope: quarantined, acknowledged, no inbox row', async () => {
    const { aliceDb, bobDb, bob, hsId } = await formActive()
    const { posted } = await sendViaRelay(aliceDb, qParams(hsId))
    const t = JSON.parse(JSON.stringify(posted))
    t.header.created_at += 1
    expect(await bobReceives(bobDb, bob, 'relay-t', JSON.stringify(t))).toEqual(['relay-t'])

    const { posted: noInner } = await sendViaRelay(aliceDb, qParams(hsId, { inner: { processing_events: null } }))
    expect(await bobReceives(bobDb, bob, 'relay-i', JSON.stringify(noInner))).toEqual(['relay-i'])

    expect(inboxRows(bobDb)).toHaveLength(0)
    const q = quarantineRows(bobDb)
    expect(q).toHaveLength(2)
    expect(q.map((x) => x.rejection_reason).join('|')).toMatch(/BEAP_V3_SIGNATURE/)
    expect(q.map((x) => x.rejection_reason).join('|')).toMatch(/BEAP_V3_INNER/)
    expect(files.store.size).toBe(0)
  })

  it('a storage failure is not acknowledged; the redelivery is stored', async () => {
    const { aliceDb, bobDb, bob, hsId } = await formActive()
    const { posted } = await sendViaRelay(aliceDb, qParams(hsId))
    files.failNext = true
    expect(await bobReceives(bobDb, bob, 'relay-s', JSON.stringify(posted))).toEqual([])
    expect(inboxRows(bobDb)).toHaveLength(0)
    expect(quarantineRows(bobDb)).toHaveLength(0)
    expect(await bobReceives(bobDb, bob, 'relay-s', JSON.stringify(posted))).toEqual(['relay-s'])
    expect(inboxRows(bobDb)).toHaveLength(1)
  })

  it('a package on a revoked handshake is refused without an inbox row', async () => {
    const { aliceDb, bobDb, bob, hsId } = await formActive()
    const { posted } = await sendViaRelay(aliceDb, qParams(hsId))
    bobDb.prepare(`UPDATE handshakes SET state = 'REVOKED' WHERE handshake_id = ?`).run(hsId)
    // Refused at admission (permanent): acknowledged, nothing stored.
    expect(await bobReceives(bobDb, bob, 'relay-r', JSON.stringify(posted))).toEqual(['relay-r'])
    expect(inboxRows(bobDb)).toHaveLength(0)
  })

  it('pBEAP through beap.importPackage: verified against the pinned handshake key', async () => {
    const { aliceDb, bobDb, hsId } = await formActive()
    const publicPayload = { subject: 'Notice', body: 'Öffentlicher Text' }
    const r = await composeAndSend(
      aliceDb,
      {
        encoding: 'pBEAP',
        handshakeId: hsId,
        publicText: JSON.stringify(publicPayload),
        attachments: [{ mime: 'text/plain', data_b64: b64(new TextEncoder().encode('att')) }],
        delivery: { method: 'download' },
        sendSource: 'user_package_builder',
      },
      { canSend: allow, deliverP2P: vi.fn() },
    )
    expect(r.success, JSON.stringify(r)).toBe(true)
    const imp = await importBeapPackage(bobDb, r.packageJson)
    expect(imp.success, JSON.stringify(imp)).toBe(true)
    expect(imp.quarantined).toBeFalsy()
    const row = inboxRows(bobDb)[0]
    expect(row.subject).toBe('Notice')
    expect(row.body_text).toBe('Öffentlicher Text')
    expect(JSON.parse(row.depackaged_metadata)).toMatchObject({ encoding: 'pBEAP', trust: 'verified_counterparty', signature_verified: true })
    expect(row.attachment_count).toBe(1)

    // An edited public text is rejected (quarantined), never shown as "unverified".
    const t = JSON.parse(r.packageJson as string)
    t.payload.text = JSON.stringify({ ...publicPayload, body: 'edited' })
    const bad = await importBeapPackage(bobDb, JSON.stringify(t))
    expect(bad.quarantined).toBe(true)
    expect(inboxRows(bobDb)).toHaveLength(1)
  })

  it('qBEAP by email: a .beap attachment over 64 KB is received through the v3 receiver', async () => {
    const { aliceDb, bobDb, hsId } = await formActive()
    const r = await composeAndSend(aliceDb, qParams(hsId, { delivery: { method: 'download' } }), { canSend: allow, deliverP2P: vi.fn() })
    expect(r.success).toBe(true)
    const pkgBytes = Buffer.from(r.packageJson as string, 'utf-8')
    expect(pkgBytes.length).toBeGreaterThan(65536)
    const raw = {
      messageId: `mail-${hsId}`,
      from: { address: 'aliceuser@dev.test' },
      to: [],
      subject: 'BEAP Secure Message',
      text: 'Private BEAP package attached.',
      date: new Date().toISOString(),
      attachments: [{ id: 'x1', filename: r.filename, contentType: 'application/vnd.beap+json', size: pkgBytes.length, content: pkgBytes }],
      headers: { authenticationResults: ['mx.test; dkim=pass header.d=dev.test'] },
    }
    const res = await detectAndRouteMessageInline(bobDb, 'acct-b', raw as any, null, true)
    expect(res.type).toBe('beap')
    const row = bobDb.prepare('SELECT * FROM inbox_messages WHERE id = ?').get(res.inboxMessageId) as any
    expect(row.source_type).toBe('email_beap')
    expect(JSON.parse(row.depackaged_json).body).toBe('secret body ü')
    expect(JSON.parse(row.depackaged_metadata)).toMatchObject({ signature_verified: true, beap_version: 3 })
    // Carrier .beap file plus the two decrypted attachments.
    expect(row.attachment_count).toBe(3)
  })
})
