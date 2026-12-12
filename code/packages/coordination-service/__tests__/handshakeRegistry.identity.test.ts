/**
 * Handshake registry — full-claim identity binding regression tests
 * [VII.3.8–3.10], Phase 1.
 *
 * Covers the coordination-service defect sites:
 *   - sub-only ack/sender binding (cross-SSO `beap_ingest_ack` defect class):
 *     a caller with a matching `sub` but a different issuer must be rejected
 *     once the registry row carries a recorded issuer.
 *   - lazy `iss` backfill: legacy rows (NULL iss) keep working on sub alone
 *     and bind their issuer on the next register-handshake; a recorded issuer
 *     is immutable (first write wins) and conflicting re-registration is
 *     refused.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'

import {
  identityMatchesPrincipal,
  recipientForSender,
  senderAuthorized,
} from '../src/handshakeRegistry.js'
import { createWsManager } from '../src/wsManager.js'
import { createPostgresRelayStore, type PostgresRelayStore } from '../src/postgresRelayStore.js'
import type { HandshakeRegistration, RelayStore } from '../src/relayStore.js'
import { createRelayTestDb, type RelayTestDb } from './relayTestDb.js'

const ISS_A = 'https://sso-a.example.com/realm/main'
const ISS_B = 'https://sso-b.example.com/realm/other'

describe('handshake registry — full-claim identity binding', () => {
  let db: RelayTestDb
  let store: PostgresRelayStore

  beforeAll(async () => {
    db = await createRelayTestDb()
    store = createPostgresRelayStore(db.pg)
    await store.init()
  })
  afterAll(async () => {
    await store?.close()
    await db?.dispose()
  })
  beforeEach(async () => {
    await db.wipe()
  })

  const reg = (hsId: string): HandshakeRegistration => ({
    handshakeId: hsId,
    initiatorUserId: 'user-init',
    acceptorUserId: 'user-acc',
    initiatorDeviceId: 'dev-init',
    acceptorDeviceId: 'dev-acc',
  })
  const register = (hsId: string, iss: string = ISS_A) => store.registerHandshake(reg(hsId), { sub: 'user-init', iss })
  /** A row as written before issuers were recorded (no caller identity): written directly. */
  const legacyRow = (hsId: string) =>
    db.query(
      `INSERT INTO relay.handshake (handshake_id, initiator_user_id, acceptor_user_id, initiator_device_id, acceptor_device_id)
       VALUES ($1, 'user-init', 'user-acc', 'dev-init', 'dev-acc')`,
      [hsId],
    )
  const row = (hsId: string) => store.getHandshake(hsId)

  it('stamps the caller issuer onto their side on registration', async () => {
    expect((await register('hs-1')).ok).toBe(true)
    const h = (await row('hs-1'))!
    expect(h.initiator_iss).toBe(ISS_A)
    expect(h.acceptor_iss).toBeNull()
  })

  it('cross-SSO regression: matching sub under a different issuer is rejected as sender', async () => {
    await register('hs-1')
    const h = await row('hs-1')
    // Same sub, recorded issuer → authorized.
    expect(senderAuthorized(h, 'user-init', ISS_A)).toBe(true)
    // Same sub, DIFFERENT issuer → rejected [VII.3.8/3.10].
    expect(senderAuthorized(h, 'user-init', ISS_B)).toBe(false)
    // Missing issuer against a recorded binding → rejected (no sub-only shortcut).
    expect(senderAuthorized(h, 'user-init', null)).toBe(false)
  })

  it('cross-SSO regression: recipientForSender refuses a different-issuer sender', async () => {
    await register('hs-1')
    const h = await row('hs-1')
    expect(recipientForSender(h, 'user-init', 'dev-init', ISS_A)).toEqual({ userId: 'user-acc', deviceId: 'dev-acc' })
    expect(recipientForSender(h, 'user-init', 'dev-init', ISS_B)).toBeNull()
  })

  it('cross-SSO regression: identityMatchesPrincipal (beap_ingest_ack binding)', async () => {
    await register('hs-1')
    const h = await row('hs-1')
    expect(identityMatchesPrincipal(h, { sub: 'user-init', iss: ISS_A })).toBe(true)
    expect(identityMatchesPrincipal(h, { sub: 'user-init', iss: ISS_B })).toBe(false)
    expect(identityMatchesPrincipal(await row('hs-missing'), { sub: 'user-init', iss: ISS_A })).toBe(false)
  })

  it('legacy row without recorded iss keeps working on sub (lazy backfill window)', async () => {
    await legacyRow('hs-legacy')
    const h = (await row('hs-legacy'))!
    expect(h.initiator_iss).toBeNull()
    expect(senderAuthorized(h, 'user-init', ISS_A)).toBe(true)
    expect(senderAuthorized(h, 'user-init', null)).toBe(true)
  })

  it('lazy backfill: re-registration binds the issuer; it is then enforced', async () => {
    await legacyRow('hs-legacy')
    expect((await register('hs-legacy', ISS_A)).ok).toBe(true)
    const h = (await row('hs-legacy'))!
    expect(h.initiator_iss).toBe(ISS_A)
    expect(senderAuthorized(h, 'user-init', ISS_B)).toBe(false)
  })

  it('recorded issuer is immutable: conflicting re-registration is refused (first write wins)', async () => {
    await register('hs-1', ISS_A)
    const result = await register('hs-1', ISS_B)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('issuer_mismatch')
    // Row unchanged.
    expect((await row('hs-1'))!.initiator_iss).toBe(ISS_A)
  })

  it('same-principal internal pair: both sides stamped when subs are identical', async () => {
    const r = await store.registerHandshake(
      {
        handshakeId: 'hs-internal',
        initiatorUserId: 'user-same',
        acceptorUserId: 'user-same',
        initiatorDeviceId: 'dev-host',
        acceptorDeviceId: 'dev-sandbox',
        initiatorDeviceRole: 'host',
        acceptorDeviceRole: 'sandbox',
      },
      { sub: 'user-same', iss: ISS_A },
    )
    expect(r.ok).toBe(true)
    const h = (await row('hs-internal'))!
    expect(h.initiator_iss).toBe(ISS_A)
    expect(h.acceptor_iss).toBe(ISS_A)
    // Device-scoped routing still works with the issuer supplied.
    expect(recipientForSender(h, 'user-same', 'dev-host', ISS_A)).toEqual({ userId: 'user-same', deviceId: 'dev-sandbox' })
    expect(recipientForSender(h, 'user-same', 'dev-host', ISS_B)).toBeNull()
  })
})

/**
 * server.ts relay identity defect site: the WS connection must carry the full
 * (sub, iss) identity so the `beap_ingest_ack` handler can run the full-claim
 * check instead of a sub-only comparison.
 */
describe('wsManager — full identity bound to the WebSocket', () => {
  function makeWsStoreStub(): RelayStore {
    return {
      getPendingCapsules: () => [],
      getPendingDeviceAggregateForUser: () => [],
      markPushed: () => {},
      acknowledgeCapsules: () => {},
    } as unknown as RelayStore
  }

  function makeFakeWs(): any {
    return { send: () => {}, on: () => {}, terminate: () => {}, ping: () => {} }
  }

  it('getIdentityForWs returns sub AND iss from the validated connection token', () => {
    const wsManager = createWsManager(makeWsStoreStub())
    const ws = makeFakeWs()
    wsManager.handleConnection(
      ws,
      { userId: 'user-1', email: 'u1@example.com', tier: 'free', iss: ISS_A } as any,
      'dev-1',
    )
    expect(wsManager.getIdentityForWs(ws)).toEqual({ userId: 'user-1', iss: ISS_A })
  })

  it('getIdentityForWs is undefined for an unknown socket (ack cannot bind)', () => {
    const wsManager = createWsManager(makeWsStoreStub())
    expect(wsManager.getIdentityForWs(makeFakeWs())).toBeUndefined()
  })
})
