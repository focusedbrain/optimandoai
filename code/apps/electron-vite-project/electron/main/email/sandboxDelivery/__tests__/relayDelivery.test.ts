/**
 * Sandbox → host mail delivery over the sealed coordination relay (decision D-38).
 *
 * Real crypto end to end (sealed service RPC v3 with the v4 pinned keys of a sandbox/host
 * ledger pair): the sandbox seals a `mail_delivery` envelope, the host opens it (the step the
 * central dispatcher performs), writes the inbox row, deduplicates, and answers with a sealed
 * `mail_delivery_ack` receipt that the sandbox's ledger applies. Only ciphertext and routing
 * metadata are on the wire.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HandshakeRecord } from '../../../handshake/types'
import { getHandshakeRecord } from '../../../handshake/db'
import {
  SealedRpcErrorCode,
  openServiceRpc,
  sealServiceRpc,
  type OpenedServiceRpc,
  type SealedServiceRpcEnvelope,
} from '../../../serviceRpc/sealedServiceRpc'
import { HOST_DEVICE, PAIR_HID, SANDBOX_DEVICE, makeServiceRpcV3Pair } from '../../../serviceRpc/__tests__/serviceRpcV3Pair'
import { InternalInferenceErrorCode } from '../../../internalInference/errors'
import {
  DELIVERY_ENVELOPE_TTL_MS,
  MAX_DELIVERY_PLAINTEXT_BYTES,
  RESEND_AFTER_MS,
  __setSandboxDeliveryLedgerPathForTests,
  applySandboxEmailDeliveryAck,
  deliverDepackagedMailViaSealedRelay,
  handleSandboxEmailDeliveryAck,
  isAlreadyDeliveredToHost,
  type SandboxEmailDeliveryAckWire,
} from '../relayDelivery'
import { handleSandboxEmailDelivery, resolveHostAccountForDelivery } from '../relayDeliveryHostHandler'
import type { DepackageEmailResult } from '../../../depackaging-microvm/emailDepackage'

// The pair gate (`assertRecordForServiceRpc` → isHostSandboxPairEligible) reads this device's
// coordination id.
const instance = vi.hoisted(() => ({ id: 'dev-host-1' }))
vi.mock('../../../orchestrator/orchestratorModeStore', async (io) => ({
  ...(await io<typeof import('../../../orchestrator/orchestratorModeStore')>()),
  getInstanceId: () => instance.id,
}))

// The host's default receipt sender ends in the coordination relay; capture what it would send.
const relayOut = vi.hoisted(() => ({ sent: [] as Array<{ envelope: unknown; opts: unknown }> }))
vi.mock('../../ingestionPollTrigger/relaySend', () => ({
  sendSealedServiceRpcViaCoordinationRelay: async (_db: unknown, _r: unknown, envelope: unknown, opts: unknown) => {
    relayOut.sent.push({ envelope, opts })
    return { ok: true }
  },
}))

/** The pair rows as a completed internal same-principal pairing leaves them. */
function makePair() {
  const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
  for (const db of [sandboxDb, hostDb]) {
    db.prepare(
      `UPDATE handshakes SET handshake_type = 'internal', initiator_json = acceptor_json,
         internal_coordination_identity_complete = 1, internal_coordination_repair_needed = 0
       WHERE handshake_id = ?`,
    ).run(PAIR_HID)
  }
  const sandboxRecord = getHandshakeRecord(sandboxDb, PAIR_HID) as HandshakeRecord
  const hostRecord = getHandshakeRecord(hostDb, PAIR_HID) as HandshakeRecord
  return { sandboxDb, hostDb, sandboxRecord, hostRecord }
}

const SECRET_BODY = 'Kontonummer DE00 1234 — streng vertraulich'
const plainResult: DepackageEmailResult = {
  ok: true,
  type: 'plain',
  safeText: { subject: 'Rechnung', body_text: SECRET_BODY, attachment_refs: ['a1'] } as never,
  artifacts: [{ blob_id: 'b1', content_type: 'application/pdf', filename: 'r.pdf', blob: { ciphertext_b64: 'X'.repeat(64) } } as never],
  displayEnvelope: { from: { email: 'billing@shop.test', name: 'Shop' }, to: [], cc: [], subject: 'Rechnung', date: '' } as never,
  threadingHints: {} as never,
}
const msg = { id: 'prov-1', opaqueBytes: Buffer.from('raw'), receivedAt: '2026-10-30T10:00:00.000Z', folder: 'INBOX' }

function relayCtx(db: unknown) {
  return {
    relayMessageId: `relay-${Math.random()}`,
    capsule: {},
    db,
    ssoSession: { wrdesk_user_id: 'u1' } as never,
    sendAck: vi.fn(),
    getOidcToken: async () => 'tok',
  }
}

let p: ReturnType<typeof makePair>

/** Sandbox side: deliver with the real sealer and capture the envelope the relay would carry. */
async function deliverFromSandbox(over: Partial<Parameters<typeof deliverDepackagedMailViaSealedRelay>[0]> = {}) {
  const sent: SealedServiceRpcEnvelope[] = []
  const out = await deliverDepackagedMailViaSealedRelay(
    {
      db: p.sandboxDb,
      record: p.sandboxRecord,
      readAccountId: 'sand-acc',
      triggerAccountId: 'host-acc-2',
      accountEmail: 'Me@Mail.test',
      msg,
      result: plainResult,
      ...over,
    },
    {
      localDeviceId: () => SANDBOX_DEVICE,
      sendSealedRelay: async (_db, _r, env) => {
        sent.push(env)
        return { ok: true }
      },
    },
  )
  return { out, sent }
}

/** Host side: what the dispatcher does before routing (verify, replay-claim, decrypt). */
async function openOnHost(env: SealedServiceRpcEnvelope) {
  return openServiceRpc(p.hostDb, JSON.parse(JSON.stringify(env)), { localDeviceId: HOST_DEVICE })
}

async function mustOpenOnHost(env: SealedServiceRpcEnvelope): Promise<OpenedServiceRpc> {
  const o = await openOnHost(env)
  if (!o.ok) throw new Error(`open failed: ${o.code} ${o.message}`)
  return o
}

let tmpDir: string
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdl-'))
  __setSandboxDeliveryLedgerPathForTests(path.join(tmpDir, 'ledger.json'))
  instance.id = HOST_DEVICE
  relayOut.sent = []
  p = makePair()
})
afterEach(() => {
  __setSandboxDeliveryLedgerPathForTests(null)
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('sandbox side: sealed delivery', () => {
  it('sends a v3 mail_delivery envelope that carries no content in the clear', async () => {
    const t0 = Date.now()
    const { out, sent } = await deliverFromSandbox()
    expect(out.delivered).toBe(true)
    expect(sent).toHaveLength(1)
    const env = sent[0]
    expect(env.capsule_type).toBe('sealed_service_rpc')
    expect(env.schema_version).toBe(3)
    expect(env.purpose).toBe('mail_delivery')
    expect(env.handshake_id).toBe(PAIR_HID)
    expect(env.sender_device_id).toBe(SANDBOX_DEVICE)
    expect(env.receiver_device_id).toBe(HOST_DEVICE)
    // Held in the relay queue for up to a day while the host is offline.
    expect(env.expires_at).toBeGreaterThanOrEqual(t0 + DELIVERY_ENVELOPE_TTL_MS)
    const onWire = JSON.stringify(env)
    expect(onWire).not.toContain('Kontonummer')
    expect(onWire).not.toContain('billing@shop.test')
    expect(onWire).not.toContain('sandbox_email_delivery')
  })

  it('is skipped while in flight, resent after the window, skipped for good once acknowledged', async () => {
    await deliverFromSandbox()
    const now = Date.now()
    expect(isAlreadyDeliveredToHost('sand-acc', 'prov-1', now)).toBe(true)
    expect(isAlreadyDeliveredToHost('sand-acc', 'prov-1', now + RESEND_AFTER_MS + 1)).toBe(false)
    applySandboxEmailDeliveryAck({ type: 'sandbox_email_delivery_ack', schema_version: 1, delivery_id: 'd', handshake_id: PAIR_HID, account_id: 'sand-acc', source_message_id: 'prov-1', status: 'stored' })
    expect(isAlreadyDeliveredToHost('sand-acc', 'prov-1', now + 10 * RESEND_AFTER_MS)).toBe(true)
  })

  it('a failed receipt makes the message eligible again', async () => {
    await deliverFromSandbox()
    applySandboxEmailDeliveryAck({ type: 'sandbox_email_delivery_ack', schema_version: 1, delivery_id: 'd', handshake_id: PAIR_HID, account_id: 'sand-acc', source_message_id: 'prov-1', status: 'failed', reason: 'host_write_failed' })
    expect(isAlreadyDeliveredToHost('sand-acc', 'prov-1')).toBe(false)
  })

  it('a relay send failure is not delivered and not recorded', async () => {
    const out = await deliverDepackagedMailViaSealedRelay(
      { db: p.sandboxDb, record: p.sandboxRecord, readAccountId: 'sand-acc', msg, result: plainResult },
      {
        localDeviceId: () => SANDBOX_DEVICE,
        sendSealedRelay: async () => ({ ok: false, code: 'E_INGESTION_POLL_LINK_DOWN', message: 'down' }),
      },
    )
    expect(out).toEqual({ delivered: false, error: 'E_INGESTION_POLL_LINK_DOWN' })
    expect(isAlreadyDeliveredToHost('sand-acc', 'prov-1')).toBe(false)
  })

  it('a seal failure sends nothing (no plaintext fallback) and is not recorded', async () => {
    p.sandboxDb.prepare('UPDATE handshakes SET peer_kem_keys = NULL WHERE handshake_id = ?').run(PAIR_HID)
    const { out, sent } = await deliverFromSandbox()
    expect(out).toEqual({ delivered: false, error: SealedRpcErrorCode.NO_PEER_KEYS })
    expect(sent).toHaveLength(0)
    expect(isAlreadyDeliveredToHost('sand-acc', 'prov-1')).toBe(false)
  })

  it('seals through deps.seal with purpose mail_delivery, the delivery ttl and args.db', async () => {
    const seal = vi.fn(sealServiceRpc)
    const sent: SealedServiceRpcEnvelope[] = []
    const out = await deliverDepackagedMailViaSealedRelay(
      { db: p.sandboxDb, record: p.sandboxRecord, readAccountId: 'sand-acc', msg, result: plainResult },
      {
        seal,
        now: () => 1_000_000,
        localDeviceId: () => SANDBOX_DEVICE,
        sendSealedRelay: async (_db, _r, env) => {
          sent.push(env)
          return { ok: true }
        },
      },
    )
    expect(out.delivered).toBe(true)
    expect(seal).toHaveBeenCalledTimes(1)
    const [db, input, now] = seal.mock.calls[0]
    expect(db).toBe(p.sandboxDb)
    expect(now).toBe(1_000_000)
    expect(input).toMatchObject({
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      receiver_device_id: HOST_DEVICE,
      purpose: 'mail_delivery',
      ttlMs: DELIVERY_ENVELOPE_TTL_MS,
    })
    expect(sent[0].expires_at).toBe(1_000_000 + DELIVERY_ENVELOPE_TTL_MS)
  })

  it('refuses an oversize message loudly instead of truncating', async () => {
    const big: DepackageEmailResult = { ...plainResult, safeText: { subject: 's', body_text: 'x'.repeat(MAX_DELIVERY_PLAINTEXT_BYTES), attachment_refs: [] } as never } as DepackageEmailResult
    const { out, sent } = await deliverFromSandbox({ result: big })
    expect(out).toEqual({ delivered: false, error: 'too_large_for_relay' })
    expect(sent).toHaveLength(0)
    expect(isAlreadyDeliveredToHost('sand-acc', 'prov-1')).toBe(false)
  })

  it('only the sandbox side of the pair may deliver', async () => {
    const send = vi.fn(async () => ({ ok: true as const }))
    const out = await deliverDepackagedMailViaSealedRelay(
      { db: p.hostDb, record: p.hostRecord, readAccountId: 'acc', msg, result: plainResult },
      { localDeviceId: () => HOST_DEVICE, sendSealedRelay: send },
    )
    expect(out).toEqual({ delivered: false, error: 'not_sandbox_to_host' })
    expect(send).not.toHaveBeenCalled()
  })
})

describe('host side: write, deduplicate, receipt', () => {
  function hostDeps(overrides: Record<string, unknown> = {}) {
    const writes: Array<{ accountId: string; result: DepackageEmailResult }> = []
    const acks: SandboxEmailDeliveryAckWire[] = []
    return {
      writes,
      acks,
      deps: {
        localDeviceId: () => HOST_DEVICE,
        listAccounts: async () => [
          { id: 'host-acc-1', email: 'me@mail.test' },
          { id: 'host-acc-2', email: 'other@mail.test' },
        ],
        isDuplicate: () => false,
        writer: async (_db: unknown, accountId: string, result: DepackageEmailResult) => {
          writes.push({ accountId, result })
          return { inboxRowId: 'row-1' }
        },
        sendAck: async (_db: unknown, _r: HandshakeRecord, ack: SandboxEmailDeliveryAckWire) => {
          acks.push(ack)
          return { ok: true as const }
        },
        notifyInbox: () => {},
        ...overrides,
      },
    }
  }

  it('writes the guest-derived content to the mailbox-matched host account and acknowledges', async () => {
    const { sent } = await deliverFromSandbox()
    const opened = await mustOpenOnHost(sent[0])
    expect(opened.envelope.purpose).toBe('mail_delivery')
    const h = hostDeps()
    expect(await handleSandboxEmailDelivery(relayCtx(p.hostDb), opened, h.deps as never)).toEqual({ ok: true })
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0].accountId).toBe('host-acc-1')
    expect(h.writes[0].result.ok && h.writes[0].result.type === 'plain' && h.writes[0].result.safeText.body_text).toBe(SECRET_BODY)
    // The sandbox-only custody artifacts are not shipped.
    expect(h.writes[0].result.ok && h.writes[0].result.artifacts).toEqual([])
    expect(h.acks.map((a) => a.status)).toEqual(['stored'])
  })

  it('a duplicate is acknowledged without writing again', async () => {
    const { sent } = await deliverFromSandbox()
    const h = hostDeps({ isDuplicate: () => true })
    expect(await handleSandboxEmailDelivery(relayCtx(p.hostDb), await mustOpenOnHost(sent[0]), h.deps as never)).toEqual({ ok: true })
    expect(h.writes).toHaveLength(0)
    expect(h.acks.map((a) => a.status)).toEqual(['duplicate'])
  })

  it('a replayed envelope is refused before any handler runs (message_id claimed once)', async () => {
    const { sent } = await deliverFromSandbox()
    const h = hostDeps()
    await handleSandboxEmailDelivery(relayCtx(p.hostDb), await mustOpenOnHost(sent[0]), h.deps as never)
    expect(await openOnHost(sent[0])).toMatchObject({ ok: false, code: SealedRpcErrorCode.REPLAY })
    expect(h.writes).toHaveLength(1)
  })

  it('a write failure answers failed so the sandbox resends', async () => {
    const { sent } = await deliverFromSandbox()
    const h = hostDeps({ writer: async () => { throw new Error('db locked') } })
    await handleSandboxEmailDelivery(relayCtx(p.hostDb), await mustOpenOnHost(sent[0]), h.deps as never)
    expect(h.writes).toHaveLength(0)
    expect(h.acks.map((a) => [a.status, a.reason])).toEqual([['failed', 'host_write_failed']])
  })

  it('a not-ok depackaged result answers failed without writing', async () => {
    const { sent } = await deliverFromSandbox()
    const opened = await mustOpenOnHost(sent[0])
    const inner = { ...opened.inner, depackaged_result: { ok: false, code: 'X', message: 'x' } }
    const h = hostDeps()
    await handleSandboxEmailDelivery(relayCtx(p.hostDb), { ...opened, inner }, h.deps as never)
    expect(h.writes).toHaveLength(0)
    expect(h.acks.map((a) => [a.status, a.reason])).toEqual([['failed', 'depackaged_result_not_ok']])
  })

  it('the receipt outcome is the handler outcome (a failed receipt send is reported)', async () => {
    const { sent } = await deliverFromSandbox()
    const h = hostDeps({ sendAck: async () => ({ ok: false, code: 'E_INGESTION_POLL_LINK_DOWN', message: 'down' }) })
    expect(await handleSandboxEmailDelivery(relayCtx(p.hostDb), await mustOpenOnHost(sent[0]), h.deps as never)).toMatchObject({
      ok: false,
      code: 'E_INGESTION_POLL_LINK_DOWN',
    })
  })

  it("refuses a delivery when the peer is not this host's sandbox (typed, no write, no receipt)", async () => {
    const { sent } = await deliverFromSandbox()
    const opened = await mustOpenOnHost(sent[0])
    // Same pair, but this device is the sandbox of the pair: roles do not fit a host.
    instance.id = SANDBOX_DEVICE
    const h = hostDeps({ localDeviceId: () => SANDBOX_DEVICE })
    expect(await handleSandboxEmailDelivery(relayCtx(p.hostDb), opened, h.deps as never)).toMatchObject({
      ok: false,
      code: 'E_SANDBOX_DELIVERY_NOT_PAIRED',
    })
    expect(h.writes).toHaveLength(0)
    expect(h.acks).toHaveLength(0)
  })

  it('refuses a delivery on a pair that fails the service-RPC gate with the gate code', async () => {
    const { sent } = await deliverFromSandbox()
    const opened = await mustOpenOnHost(sent[0])
    const h = hostDeps()
    const notSamePrincipal = { ...opened, record: { ...opened.record, same_principal: false } }
    expect(await handleSandboxEmailDelivery(relayCtx(p.hostDb), notSamePrincipal, h.deps as never)).toMatchObject({
      ok: false,
      code: InternalInferenceErrorCode.POLICY_FORBIDDEN,
    })
    expect(h.writes).toHaveLength(0)
    expect(h.acks).toHaveLength(0)
  })

  it('refuses an opened mail_delivery whose inner is not a valid delivery wire', async () => {
    const sealed = sealServiceRpc(p.sandboxDb, {
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      receiver_device_id: HOST_DEVICE,
      purpose: 'mail_delivery',
      plaintextJson: { type: 'sandbox_email_delivery' },
    })
    if (!sealed.ok) throw new Error(sealed.message)
    const h = hostDeps()
    expect(await handleSandboxEmailDelivery(relayCtx(p.hostDb), await mustOpenOnHost(sealed.envelope), h.deps as never)).toMatchObject({
      ok: false,
      code: 'E_SANDBOX_DELIVERY_INVALID',
    })
    expect(h.writes).toHaveLength(0)
    expect(h.acks).toHaveLength(0)
  })
})

describe('receipt back to the sandbox', () => {
  it('the host seals its receipt as mail_delivery_ack and the sandbox ledger applies it', async () => {
    const { sent } = await deliverFromSandbox()
    const opened = await mustOpenOnHost(sent[0])
    // Default sendAck: real seal with the host ledger, relay send captured by the mock.
    const out = await handleSandboxEmailDelivery(relayCtx(p.hostDb), opened, {
      localDeviceId: () => HOST_DEVICE,
      listAccounts: async () => [{ id: 'host-acc-1', email: 'me@mail.test' }],
      isDuplicate: () => false,
      writer: async () => ({ inboxRowId: 'row-1' }),
      notifyInbox: () => {},
    })
    expect(out).toEqual({ ok: true })
    expect(relayOut.sent).toHaveLength(1)
    const receipt = relayOut.sent[0].envelope as SealedServiceRpcEnvelope
    expect(receipt.purpose).toBe('mail_delivery_ack')
    expect(receipt.sender_device_id).toBe(HOST_DEVICE)
    expect(receipt.receiver_device_id).toBe(SANDBOX_DEVICE)
    expect(JSON.stringify(receipt)).not.toContain('sandbox_email_delivery_ack')

    instance.id = SANDBOX_DEVICE
    const back = await openServiceRpc(p.sandboxDb, JSON.parse(JSON.stringify(receipt)), { localDeviceId: SANDBOX_DEVICE })
    if (!back.ok) throw new Error(`${back.code} ${back.message}`)
    expect(back.innerType).toBe('sandbox_email_delivery_ack')
    expect(back.inner).toMatchObject({ account_id: 'sand-acc', source_message_id: 'prov-1', status: 'stored' })
    expect(await handleSandboxEmailDeliveryAck(relayCtx(p.sandboxDb), back)).toEqual({ ok: true })
    expect(isAlreadyDeliveredToHost('sand-acc', 'prov-1', Date.now() + 10 * RESEND_AFTER_MS)).toBe(true)
  })

  it('the sandbox ack handler refuses an invalid receipt wire and leaves the ledger alone', async () => {
    await deliverFromSandbox()
    const sealed = sealServiceRpc(p.hostDb, {
      handshake_id: PAIR_HID,
      sender_device_id: HOST_DEVICE,
      receiver_device_id: SANDBOX_DEVICE,
      purpose: 'mail_delivery_ack',
      plaintextJson: { type: 'sandbox_email_delivery_ack', status: 'stored' },
    })
    if (!sealed.ok) throw new Error(sealed.message)
    const back = await openServiceRpc(p.sandboxDb, sealed.envelope, { localDeviceId: SANDBOX_DEVICE })
    if (!back.ok) throw new Error(`${back.code} ${back.message}`)
    expect(await handleSandboxEmailDeliveryAck(relayCtx(p.sandboxDb), back)).toMatchObject({
      ok: false,
      code: 'E_SANDBOX_DELIVERY_INVALID',
    })
    // Still only `sent`: eligible again after the resend window.
    expect(isAlreadyDeliveredToHost('sand-acc', 'prov-1', Date.now() + RESEND_AFTER_MS + 1)).toBe(false)
  })
})

describe('host account mapping', () => {
  const accounts = [{ id: 'h1', email: 'me@mail.test' }, { id: 'h2', email: 'x@mail.test' }]
  const base = { account_id: 'sand-acc' } as never
  it('mailbox address first, then trigger account, then the sandbox account id', () => {
    expect(resolveHostAccountForDelivery({ ...(base as object), account_email: 'ME@mail.test', trigger_account_id: 'h2' } as never, accounts)).toEqual({ accountId: 'h1', via: 'email' })
    expect(resolveHostAccountForDelivery({ ...(base as object), trigger_account_id: 'h2' } as never, accounts)).toEqual({ accountId: 'h2', via: 'trigger' })
    expect(resolveHostAccountForDelivery({ ...(base as object), trigger_account_id: 'nope' } as never, accounts)).toEqual({ accountId: 'sand-acc', via: 'sandbox_account' })
  })
})
