/**
 * privacy-fields: the privacy block of a handshake offering (v4 initiate core).
 *
 *   - offering with complete block: creates, signs, verifies, displays
 *   - required field missing: refused at creation and at verification
 *   - notice_text changed after signing: verification fails
 *   - unknown list value: refused
 *   - formed handshake holds the four version/hash values (both sides, read-only)
 *   - no field of the block is ever used to open a network connection
 */
import { createRequire } from 'node:module'
import Database from 'better-sqlite3'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { buildTestSession } from '../sessionFactory'
import { createHandshakeTestDb } from './handshakeTestDb'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { installInMemoryConnectOffers, uninstallInMemoryConnectOffers } from './connectOfferConsentTestKit'
import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider } from '../ipc'
import { setEmailSendFn, _resetEmailSendFn } from '../emailTransport'
import { handleIngestionRPC } from '../../ingestion/ipc'
import { buildInitiateCapsule, PrivacyBlockError } from '../capsuleBuilder'
import { signFirstContactV4 } from './v4TestSigner'
import { getHandshakeRecord, migrateHandshakeTables } from '../db'
import { buildConnectOfferPreview } from '../connectOfferStaging'
import { pendingOfferForHandshake, stageInboundInitiate } from '../formationPipeline'
import { canonicalRebuild } from '../canonicalRebuild'
import {
  checkOfferingPrivacy,
  PRIVACY_BLOCK_FIELDS,
  sha256HexUtf8,
  validatePrivacyBlock,
  type PrivacyBlock,
} from '../privacyBlock'
import { getHandshakePrivacyRecord } from '../privacyRecord'
import {
  buildPrivacyBlock,
  PRIVACY_OFFERING_DEFAULTS,
  PRIVACY_OFFERING_FILE_ENV,
  storagePlaceFromP2PConfig,
} from '../../config/privacyOffering'
import { connectOfferPrivacyInfo, readConnectOfferPreview } from '../../../../../../packages/shared/src/handshake/connectOfferPreview'
import type { SSOSession } from '../types'

const here = dirname(fileURLToPath(import.meta.url))

/** Display text that looks like an address. It must never be fetched, resolved or opened. */
const ADDRESS_TEXT = 'privacy.example.invalid/contact'

function block(overrides: Partial<Record<keyof PrivacyBlock, unknown>> = {}): PrivacyBlock {
  const notice = 'Notice for review. Line one.\nLine two.'
  return {
    controller_name: 'Example Controller Ltd',
    privacy_contact: `https://${ADDRESS_TEXT}`,
    purpose: 'document_exchange',
    legal_basis: 'contract',
    storage_period_days: 30,
    storage_place: 'provider_relay',
    objection_contact: 'objection@example.invalid',
    notice_text: notice,
    notice_version: 'n-1.0',
    notice_hash: sha256HexUtf8(notice),
    terms_version: 't-2.1',
    terms_hash: sha256HexUtf8('terms document'),
    ...overrides,
  } as PrivacyBlock
}

function publisher(): SSOSession {
  return buildTestSession({ wrdesk_user_id: 'pub-001', email: 'pub@publisher.example', sub: 'pub-001', plan: 'publisher' })
}
function freeSender(): SSOSession {
  return buildTestSession({ wrdesk_user_id: 'free-001', email: 'free@sender.example', sub: 'free-001', plan: 'free' })
}
function receiver(): SSOSession {
  return buildTestSession({ wrdesk_user_id: 'rcv-001', email: 'rcv@receiver.example', sub: 'rcv-001' })
}

/** Sign a flat initiate as given (bypassing the builder's creation check) as a sender would. */
function signedFlat(flat: Record<string, unknown>) {
  return signFirstContactV4(flat)
}

/** Real SQLite handshake DB (the shared createHandshakeTestDb is a SQL mock without columns). */
function realDb(): any {
  const db = new Database(':memory:')
  migrateHandshakeTables(db)
  migrateIngestionTables(db)
  return db
}

async function ingest(db: any, json: string) {
  return handleIngestionRPC(
    'ingestion.ingest',
    {
      rawInput: { body: json, mime_type: 'application/vnd.beap+json' },
      sourceType: 'internal',
      transportMeta: { channel_id: 'privacy-fields' },
    },
    db,
    receiver(),
  )
}

/** The staging verification as the .beap import reaches it (rebuild, then stage). */
function stageDirect(json: string) {
  const rebuilt = canonicalRebuild({ wire_v4: JSON.parse(json) })
  expect(rebuilt.ok).toBe(true)
  const cap = (rebuilt as any).capsule as Record<string, any>
  stageInboundInitiate({
    handshake_id: cap.handshake_id,
    capsule: cap,
    capsule_hash: cap.capsule_hash,
    sender_email: cap.sender_email ?? null,
    sender_iss: cap.senderIdentity?.iss ?? null,
    sender_sub: cap.senderIdentity?.sub ?? null,
    sender_wrdesk_user_id: cap.sender_wrdesk_user_id ?? null,
    receiver_email: cap.receiver_email ?? null,
    source_type: 'file_upload',
  } as any)
  // A failed verification stores the offer suppressed: never listed, never consentable.
  return { listable: pendingOfferForHandshake(cap.handshake_id) !== null }
}

// ── Block validation (one place) ─────────────────────────────────────────────

describe('privacy block validation', () => {
  test('a complete block is valid', () => {
    expect(validatePrivacyBlock(block())).toEqual({ ok: true, block: block() })
  })

  test('every field is required', () => {
    for (const f of PRIVACY_BLOCK_FIELDS) {
      const b = block() as unknown as Record<string, unknown>
      delete b[f]
      const r = validatePrivacyBlock(b)
      expect(r.ok, f).toBe(false)
      expect((r as any).field).toBe(f)
    }
  })

  test('unknown list values are refused', () => {
    expect(validatePrivacyBlock(block({ purpose: 'marketing' })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ legal_basis: 'vital_interest' })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ storage_place: 'cloud' })).ok).toBe(false)
  })

  test('unknown fields are refused, including any link field', () => {
    const r = validatePrivacyBlock({ ...block(), notice_url: `https://${ADDRESS_TEXT}` })
    expect(r).toMatchObject({ ok: false, field: 'notice_url' })
  })

  test('plain text only, length limits, integer period, hashes', () => {
    expect(validatePrivacyBlock(block({ controller_name: '<b>X</b>' })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ controller_name: 'A\nB' })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ controller_name: 'A‮B' })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ controller_name: '   ' })).ok).toBe(false)
    const long = 'x'.repeat(2001)
    expect(validatePrivacyBlock(block({ notice_text: long, notice_hash: sha256HexUtf8(long) })).ok).toBe(false)
    const max = 'x'.repeat(2000)
    expect(validatePrivacyBlock(block({ notice_text: max, notice_hash: sha256HexUtf8(max) })).ok).toBe(true)
    expect(validatePrivacyBlock(block({ storage_period_days: 1.5 })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ storage_period_days: -1 })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ storage_period_days: '30' })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ terms_hash: 'AB'.repeat(32) })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ notice_hash: sha256HexUtf8('other') })).ok).toBe(false)
    expect(validatePrivacyBlock(block({ notice_version: 'v 1' })).ok).toBe(false)
  })

  test('H1 kind rule: a public offering requires the block; a mutual agreement does not, whatever the plan', () => {
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'publisher' }, offering_kind: 'public_offering' }).ok).toBe(false)
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'free' }, offering_kind: 'public_offering' }).ok).toBe(false)
    expect(checkOfferingPrivacy({ offering_kind: 'public_offering', privacy: block() }).ok).toBe(true)
    // The plan no longer decides: a publisher-plan mutual agreement needs no block.
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'publisher' } })).toEqual({ ok: true, block: null })
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'publisher' }, privacy: block() }).ok).toBe(true)
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'free' } })).toEqual({ ok: true, block: null })
    // Unknown offering_kind values are refused (fail closed).
    expect(checkOfferingPrivacy({ offering_kind: 'public', privacy: block() }).ok).toBe(false)
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'pro' }, privacy: block({ purpose: 'x' }) }).ok).toBe(false)
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'free' }, privacy: 'text' }).ok).toBe(false)
  })
})

// ── Configuration ───────────────────────────────────────────────────────────

describe('privacy offering configuration', () => {
  test('every default text is marked [DRAFT] and the default block is valid', () => {
    for (const k of ['controller_name', 'privacy_contact', 'objection_contact', 'notice_text', 'terms_text'] as const) {
      expect(PRIVACY_OFFERING_DEFAULTS[k].startsWith('[DRAFT]'), k).toBe(true)
    }
    const raw = JSON.parse(readFileSync(join(here, '..', '..', 'config', 'privacyOfferingDefaults.json'), 'utf8'))
    expect(String(raw._status)).toMatch(/^\[DRAFT\]/)
    expect(validatePrivacyBlock(buildPrivacyBlock(PRIVACY_OFFERING_DEFAULTS, 'direct')).ok).toBe(true)
  })

  test('storage_place comes from the relay settings', () => {
    expect(storagePlaceFromP2PConfig({ use_coordination: true, coordination_url: 'https://relay', relay_mode: 'local' })).toBe('provider_relay')
    expect(storagePlaceFromP2PConfig({ use_coordination: false, relay_mode: 'remote', relay_url: 'https://own' })).toBe('own_relay')
    expect(storagePlaceFromP2PConfig({ use_coordination: false, relay_mode: 'disabled' })).toBe('direct')
    expect(storagePlaceFromP2PConfig({ use_coordination: false, relay_mode: 'local' })).toBe('direct')
  })
})

// ── Creation ────────────────────────────────────────────────────────────────

describe('creation', () => {
  const opts = { receiverUserId: 'rcv-001', receiverEmail: 'rcv@receiver.example' }

  test('a public offering without the block, or with an incomplete block, is refused; a publisher-plan mutual one is not', () => {
    const pub = { ...opts, offering_kind: 'public_offering' as const }
    expect(() => buildInitiateCapsule(publisher(), pub)).toThrow(PrivacyBlockError)
    const partial = block() as unknown as Record<string, unknown>
    delete partial.terms_hash
    expect(() => buildInitiateCapsule(publisher(), { ...pub, privacy: partial as any })).toThrow(/terms_hash/)
    expect(() => buildInitiateCapsule(publisher(), { ...pub, privacy: block({ legal_basis: 'other' }) })).toThrow(PrivacyBlockError)
    expect((buildInitiateCapsule(publisher(), { ...pub, privacy: block() }) as any).offering_kind).toBe('public_offering')
    // Mutual (no offering_kind): no block needed, even on the publisher plan.
    expect((buildInitiateCapsule(publisher(), opts) as any).privacy).toBeUndefined()
  })

  test('other plans: optional, but validated when present', () => {
    expect((buildInitiateCapsule(freeSender(), opts) as any).privacy).toBeUndefined()
    expect(() => buildInitiateCapsule(freeSender(), { ...opts, privacy: block({ storage_place: 'x' }) })).toThrow(PrivacyBlockError)
    expect((buildInitiateCapsule(freeSender(), { ...opts, privacy: block() }) as any).privacy).toEqual(block())
  })
})

// ── Through the product paths ──────────────────────────────────────────────

describe('offering with the privacy block, end to end', () => {
  let senderDb: any
  let receiverDb: any
  let cfgDir: string

  beforeEach(() => {
    installInMemoryConnectOffers()
    senderDb = realDb()
    receiverDb = realDb()
    _resetSSOSessionProvider()
    _resetEmailSendFn()
    setEmailSendFn(vi.fn().mockResolvedValue({ success: true, messageId: 'm-1' }))
    cfgDir = mkdtempSync(join(tmpdir(), 'privacy-offering-'))
    const cfg = join(cfgDir, 'privacy-offering.json')
    writeFileSync(
      cfg,
      JSON.stringify({
        controller_name: 'Example Controller Ltd',
        privacy_contact: `https://${ADDRESS_TEXT}`,
        objection_contact: 'objection@example.invalid',
        purpose: 'document_exchange',
        legal_basis: 'contract',
        storage_period_days: 30,
        notice_version: 'n-1.0',
        notice_text: 'Notice for review.\nSecond line.',
        terms_version: 't-2.1',
        terms_text: 'terms document',
      }),
    )
    process.env[PRIVACY_OFFERING_FILE_ENV] = cfg
  })

  afterEach(() => {
    uninstallInMemoryConnectOffers()
    delete process.env[PRIVACY_OFFERING_FILE_ENV]
    rmSync(cfgDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  /** A mutual agreement whose initiator turned on "Attach privacy information". */
  async function createAsPublisher(): Promise<{ handshakeId: string; json: string }> {
    setSSOSessionProvider(() => publisher())
    const r = await handleHandshakeRPC('handshake.buildForDownload', { receiverUserId: 'rcv-001', receiverEmail: 'rcv@receiver.example', attach_privacy: true }, senderDb)
    expect(r.success).toBe(true)
    return { handshakeId: r.handshake_id, json: r.capsule_json }
  }

  test('creates, signs, verifies, displays; the preview hash covers the block', async () => {
    const { handshakeId, json } = await createAsPublisher()
    const core = JSON.parse(json).core
    expect(core.privacy).toMatchObject({
      controller_name: 'Example Controller Ltd',
      purpose: 'document_exchange',
      storage_period_days: 30,
      notice_hash: sha256HexUtf8('Notice for review.\nSecond line.'),
      terms_hash: sha256HexUtf8('terms document'),
    })
    expect(['provider_relay', 'own_relay', 'direct']).toContain(core.privacy.storage_place)

    const staged = await ingest(receiverDb, json)
    expect(staged?.handshake_result?.staged).toBe(true)

    setSSOSessionProvider(() => receiver())
    const listed = await handleHandshakeRPC('handshake.list', {}, receiverDb)
    const row = (listed.records as any[]).find((r) => r.handshake_id === handshakeId)
    expect(row.connect_offer_preview.preview.privacy).toEqual(core.privacy)

    // The hash binds what is shown: another block gives another preview hash.
    const offer = pendingOfferForHandshake(handshakeId)!
    const cap = JSON.parse(offer.capsule_json)
    cap.wire_v4.core.privacy = { ...cap.wire_v4.core.privacy, storage_period_days: 31 }
    const altered = buildConnectOfferPreview({ ...offer, capsule_json: JSON.stringify(cap) } as any)
    expect(altered.preview_hash).not.toBe(row.connect_offer_preview.preview_hash)

    // Display: both dialogs format the same preview data with the shared helper.
    const info = connectOfferPrivacyInfo(readConnectOfferPreview(row.connect_offer_preview)!)!
    expect(info.notice_text).toBe('Notice for review.\nSecond line.')
    expect(info.rows).toEqual(
      expect.arrayContaining([
        { label: 'Controller', value: 'Example Controller Ltd' },
        { label: 'Purpose', value: 'Document exchange' },
        { label: 'Legal basis', value: 'Contract' },
        { label: 'Data storage', value: '30 days.' },
        { label: 'Terms version', value: 't-2.1' },
      ]),
    )
  })

  test('the formed handshake holds the four values on both sides, read-only', async () => {
    const { handshakeId, json } = await createAsPublisher()
    const expected = {
      notice_version: 'n-1.0',
      notice_hash: sha256HexUtf8('Notice for review.\nSecond line.'),
      terms_version: 't-2.1',
      terms_hash: sha256HexUtf8('terms document'),
    }
    const initiator = getHandshakePrivacyRecord(senderDb, handshakeId)
    expect(initiator).toMatchObject(expected)
    expect(Number.isNaN(Date.parse(initiator!.recorded_at))).toBe(false)

    await ingest(receiverDb, json)
    setSSOSessionProvider(() => receiver())
    const listed = await handleHandshakeRPC('handshake.list', {}, receiverDb)
    const row = (listed.records as any[]).find((r) => r.handshake_id === handshakeId)
    const accepted = await handleHandshakeRPC(
      'handshake.accept',
      { handshake_id: handshakeId, sharing_mode: 'reciprocal', fromAccountId: '', expected_preview_hash: row.connect_offer_preview.preview_hash },
      receiverDb,
    )
    expect(accepted.success).toBe(true)
    expect(getHandshakeRecord(receiverDb, handshakeId)).not.toBeNull()
    const acceptor = getHandshakePrivacyRecord(receiverDb, handshakeId)
    expect(acceptor).toMatchObject(expected)

    // Read-only afterwards.
    for (const db of [senderDb, receiverDb]) {
      expect(() => db.prepare("UPDATE handshakes SET privacy_terms_hash = 'x' WHERE handshake_id = ?").run(handshakeId)).toThrow(/read-only/)
      expect(() => db.prepare('UPDATE handshakes SET privacy_recorded_at = NULL WHERE handshake_id = ?').run(handshakeId)).toThrow(/read-only/)
    }
    expect(getHandshakePrivacyRecord(receiverDb, handshakeId)).toMatchObject(expected)
  })

  test('an offering without a block records nothing', async () => {
    setSSOSessionProvider(() => freeSender())
    const r = await handleHandshakeRPC('handshake.buildForDownload', { receiverUserId: 'rcv-001', receiverEmail: 'rcv@receiver.example' }, senderDb)
    expect(r.success).toBe(true)
    expect(JSON.parse(r.capsule_json).core.privacy).toBeUndefined()
    expect(getHandshakePrivacyRecord(senderDb, r.handshake_id)).toBeNull()
  })

  test('creation refused when the attached block would be invalid; nothing is built', async () => {
    const cfg = JSON.parse(readFileSync(process.env[PRIVACY_OFFERING_FILE_ENV]!, 'utf8'))
    writeFileSync(process.env[PRIVACY_OFFERING_FILE_ENV]!, JSON.stringify({ ...cfg, purpose: 'marketing' }))
    setSSOSessionProvider(() => publisher())
    const r = await handleHandshakeRPC('handshake.buildForDownload', { receiverUserId: 'rcv-001', receiverEmail: 'rcv@receiver.example', attach_privacy: true }, senderDb)
    expect(r.success).toBe(false)
    expect(r.code).toBe('PRIVACY_SETTINGS_INVALID')
    expect(r.open_privacy_editor).toBe(true)
    expect(r.capsule_json).toBeUndefined()
    expect(senderDb.prepare('SELECT COUNT(*) AS n FROM handshakes').get().n).toBe(0)
  })

  test('no field of the block is ever used to open a network connection', async () => {
    const require = createRequire(import.meta.url)
    const touched: string[] = []
    const watch = (name: string) => (...args: unknown[]) => {
      touched.push(`${name} ${JSON.stringify(args, (_k, v) => (typeof v === 'function' ? '[fn]' : v))}`)
      throw new Error(`network use in test: ${name}`)
    }
    for (const mod of ['node:http', 'node:https']) {
      const m = require(mod)
      vi.spyOn(m, 'request').mockImplementation(watch(`${mod}.request`) as any)
      vi.spyOn(m, 'get').mockImplementation(watch(`${mod}.get`) as any)
    }
    const net = require('node:net')
    vi.spyOn(net, 'connect').mockImplementation(watch('net.connect') as any)
    vi.spyOn(net, 'createConnection').mockImplementation(watch('net.createConnection') as any)
    const tls = require('node:tls')
    vi.spyOn(tls, 'connect').mockImplementation(watch('tls.connect') as any)
    const dns = require('node:dns')
    vi.spyOn(dns, 'lookup').mockImplementation(watch('dns.lookup') as any)
    if (typeof globalThis.fetch === 'function') vi.spyOn(globalThis, 'fetch').mockImplementation(watch('fetch') as any)

    const { handshakeId, json } = await createAsPublisher()
    await ingest(receiverDb, json)
    setSSOSessionProvider(() => receiver())
    const listed = await handleHandshakeRPC('handshake.list', {}, receiverDb)
    const row = (listed.records as any[]).find((r) => r.handshake_id === handshakeId)
    connectOfferPrivacyInfo(readConnectOfferPreview(row.connect_offer_preview)!)
    await handleHandshakeRPC(
      'handshake.accept',
      { handshake_id: handshakeId, sharing_mode: 'reciprocal', fromAccountId: '', expected_preview_hash: row.connect_offer_preview.preview_hash },
      receiverDb,
    )
    const fieldValues = Object.values(JSON.parse(json).core.privacy).map(String)
    for (const call of touched) {
      for (const v of fieldValues) expect(call.includes(v), `${call} uses ${v}`).toBe(false)
      expect(call.includes(ADDRESS_TEXT)).toBe(false)
    }

    // Static: the privacy modules have no network, shell or URL-opening code at all.
    const sources = [
      join(here, '..', 'privacyBlock.ts'),
      join(here, '..', 'privacyRecord.ts'),
      join(here, '..', '..', 'config', 'privacyOffering.ts'),
      join(here, '..', '..', '..', '..', '..', '..', 'packages', 'shared', 'src', 'handshake', 'connectOfferPreview.ts'),
    ]
    for (const file of sources) {
      const src = readFileSync(file, 'utf8')
      expect(src, file).not.toMatch(/from ['"](node:)?(http|https|net|tls|dns)['"]|\bfetch\(|openExternal|new URL\(|XMLHttpRequest|WebSocket/)
    }
  })
})

// ── Verification fails closed ──────────────────────────────────────────────

describe('verification', () => {
  let db: any

  beforeEach(() => {
    installInMemoryConnectOffers()
    db = createHandshakeTestDb()
    migrateIngestionTables(db)
    _resetSSOSessionProvider()
    setSSOSessionProvider(() => receiver())
  })

  afterEach(() => uninstallInMemoryConnectOffers())

  function freeFlat(): Record<string, unknown> {
    return { ...buildInitiateCapsule(freeSender(), { receiverUserId: 'rcv-001', receiverEmail: 'rcv@receiver.example' }) }
  }

  /** A public offering (offering_kind) from a publisher-plan sender. */
  function publisherFlat(privacy: unknown): Record<string, unknown> {
    const flat = freeFlat()
    return {
      ...flat,
      tierSignals: { ...(flat.tierSignals as object), plan: 'publisher' },
      offering_kind: 'public_offering',
      ...(privacy === undefined ? {} : { privacy }),
    }
  }

  test('a valid signed block verifies and stages, on both receive paths', async () => {
    const s = signedFlat(publisherFlat(block()))
    expect((await ingest(db, s.json))?.handshake_result?.staged).toBe(true)
    expect(stageDirect(signedFlat(publisherFlat(block())).json).listable).toBe(true)
  })

  test('H1 receive: a publisher-plan MUTUAL agreement without a block stages', async () => {
    const { offering_kind: _k, ...mutual } = publisherFlat(undefined)
    expect((await ingest(db, signedFlat(mutual).json))?.handshake_result?.staged).toBe(true)
  })

  test('required block missing (public offering): refused on both receive paths', async () => {
    const s = signedFlat(publisherFlat(undefined))
    const r = await ingest(db, s.json)
    expect(r?.handshake_result?.staged).not.toBe(true)
    expect(r?.handshake_result?.reason).toBe('PRIVACY_BLOCK_INVALID')
    expect(stageDirect(signedFlat(publisherFlat(undefined)).json).listable).toBe(false)
  })

  test('required field missing: refused on both receive paths', async () => {
    const partial = block() as unknown as Record<string, unknown>
    delete partial.notice_version
    const r = await ingest(db, signedFlat(publisherFlat(partial)).json)
    expect(r?.handshake_result?.staged).not.toBe(true)
    expect(r?.handshake_result?.reason).toBe('PRIVACY_BLOCK_INVALID')
    expect(stageDirect(signedFlat(publisherFlat(partial)).json).listable).toBe(false)
  })

  test('unknown list value: refused, for every plan', async () => {
    for (const bad of [block({ purpose: 'marketing' }), block({ legal_basis: 'x' }), block({ storage_place: 'cloud' })]) {
      const free = { ...freeFlat(), privacy: bad }
      const r = await ingest(db, signedFlat(free).json)
      expect(r?.handshake_result?.reason).toBe('PRIVACY_BLOCK_INVALID')
      expect(stageDirect(signedFlat({ ...freeFlat(), privacy: bad }).json).listable).toBe(false)
    }
  })

  test('notice_text changed after signing: verification fails', async () => {
    for (const rehash of [false, true]) {
      const s = signedFlat(publisherFlat(block()))
      const wire = JSON.parse(s.json)
      wire.core.privacy.notice_text = 'A different notice.'
      if (rehash) wire.core.privacy.notice_hash = sha256HexUtf8('A different notice.')
      const tampered = JSON.stringify(wire)
      const r = await ingest(db, tampered)
      expect(r?.handshake_result?.staged).not.toBe(true)
      expect(stageDirect(tampered).listable).toBe(false)
    }
  })

  test('an unsigned privacy field outside the core is ignored by the preview', async () => {
    const s = signedFlat({ ...freeFlat() })
    const r = await ingest(db, s.json)
    expect(r?.handshake_result?.staged).toBe(true)
    const offer = pendingOfferForHandshake(String(JSON.parse(s.json).core.handshake_id))!
    const cap = JSON.parse(offer.capsule_json)
    cap.privacy = block()
    const preview = buildConnectOfferPreview({ ...offer, capsule_json: JSON.stringify(cap) } as any)
    expect(preview.preview.privacy).toBeUndefined()
  })
})
