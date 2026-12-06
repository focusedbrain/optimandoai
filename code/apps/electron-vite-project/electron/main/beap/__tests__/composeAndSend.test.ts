/**
 * beap.composeAndSend (step 9): main builds, seals, signs and delivers BEAP v3 between two real
 * instances (separate SQLite databases and handshake key sets), and fails closed.
 *
 * Run under Electron's Node ABI (node scripts/vitest-electron.cjs run <thisFile>).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { decodeSignerPublicKeys } from '@repo/wr-crypto'

import { migrateHandshakeTables, getHandshakeRecord } from '../../handshake/db'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { handleIngestionRPC } from '../../ingestion/ipc'
import { installInMemoryConnectOffers, uninstallInMemoryConnectOffers } from '../../handshake/__tests__/connectOfferConsentTestKit'
import { setEmailSendFn, _resetEmailSendFn, setDefaultEmailAccountResolver } from '../../handshake/emailTransport'
import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider } from '../../handshake/ipc'
import { buildContextSyncCapsuleWithContent } from '../../handshake/capsuleBuilder'
import { commitSentV4, emitHandshakeV4 } from '../../handshake/outboundV4'
import { buildTestSession } from '../../handshake/sessionFactory'
import { getHandshakePins } from '../../handshake/peerKeyPins'
import { kemDecapsulateForHandshake, deleteHandshakeKeys } from '../../handshake/hybridKeyStore'
import { HandshakeState } from '../../handshake/types'
import type { SSOSession } from '../../handshake/types'
import { composeAndSend, type ComposeAndSendParams } from '../composeAndSend'
import { openQBeapV3, verifyPBeapV3 } from '../beapV3'

const sandbox = vi.hoisted(() => ({ on: false }))
vi.mock('../../sandbox/sandboxOutboundPolicy', async (orig) => ({
  ...(await orig<typeof import('../../sandbox/sandboxOutboundPolicy')>()),
  isEffectiveSandboxNode: () => sandbox.on,
}))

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

describe('beap.composeAndSend (two instances)', () => {
  const mailed: any[] = []

  beforeEach(() => {
    installInMemoryConnectOffers()
    mailed.length = 0
    _resetEmailSendFn()
    setEmailSendFn(
      vi.fn().mockImplementation(async (acct: string, payload: any) => {
        mailed.push({ acct, ...payload })
        return { success: true, messageId: `m${mailed.length}` }
      }),
    )
  })
  afterEach(() => {
    sandbox.on = false
    uninstallInMemoryConnectOffers()
    _resetSSOSessionProvider()
    setDefaultEmailAccountResolver(null)
  })

  async function formActive() {
    const alice = session('aliceuser')
    const bob = session('bobuser')
    const aliceDb = makeDb()
    const bobDb = makeDb()
    setSSOSessionProvider(() => alice)
    const init = (await handleHandshakeRPC(
      'handshake.initiate',
      { receiverUserId: bob.wrdesk_user_id, receiverEmail: bob.email, fromAccountId: 'acct-a' },
      aliceDb,
    )) as any
    expect(init.success, JSON.stringify(init)).toBe(true)
    const hsId: string = init.handshake_id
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
    mailed.length = 0
    return { alice, bob, aliceDb, bobDb, hsId }
  }

  const allow = async () => ({ allowed: true })

  function bobBinding(bobDb: any, hsId: string) {
    const pins = getHandshakePins(bobDb, hsId)!
    return {
      handshakeId: hsId,
      peerSigKid: pins.peer_sig_kid!,
      peerSigKeys: decodeSignerPublicKeys(pins.peer_sig_keys),
      decapsulate: (block: unknown, context: string) => kemDecapsulateForHandshake(bobDb, hsId, block, context),
    }
  }

  const qParams = (hsId: string, extra: Partial<ComposeAndSendParams> = {}): ComposeAndSendParams => ({
    encoding: 'qBEAP',
    handshakeId: hsId,
    content: { subject: 'Quarterly', body: 'secret body ü', attachments: [{ name: 'a.pdf' }, { name: 'big.bin' }] },
    attachments: [
      { class: 'original', mime: 'application/pdf', data_b64: b64(new Uint8Array([1, 2, 3])) },
      { class: 'original', mime: 'application/octet-stream', data_b64: b64(new Uint8Array(1_100_000).map((_, i) => i % 253)) },
    ],
    inner: { processing_events: null, retention: 'default' },
    delivery: { method: 'p2p' },
    sendSource: 'user_package_builder',
    ...extra,
  })

  it('qBEAP over p2p: the queued package opens on the peer with its pins and own KEM key', async () => {
    const { aliceDb, bobDb, hsId } = await formActive()
    // The harness has no relay endpoint; give the handshake one.
    aliceDb.prepare('UPDATE handshakes SET p2p_endpoint = ? WHERE handshake_id = ?').run('https://relay.test/beap/ingest', hsId)
    const sent: any[] = []
    const r = await composeAndSend(aliceDb, qParams(hsId), {
      canSend: allow,
      deliverP2P: async (_db, id, endpoint, pkg) => {
        sent.push({ id, endpoint, pkg })
        return { success: true, delivered: true }
      },
    })
    expect(r.success, JSON.stringify(r)).toBe(true)
    expect(r.encoding).toBe('qBEAP')
    expect(sent).toHaveLength(1)
    expect(sent[0].endpoint).toBe('https://relay.test/beap/ingest')
    const wire = JSON.stringify(sent[0].pkg)
    expect(wire).not.toContain('secret body')
    expect(wire).not.toContain('Quarterly')
    const opened = await openQBeapV3(wire, bobBinding(bobDb, hsId))
    expect(opened.content).toEqual({ subject: 'Quarterly', body: 'secret body ü', attachments: [{ name: 'a.pdf' }, { name: 'big.bin' }] })
    expect(opened.inner).toEqual({ processing_events: null, retention: 'default' })
    expect(opened.attachments).toHaveLength(2)
    expect(opened.attachments[1].bytes.length).toBe(1_100_000)
    expect(opened.poae?.package_id).toBe(r.package_id)
  })

  it('qBEAP download returns the package; email sends it as a .beap attachment to the counterparty', async () => {
    const { aliceDb, bobDb, hsId } = await formActive()
    const deliverP2P = vi.fn()
    const dl = await composeAndSend(aliceDb, qParams(hsId, { delivery: { method: 'download' } }), { canSend: allow, deliverP2P })
    expect(dl.success).toBe(true)
    expect(String(dl.filename)).toMatch(/^beap_[A-Za-z0-9_-]+\.beap$/)
    await expect(openQBeapV3(dl.packageJson as string, bobBinding(bobDb, hsId))).resolves.toBeTruthy()

    setDefaultEmailAccountResolver(async () => 'acct-default')
    const em = await composeAndSend(aliceDb, qParams(hsId, { delivery: { method: 'email' } }), { canSend: allow, deliverP2P })
    expect(em.success, JSON.stringify(em)).toBe(true)
    expect(mailed).toHaveLength(1)
    expect(mailed[0].acct).toBe('acct-default')
    expect(mailed[0].to).toEqual(['bobuser@dev.test'])
    expect(mailed[0].bodyText).not.toContain('secret body')
    const att = mailed[0].attachments[0]
    expect(att.filename).toBe(em.filename)
    await expect(openQBeapV3(Buffer.from(att.contentBase64, 'base64').toString('utf-8'), bobBinding(bobDb, hsId))).resolves.toBeTruthy()
    expect(deliverP2P).not.toHaveBeenCalled()
  })

  it('pBEAP is signed with the handshake key and verifies against the peer pin', async () => {
    const { aliceDb, bobDb, hsId } = await formActive()
    const r = await composeAndSend(
      aliceDb,
      { encoding: 'pBEAP', handshakeId: hsId, publicText: 'Öffentlich', delivery: { method: 'download' }, sendSource: 'user_package_builder' },
      { canSend: allow, deliverP2P: vi.fn() },
    )
    expect(r.success, JSON.stringify(r)).toBe(true)
    const pins = getHandshakePins(bobDb, hsId)!
    const v = verifyPBeapV3(r.packageJson as string, () => ({ kid: pins.peer_sig_kid!, keys: decodeSignerPublicKeys(pins.peer_sig_keys) }))
    expect(v.text).toBe('Öffentlich')
  })

  it('fails closed and sends nothing: wrong send source, inactive handshake, pBEAP over p2p, missing keys', async () => {
    const { aliceDb, hsId } = await formActive()
    const deliverP2P = vi.fn()
    const deps = { canSend: allow, deliverP2P }
    expect((await composeAndSend(aliceDb, qParams(hsId, { sendSource: 'background' }), deps)).code).toBe('INVALID_SEND_SOURCE')
    sandbox.on = true
    expect((await composeAndSend(aliceDb, qParams(hsId), deps)).code).toBe('SANDBOX_DATA_EGRESS_FORBIDDEN')
    sandbox.on = false
    expect(
      (await composeAndSend(aliceDb, { encoding: 'pBEAP', handshakeId: hsId, publicText: 'x', delivery: { method: 'p2p' }, sendSource: 'user_package_builder' }, deps)).code,
    ).toBe('INVALID_PARAMS')
    expect((await composeAndSend(aliceDb, qParams('hs-unknown'), deps)).code).toBe('HANDSHAKE_INACTIVE')
    expect((await composeAndSend(aliceDb, qParams(hsId), { canSend: async () => ({ allowed: false, reasonCode: 'VAULT_LOCKED', userMessage: 'locked' }), deliverP2P })).code).toBe('VAULT_LOCKED')

    aliceDb.prepare('UPDATE handshakes SET peer_kem_keys = NULL, peer_kem_kid = NULL WHERE handshake_id = ?').run(hsId)
    expect((await composeAndSend(aliceDb, qParams(hsId, { delivery: { method: 'download' } }), deps)).code).toBe('PEER_KEYS_NOT_PINNED')

    deleteHandshakeKeys(aliceDb, hsId)
    const r = await composeAndSend(aliceDb, qParams(hsId, { delivery: { method: 'email' } }), deps)
    expect(r.success).toBe(false)
    expect(r.code).toBe('HANDSHAKE_KEYS_MISSING')
    expect(deliverP2P).not.toHaveBeenCalled()
    expect(mailed).toHaveLength(0)
  })

  it('refuses content that is not canonical JSON (floats) without sending', async () => {
    const { aliceDb, hsId } = await formActive()
    const deliverP2P = vi.fn()
    const r = await composeAndSend(aliceDb, qParams(hsId, { content: { body: 'x', score: 0.5 }, delivery: { method: 'download' } }), { canSend: allow, deliverP2P })
    expect(r.success).toBe(false)
    expect(deliverP2P).not.toHaveBeenCalled()
  })
})
