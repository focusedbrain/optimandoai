/**
 * H1–H4, G2, I (main side): the privacy block by KIND of handshake, never by plan.
 *
 *   public offering   block required (send and receive)
 *   mutual agreement  no block by default; each side may attach its own (switch); never required
 *   internal          never a block
 *
 * Plus the acceptor's block in the accept core (H2: none / initiator-only / acceptor-only / both),
 * the sending guard against draft settings (I), G2's storage basis, and the initiator-side
 * refusal of an invalid acceptor block (shown, never silent).
 */
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { buildTestSession } from '../sessionFactory'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { installInMemoryConnectOffers, uninstallInMemoryConnectOffers } from './connectOfferConsentTestKit'
import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider } from '../ipc'
import { setEmailSendFn, _resetEmailSendFn } from '../emailTransport'
import { handleIngestionRPC } from '../../ingestion/ipc'
import { buildInitiateCapsule, buildAcceptCapsule, PrivacyBlockError } from '../capsuleBuilder'
import { signFirstContactV4 } from './v4TestSigner'
import { getHandshakeRecord, migrateHandshakeTables } from '../db'
import { pendingOfferForHandshake } from '../formationPipeline'
import {
  checkAcceptPrivacy,
  checkOfferingPrivacy,
  sha256HexUtf8,
  storagePeriodBasisOf,
  validatePrivacyBlock,
  type PrivacyBlock,
} from '../privacyBlock'
import { getHandshakePrivacyBlocks } from '../privacyRecord'
import { getHandshakeStepIssue, _resetHandshakeStepIssuesForTests } from '../handshakeStepIssues'
import {
  buildPrivacyBlock,
  loadPrivacyOfferingConfig,
  mergePrivacyOfferingConfig,
  privacyBlockForHandshake,
  privacyOfferingDraftFields,
  PRIVACY_OFFERING_DEFAULTS,
  PRIVACY_OFFERING_FILE_ENV,
  savePrivacyOfferingConfig,
} from '../../config/privacyOffering'
import type { SSOSession } from '../types'

const relay = { use_coordination: false, relay_mode: 'disabled' as const }

function block(overrides: Record<string, unknown> = {}): PrivacyBlock {
  const notice = 'Notice.'
  return {
    controller_name: 'Example Controller Ltd',
    privacy_contact: 'privacy@example.invalid',
    purpose: 'document_exchange',
    legal_basis: 'contract',
    storage_period_basis: 'connection_lifetime',
    storage_place: 'direct',
    objection_contact: 'objection@example.invalid',
    notice_text: notice,
    notice_version: 'n-1',
    notice_hash: sha256HexUtf8(notice),
    terms_version: 't-1',
    terms_hash: sha256HexUtf8('Terms.'),
    ...overrides,
  } as PrivacyBlock
}

const CONFIGURED = {
  controller_name: 'Example Controller Ltd',
  privacy_contact: 'privacy@example.invalid',
  objection_contact: 'objection@example.invalid',
  purpose: 'document_exchange',
  legal_basis: 'contract',
  storage_period_basis: 'connection_lifetime',
  notice_version: 'n-1',
  notice_text: 'Notice.',
  terms_version: 't-1',
  terms_text: 'Terms.',
}

function publisher(): SSOSession {
  return buildTestSession({ wrdesk_user_id: 'pub-001', email: 'pub@publisher.example', sub: 'pub-001', plan: 'publisher' })
}
function receiver(): SSOSession {
  return buildTestSession({ wrdesk_user_id: 'rcv-001', email: 'rcv@receiver.example', sub: 'rcv-001' })
}

function realDb(): any {
  const db = new Database(':memory:')
  migrateHandshakeTables(db)
  migrateIngestionTables(db)
  return db
}

async function ingestAs(db: any, session: SSOSession, json: string) {
  setSSOSessionProvider(() => session)
  return handleIngestionRPC(
    'ingestion.ingest',
    { rawInput: { body: json, mime_type: 'application/vnd.beap+json' }, sourceType: 'internal', transportMeta: { channel_id: 'privacy-by-kind' } },
    db,
    session,
  )
}

// ── G2: storage basis ────────────────────────────────────────────────────────

describe('G2 — storage_period_basis', () => {
  test('connection_lifetime: no days allowed; fixed_days and an absent basis: days 0..36500 required', () => {
    expect(validatePrivacyBlock(block()).ok).toBe(true)
    const withDays = validatePrivacyBlock(block({ storage_period_days: 30 }))
    expect(withDays.ok).toBe(false)
    expect(!withDays.ok && withDays.field).toBe('storage_period_days')

    const { storage_period_basis: _b, ...legacy } = block()
    expect(validatePrivacyBlock({ ...legacy, storage_period_days: 30 }).ok).toBe(true) // pre-G2 block
    expect(validatePrivacyBlock(legacy).ok).toBe(false) // pre-G2 rule: days required
    expect(validatePrivacyBlock(block({ storage_period_basis: 'fixed_days', storage_period_days: 36500 })).ok).toBe(true)
    expect(validatePrivacyBlock(block({ storage_period_basis: 'fixed_days', storage_period_days: 36501 })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ storage_period_basis: 'fixed_days' })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ storage_period_basis: 'forever' })).ok).toBe(false)
  })

  test('the validator injects nothing: a pre-G2 block keeps its bytes (and so its hashes and signatures)', () => {
    const { storage_period_basis: _b, ...legacy } = block()
    const pre = { ...legacy, storage_period_days: 30 }
    const before = JSON.stringify(pre)
    const check = validatePrivacyBlock(pre)
    expect(check.ok && JSON.stringify(check.block)).toBe(before)
    expect(check.ok && storagePeriodBasisOf(check.block!)).toBe('fixed_days')
  })

  test('new offerings default to connection_lifetime and carry no days; a pre-G2 settings file keeps its period', () => {
    expect(PRIVACY_OFFERING_DEFAULTS.storage_period_basis).toBe('connection_lifetime')
    const b = buildPrivacyBlock({ ...PRIVACY_OFFERING_DEFAULTS, ...CONFIGURED } as any, 'direct')
    expect(b.storage_period_basis).toBe('connection_lifetime')
    expect('storage_period_days' in b).toBe(false)
    const old = mergePrivacyOfferingConfig({ storage_period_days: 45 })
    expect(old.storage_period_basis).toBe('fixed_days')
    const fixed = buildPrivacyBlock({ ...old, ...CONFIGURED, storage_period_basis: 'fixed_days' } as any, 'direct')
    expect(fixed.storage_period_days).toBe(45)
  })
})

// ── H1: the rule by kind, on send ────────────────────────────────────────────

describe('H1 on send (privacyBlockForHandshake)', () => {
  const cfg = { ...PRIVACY_OFFERING_DEFAULTS, ...CONFIGURED } as any

  test('internal: never, even with the switch on', () => {
    expect(privacyBlockForHandshake('internal', true, relay, cfg)).toEqual({ ok: true, block: null })
  })

  test('mutual: none unless switched on; then the configured block', () => {
    expect(privacyBlockForHandshake('mutual', false, relay, cfg)).toEqual({ ok: true, block: null })
    const on = privacyBlockForHandshake('mutual', true, relay, cfg)
    expect(on.ok && on.block?.controller_name).toBe('Example Controller Ltd')
  })

  test('public offering: always attached', () => {
    const r = privacyBlockForHandshake('public_offering', false, relay, cfg)
    expect(r.ok && r.block !== null).toBe(true)
  })

  test('I: draft values refuse a block that would be attached, and never a handshake without one', () => {
    const draft = { ...PRIVACY_OFFERING_DEFAULTS }
    expect(privacyOfferingDraftFields(draft).length).toBeGreaterThan(0)
    const refused = privacyBlockForHandshake('mutual', true, relay, draft)
    expect(refused.ok).toBe(false)
    expect(!refused.ok && refused.code).toBe('PRIVACY_SETTINGS_DRAFT')
    expect(privacyBlockForHandshake('public_offering', false, relay, draft).ok).toBe(false)
    // Without a block, draft settings never block.
    expect(privacyBlockForHandshake('mutual', false, relay, draft)).toEqual({ ok: true, block: null })
    expect(privacyBlockForHandshake('internal', true, relay, draft)).toEqual({ ok: true, block: null })
    // "draft-0" versions count as draft even with real texts.
    expect(privacyOfferingDraftFields({ ...cfg, notice_version: 'draft-0' })).toEqual(['notice_version'])
  })
})

// ── H1: the rule by kind, on receive ─────────────────────────────────────────

describe('H1 on receive (checkOfferingPrivacy / checkAcceptPrivacy)', () => {
  test('initiate: public without block refused; mutual with or without accepted; internal with block refused', () => {
    expect(checkOfferingPrivacy({ offering_kind: 'public_offering' }).ok).toBe(false)
    expect(checkOfferingPrivacy({ offering_kind: 'public_offering', privacy: block() }).ok).toBe(true)
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'publisher' } })).toEqual({ ok: true, block: null })
    expect(checkOfferingPrivacy({ privacy: block() }).ok).toBe(true)
    expect(checkOfferingPrivacy({ handshake_type: 'internal' })).toEqual({ ok: true, block: null })
    expect(checkOfferingPrivacy({ handshake_type: 'internal', privacy: block() }).ok).toBe(false)
    expect(checkOfferingPrivacy({ handshake_type: 'internal', offering_kind: 'public_offering', privacy: block() }).ok).toBe(false)
  })

  test('accept: optional for mutual; refused for internal and for the receiver of a public offering', () => {
    expect(checkAcceptPrivacy({}, 'mutual')).toEqual({ ok: true, block: null })
    expect(checkAcceptPrivacy({ privacy: block() }, 'mutual').ok).toBe(true)
    expect(checkAcceptPrivacy({ privacy: block() }, 'internal').ok).toBe(false)
    expect(checkAcceptPrivacy({ privacy: block() }, 'public_offering').ok).toBe(false)
    expect(checkAcceptPrivacy({ privacy: block({ purpose: 'x' }) }, 'mutual').ok).toBe(false)
    expect(checkAcceptPrivacy({ offering_kind: 'public_offering' }, 'mutual').ok).toBe(false)
  })

  test('the acceptor validates its own block before the accept exists', () => {
    const opts = { handshake_id: 'hs-x', initiatorUserId: 'pub-001', initiatorEmail: 'pub@publisher.example', sharing_mode: 'reciprocal' as const }
    expect(() => buildAcceptCapsule(receiver(), { ...opts, privacy: block({ legal_basis: 'other' }) })).toThrow(PrivacyBlockError)
    expect(() => buildAcceptCapsule(receiver(), { ...opts, privacy: block(), initiateKind: 'internal' })).toThrow(PrivacyBlockError)
    expect((buildAcceptCapsule(receiver(), { ...opts, privacy: block() }).capsule as any).privacy).toEqual(block())
    expect((buildAcceptCapsule(receiver(), opts).capsule as any).privacy).toBeUndefined()
  })

  test('signed initiates through the real receive path: public without block refused, publisher-plan mutual staged', async () => {
    installInMemoryConnectOffers()
    try {
      const db = realDb()
      const flat = { ...buildInitiateCapsule(publisher(), { receiverUserId: 'rcv-001', receiverEmail: 'rcv@receiver.example' }) } as Record<string, unknown>
      const mutual = await ingestAs(db, receiver(), signFirstContactV4(flat).json)
      expect(mutual?.handshake_result?.staged).toBe(true)
      const pub = await ingestAs(db, receiver(), signFirstContactV4({ ...flat, offering_kind: 'public_offering' }).json)
      expect(pub?.handshake_result?.staged).not.toBe(true)
      expect(pub?.handshake_result?.reason).toBe('PRIVACY_BLOCK_INVALID')
      const internalWithBlock = await ingestAs(db, receiver(), signFirstContactV4({ ...flat, handshake_type: 'internal', privacy: block() }).json)
      expect(internalWithBlock?.handshake_result?.staged).not.toBe(true)
    } finally {
      uninstallInMemoryConnectOffers()
    }
  })
})

// ── H2 end to end: none / initiator-only / acceptor-only / both ───────────────

describe('H2 — mutual agreement, both sides, end to end', () => {
  let senderDb: any
  let receiverDb: any
  let cfgDir: string
  let sent: string[]

  beforeEach(() => {
    installInMemoryConnectOffers()
    _resetHandshakeStepIssuesForTests()
    senderDb = realDb()
    receiverDb = realDb()
    _resetSSOSessionProvider()
    _resetEmailSendFn()
    sent = []
    setEmailSendFn(vi.fn().mockImplementation(async (_acct: string, payload: { bodyText: string }) => {
      sent.push(payload.bodyText)
      return { success: true, messageId: `m-${sent.length}` }
    }))
    cfgDir = mkdtempSync(join(tmpdir(), 'privacy-by-kind-'))
    writeFileSync(join(cfgDir, 'privacy-offering.json'), JSON.stringify(CONFIGURED))
    process.env[PRIVACY_OFFERING_FILE_ENV] = join(cfgDir, 'privacy-offering.json')
  })

  afterEach(() => {
    uninstallInMemoryConnectOffers()
    delete process.env[PRIVACY_OFFERING_FILE_ENV]
    rmSync(cfgDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  async function run(initiatorAttach: boolean, acceptorAttach: boolean) {
    setSSOSessionProvider(() => publisher())
    const init = await handleHandshakeRPC(
      'handshake.buildForDownload',
      { receiverUserId: 'rcv-001', receiverEmail: 'rcv@receiver.example', attach_privacy: initiatorAttach },
      senderDb,
    )
    expect(init.success).toBe(true)
    const handshakeId = init.handshake_id as string
    expect(JSON.parse(init.capsule_json).core.privacy !== undefined).toBe(initiatorAttach)

    expect((await ingestAs(receiverDb, receiver(), init.capsule_json))?.handshake_result?.staged).toBe(true)
    setSSOSessionProvider(() => receiver())
    const listed = await handleHandshakeRPC('handshake.list', {}, receiverDb)
    const row = (listed.records as any[]).find((r) => r.handshake_id === handshakeId)
    const accepted = await handleHandshakeRPC(
      'handshake.accept',
      {
        handshake_id: handshakeId,
        sharing_mode: 'reciprocal',
        fromAccountId: 'acct-1',
        expected_preview_hash: row.connect_offer_preview.preview_hash,
        attach_privacy: acceptorAttach,
      },
      receiverDb,
    )
    expect(accepted.success).toBe(true)
    const acceptWire = sent.find((b) => b.includes('"capsule_type":"accept"'))
    expect(acceptWire, 'accept capsule was sent').toBeDefined()
    const acceptCore = JSON.parse(acceptWire!).core
    expect(acceptCore.privacy !== undefined).toBe(acceptorAttach)

    const back = await ingestAs(senderDb, publisher(), acceptWire!)
    expect(back?.handshake_result?.success ?? back?.success).not.toBe(false)
    return { handshakeId }
  }

  for (const [initiatorAttach, acceptorAttach, name] of [
    [false, false, 'none'],
    [true, false, 'initiator only'],
    [false, true, 'acceptor only'],
    [true, true, 'both'],
  ] as const) {
    test(`${name}: each side holds exactly the blocks that were attached; the handshake forms either way`, async () => {
      const { handshakeId } = await run(initiatorAttach, acceptorAttach)
      for (const db of [senderDb, receiverDb]) {
        const blocks = getHandshakePrivacyBlocks(db, handshakeId)
        expect(blocks.offering_kind).toBe('mutual')
        expect(blocks.initiator !== null).toBe(initiatorAttach)
        expect(blocks.acceptor !== null).toBe(acceptorAttach)
        if (acceptorAttach) expect(blocks.acceptor?.controller_name).toBe('Example Controller Ltd')
      }
      // Active on accept as before: no confirmation step on the initiator.
      expect(['ACCEPTED', 'ACTIVE']).toContain(getHandshakeRecord(senderDb, handshakeId)?.state)
      // The view carries the blocks (H3 detail).
      setSSOSessionProvider(() => publisher())
      const listed = await handleHandshakeRPC('handshake.list', {}, senderDb)
      const view = (listed.records as any[]).find((r) => r.handshake_id === handshakeId)
      expect(view.privacy_blocks.acceptor !== null).toBe(acceptorAttach)
      expect(getHandshakeStepIssue(handshakeId)).toBeNull()
    })
  }

  test('a publisher-plan account sending a mutual handshake attaches no block unless switched on', async () => {
    setSSOSessionProvider(() => publisher())
    const r = await handleHandshakeRPC('handshake.buildForDownload', { receiverUserId: 'rcv-001', receiverEmail: 'rcv@receiver.example' }, senderDb)
    expect(r.success).toBe(true)
    expect(JSON.parse(r.capsule_json).core.privacy).toBeUndefined()
  })

  test('a publisher-plan account sending an internal handshake attaches no block, even with the switch on', async () => {
    setSSOSessionProvider(() => publisher())
    const r = await handleHandshakeRPC(
      'handshake.buildForDownload',
      {
        receiverUserId: 'pub-001',
        receiverEmail: 'pub@publisher.example',
        profile_id: 'internal_device',
        device_name: 'Host PC',
        device_role: 'host',
        counterparty_device_role: 'sandbox',
        counterparty_pairing_code: '123456',
        attach_privacy: true,
      },
      senderDb,
    )
    expect(r.success, JSON.stringify(r)).toBe(true)
    const core = JSON.parse(r.capsule_json).core
    expect(core.handshake_type).toBe('internal')
    expect(core.privacy).toBeUndefined()
    expect(getHandshakePrivacyBlocks(senderDb, r.handshake_id).offering_kind).toBe('internal')
  })

  test('I: draft settings refuse the switch before anything is built or consented, on both sides', async () => {
    writeFileSync(process.env[PRIVACY_OFFERING_FILE_ENV]!, JSON.stringify({}))
    setSSOSessionProvider(() => publisher())
    const refused = await handleHandshakeRPC(
      'handshake.buildForDownload',
      { receiverUserId: 'rcv-001', receiverEmail: 'rcv@receiver.example', attach_privacy: true },
      senderDb,
    )
    expect(refused.success).toBe(false)
    expect(refused.code).toBe('PRIVACY_SETTINGS_DRAFT')
    expect(refused.open_privacy_editor).toBe(true)
    expect(senderDb.prepare('SELECT COUNT(*) AS n FROM handshakes').get().n).toBe(0)

    // Without the switch the same draft settings never block.
    const ok = await handleHandshakeRPC('handshake.buildForDownload', { receiverUserId: 'rcv-001', receiverEmail: 'rcv@receiver.example' }, senderDb)
    expect(ok.success).toBe(true)

    // Acceptor side: refused before consent; the offer stays pending, no record is formed.
    expect((await ingestAs(receiverDb, receiver(), ok.capsule_json))?.handshake_result?.staged).toBe(true)
    setSSOSessionProvider(() => receiver())
    const listed = await handleHandshakeRPC('handshake.list', {}, receiverDb)
    const row = (listed.records as any[]).find((r) => r.handshake_id === ok.handshake_id)
    const acc = await handleHandshakeRPC(
      'handshake.accept',
      { handshake_id: ok.handshake_id, sharing_mode: 'reciprocal', fromAccountId: '', expected_preview_hash: row.connect_offer_preview.preview_hash, attach_privacy: true },
      receiverDb,
    )
    expect(acc.success).toBe(false)
    expect(acc.code).toBe('PRIVACY_SETTINGS_DRAFT')
    expect(getHandshakeRecord(receiverDb, ok.handshake_id)).toBeNull()
    expect(pendingOfferForHandshake(ok.handshake_id)).not.toBeNull()
  })

  test('an acceptor block the initiator must refuse is refused visibly, with the reason', async () => {
    setSSOSessionProvider(() => publisher())
    const init = await handleHandshakeRPC('handshake.buildForDownload', { receiverUserId: 'rcv-001', receiverEmail: 'rcv@receiver.example' }, senderDb)
    const handshakeId = init.handshake_id as string
    // The initiator's row says "public offering" (its receiver must not attach a block), while
    // the acceptor, as an older or modified build would, attaches one anyway.
    senderDb.prepare('DROP TRIGGER IF EXISTS trg_handshakes_privacy_offering_kind_readonly').run()
    senderDb.prepare(`UPDATE handshakes SET privacy_offering_kind = 'public_offering' WHERE handshake_id = ?`).run(handshakeId)

    await ingestAs(receiverDb, receiver(), init.capsule_json)
    setSSOSessionProvider(() => receiver())
    const listed = await handleHandshakeRPC('handshake.list', {}, receiverDb)
    const row = (listed.records as any[]).find((r) => r.handshake_id === handshakeId)
    const acc = await handleHandshakeRPC(
      'handshake.accept',
      { handshake_id: handshakeId, sharing_mode: 'reciprocal', fromAccountId: 'acct-1', expected_preview_hash: row.connect_offer_preview.preview_hash, attach_privacy: true },
      receiverDb,
    )
    expect(acc.success).toBe(true)
    const acceptWire = sent.find((b) => b.includes('"capsule_type":"accept"'))!

    const back = await ingestAs(senderDb, publisher(), acceptWire)
    expect(JSON.stringify(back)).toContain('PRIVACY_BLOCK_INVALID')
    expect(getHandshakeRecord(senderDb, handshakeId)?.state).toBe('PENDING_ACCEPT')
    const issue = getHandshakeStepIssue(handshakeId)
    expect(issue?.step).toBe('accept_privacy')
    expect(issue?.message).toMatch(/acceptance was refused: its privacy information is not valid/)
    expect(issue?.message).toMatch(/receiver of a public offering supplies no privacy block/)
  })
})

// ── I: the editor's save ────────────────────────────────────────────────────

describe('I — saving the privacy settings', () => {
  let cfgDir: string
  beforeEach(() => {
    cfgDir = mkdtempSync(join(tmpdir(), 'privacy-editor-'))
    process.env[PRIVACY_OFFERING_FILE_ENV] = join(cfgDir, 'privacy-offering.json')
  })
  afterEach(() => {
    delete process.env[PRIVACY_OFFERING_FILE_ENV]
    rmSync(cfgDir, { recursive: true, force: true })
  })

  test('valid values persist to the same file; hashes are never stored; days dropped for connection_lifetime', () => {
    const r = savePrivacyOfferingConfig({ ...CONFIGURED, storage_period_days: 12, notice_hash: 'f'.repeat(64) })
    expect(r.ok).toBe(true)
    expect(r.ok && r.draft_fields).toEqual([])
    const onDisk = JSON.parse(require('node:fs').readFileSync(process.env[PRIVACY_OFFERING_FILE_ENV]!, 'utf8'))
    expect(onDisk.controller_name).toBe('Example Controller Ltd')
    expect('notice_hash' in onDisk).toBe(false)
    expect('storage_period_days' in onDisk).toBe(false)
    expect(loadPrivacyOfferingConfig().storage_period_basis).toBe('connection_lifetime')
  })

  test('invalid values are refused with the field, and the file is unchanged', () => {
    savePrivacyOfferingConfig(CONFIGURED)
    const before = require('node:fs').readFileSync(process.env[PRIVACY_OFFERING_FILE_ENV]!, 'utf8')
    for (const bad of [
      { purpose: 'marketing' },
      { controller_name: '<b>x</b>' },
      { storage_period_basis: 'fixed_days', storage_period_days: -1 },
      { storage_period_basis: 'forever' },
      { notice_version: 'has space' },
    ]) {
      const r = savePrivacyOfferingConfig({ ...CONFIGURED, ...bad })
      expect(r.ok, JSON.stringify(bad)).toBe(false)
      expect(!r.ok && r.field).toBeTruthy()
    }
    expect(require('node:fs').readFileSync(process.env[PRIVACY_OFFERING_FILE_ENV]!, 'utf8')).toBe(before)
  })

  test('RPC get: shipped defaults are drafts; hashes are computed, not stored', async () => {
    const r = (await handleHandshakeRPC('handshake.privacySettings.get', {}, null as any)) as any
    expect(r.success).toBe(true)
    expect(r.valid).toBe(true)
    expect(r.draft_fields).toEqual(expect.arrayContaining(['controller_name', 'notice_version', 'terms_version']))
    expect(r.config.storage_period_basis).toBe('connection_lifetime')
    expect(r.computed.notice_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(r.computed.terms_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(r.lists.storage_period_basis).toEqual(['connection_lifetime', 'fixed_days'])
  })

  test('RPC save: a valid save returns the new payload; a refusal names the field and writes nothing', async () => {
    const ok = (await handleHandshakeRPC('handshake.privacySettings.save', { config: CONFIGURED }, null as any)) as any
    expect(ok.success).toBe(true)
    expect(ok.draft_fields).toEqual([])
    expect(ok.config.controller_name).toBe('Example Controller Ltd')
    const before = require('node:fs').readFileSync(process.env[PRIVACY_OFFERING_FILE_ENV]!, 'utf8')
    const bad = (await handleHandshakeRPC('handshake.privacySettings.save', { config: { ...CONFIGURED, purpose: 'marketing' } }, null as any)) as any
    expect(bad.success).toBe(false)
    expect(bad.field).toBe('purpose')
    expect(typeof bad.error).toBe('string')
    expect(require('node:fs').readFileSync(process.env[PRIVACY_OFFERING_FILE_ENV]!, 'utf8')).toBe(before)
  })

  test('fixed_days persists the period', () => {
    const r = savePrivacyOfferingConfig({ ...CONFIGURED, storage_period_basis: 'fixed_days', storage_period_days: 30 })
    expect(r.ok && r.config.storage_period_days).toBe(30)
    expect(r.ok && r.config.storage_period_basis).toBe('fixed_days')
  })
})
