/**
 * Contract: who may create or change a handshake registration (wire contract 5).
 *
 * - An existing registration is changed only by a party (an account already on one side), and
 *   only on its own side. What a party sends for the other side is not applied and is listed in
 *   ignored_fields. An account id on a side is never replaced (403 handshake_not_party otherwise).
 * - An invited side (registered by e-mail address, kept as its fingerprint) is taken only by the
 *   account whose verified address matches, while the invitation is open (30 days). Then it is
 *   closed (403 invitation_expired), not removed and not open to anyone; only the initiator renews
 *   it (renew_invitation). A closed invitation is removed 365 days after it closed and its id is
 *   then closed for good (handshake_closed, reason invitation_expired).
 * - A revoke from a party removes the registration and closes the id (handshake_closed, reason
 *   revoked); the revoke itself is still delivered. Closed ids are kept 730 days.
 *
 * The relay runs in this file (not through the harness) because some cases move stored times
 * back, which needs the store (owner rights on PostgreSQL). Runs on the store chosen in
 * storeBackend.ts, like the rest of the contract suite.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import type { CoordinationConfig } from '../../src/config.js'
import { createServer } from '../../src/server.js'
import { createCleanup } from '../../src/cleanup.js'
import { closedHandshakeKey } from '../../src/handshakeRegistry.js'
import { routingKeysForTests } from '../routingKeysForTests.js'
import { createTestDatabase, withClient, type TestDatabase } from '../postgres/pgTestDb'
import { contractStoreName } from './storeBackend'
import { post, token, uid, hsId, devId, v4Capsule, postCapsule, connectReady, settle, type Relay } from './harness'

let created: Awaited<ReturnType<typeof createServer>>
let config: CoordinationConfig
let pgDb: TestDatabase | undefined
let relay: Relay
const STORE = contractStoreName()
const DAY = 86_400_000

beforeAll(async () => {
  let storeConfig: Record<string, unknown>
  if (STORE === 'postgres') {
    pgDb = await createTestDatabase()
    storeConfig = { store: 'postgres', pg: pgDb.app }
  } else {
    storeConfig = { store: 'sqlite', db_path: join(tmpdir(), `coord-registration-${randomBytes(6).toString('hex')}.db`), db_key: randomBytes(32) }
  }
  config = {
    port: 0,
    host: '127.0.0.1',
    tls_cert_path: null,
    tls_key_path: null,
    oidc_issuer: 'https://auth.contract.invalid/realms/wrdesk',
    oidc_jwks_url: 'http://127.0.0.1:9/certs',
    oidc_audience: null,
    capsule_retention_days: 7,
    ws_heartbeat_interval: 60_000,
    max_connections: 10_000,
    session_ttl_seconds: 86_400,
    routing_keys: routingKeysForTests(),
    ...storeConfig,
  } as unknown as CoordinationConfig
  created = await createServer(config)
  await new Promise<void>((r) => created.server.listen(0, '127.0.0.1', () => r()))
  const port = (created.server.address() as AddressInfo).port
  relay = { store: STORE, port: () => port } as unknown as Relay
}, 60_000)

afterAll(async () => {
  ;(created.server as any).closeAllConnections?.()
  await new Promise<void>((r) => created.server.close(() => r()))
  await created.relay.store.close()
  await pgDb?.drop()
})

const register = (caller: string, body: Record<string, unknown>) => post(relay, '/beap/register-handshake', token(caller), body)
const status = (caller: string, body: Record<string, unknown>) => register(caller, body).then((r) => r.status)

/** Move the end of an invitation (white box: store access). */
async function setInvitationEnd(id: string, at: Date): Promise<void> {
  if (pgDb) {
    await withClient(pgDb.owner, (c) => c.query(`UPDATE relay.handshake SET invitation_expires_at = $2 WHERE handshake_id = $1`, [id, at]))
  } else {
    created.relay.store.getDb().prepare(`UPDATE coordination_handshake_registry SET invitation_expires_at = ? WHERE handshake_id = ?`).run(at.toISOString(), id)
  }
}

/** Move the time an id was closed (white box: store access). */
async function setClosedAt(id: string, at: Date): Promise<void> {
  if (pgDb) {
    await withClient(pgDb.owner, (c) => c.query(`UPDATE relay.handshake_closed SET closed_at = $2 WHERE id_hash = relay.closed_key($1)`, [id, at]))
  } else {
    created.relay.store.getDb().prepare(`UPDATE coordination_handshake_closed SET closed_at = ? WHERE id_hash = ?`).run(at.toISOString(), closedHandshakeKey(id))
  }
}

const runCleanup = () => createCleanup(created.relay.store, config).run()

describe(`handshake registration: parties and invitations, ${STORE}`, () => {
  test('an invited side is taken only by an account naming itself on it; an account that is not a party changes nothing', async () => {
    const ini = uid('ini')
    const invited = uid('inv')
    const outsider = uid('out')
    const id = hsId()
    expect(await status(ini, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: `${invited}@test.com` })).toBe(200)

    // Naming itself on the invited side without the matching address: typed refusal.
    expect((await register(outsider, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: outsider })).json).toEqual({
      error: 'email_route_mismatch',
    })
    // Naming itself on the initiator's side, or on either side in turn: not a party.
    const first = await register(outsider, { handshake_id: id, initiator_user_id: outsider, acceptor_user_id: ini })
    const second = await register(outsider, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: outsider })
    expect([first.status, first.json]).toEqual([403, { error: 'handshake_not_party' }])
    expect(second.status).toBe(403)

    const iniWs = await connectReady(relay, ini)
    expect((await postCapsule(relay, token(outsider), v4Capsule(id))).status).toBe(403)
    await settle()
    expect(iniWs.of('capsule')).toHaveLength(0)
    await iniWs.close()

    // The invited account still takes its side.
    expect(await status(invited, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: invited })).toBe(200)
  })

  test('an established handshake: an account that is not a party cannot change either side; capsules keep their route', async () => {
    const a = uid('a')
    const b = uid('b')
    const outsider = uid('out')
    const id = hsId()
    expect(await status(a, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })).toBe(200)
    expect(await status(b, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })).toBe(200)

    expect(await status(outsider, { handshake_id: id, initiator_user_id: a, acceptor_user_id: outsider })).toBe(403)
    expect(await status(outsider, { handshake_id: id, initiator_user_id: outsider, acceptor_user_id: b })).toBe(403)

    const outWs = await connectReady(relay, outsider)
    const bWs = await connectReady(relay, b)
    expect((await postCapsule(relay, token(a), v4Capsule(id))).status).toBe(200)
    await settle()
    expect(outWs.of('capsule')).toHaveLength(0)
    expect(bWs.of('capsule')).toHaveLength(1)
    expect((await postCapsule(relay, token(b), v4Capsule(id))).status).not.toBe(403)
    expect((await postCapsule(relay, token(outsider), v4Capsule(id))).status).toBe(403)
    await Promise.all([outWs.close(), bWs.close()])
  })

  test('a party changes only its own side; the other side is listed in ignored_fields, not applied', async () => {
    const a = uid('a')
    const b = uid('b')
    const id = hsId()
    const dB = devId('b')
    expect(await status(a, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b, acceptor_device_id: dB })).toBe(200)
    const r = await register(a, { handshake_id: id, initiator_user_id: a, acceptor_user_id: uid('x'), acceptor_device_id: devId('x') })
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ registered: true, ignored_fields: ['acceptor_user_id', 'acceptor_device_id'] })
    // Routing is unchanged: the capsule waits for b's recorded device.
    const right = await connectReady(relay, b, { deviceId: dB })
    expect((await postCapsule(relay, token(a), v4Capsule(id))).status).toBe(200)
    await right.waitForCount('capsule', 1)
    await right.close()
  })

  test('an invitation stays open past day 7 and closes after 30 days: invitation_expired, the row stays, capsules are refused', async () => {
    const ini = uid('ini')
    const invited = uid('inv')
    const id = hsId()
    const r = await register(ini, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: `${invited}@test.com` })
    expect(r.status).toBe(200)
    const end = Date.parse(r.json.invitation_expires_at)
    expect(Math.abs(end - (Date.now() + 30 * DAY))).toBeLessThan(60_000)

    // Day 8: open, and the cleanup does not remove it.
    await setInvitationEnd(id, new Date(Date.now() + 22 * DAY))
    await runCleanup()
    // Day 31: closed for everyone, also for the invited account; the initiator can no longer send.
    await setInvitationEnd(id, new Date(Date.now() - DAY))
    await runCleanup()
    const take = await register(invited, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: invited })
    expect([take.status, take.json]).toEqual([403, { error: 'invitation_expired' }])
    expect((await register(uid('out'), { handshake_id: id, initiator_user_id: ini, acceptor_user_id: uid('out') })).status).toBe(403)
    const send = await postCapsule(relay, token(ini), v4Capsule(id))
    expect([send.status, send.json]).toEqual([403, { error: 'invitation_expired' }])
  })

  test('only the initiator renews an invitation, also a closed one; a renewal that does not apply is listed in ignored_fields', async () => {
    const ini = uid('ini')
    const invited = uid('inv')
    const id = hsId()
    const body = { handshake_id: id, initiator_user_id: ini, acceptor_user_id: `${invited}@test.com` }
    expect(await status(ini, body)).toBe(200)
    await setInvitationEnd(id, new Date(Date.now() - DAY))
    // A routine registration by the initiator does not renew.
    expect(await status(ini, body)).toBe(200)
    expect((await register(invited, { ...body, acceptor_user_id: invited })).json).toEqual({ error: 'invitation_expired' })
    // The initiator renews: open again for 30 days, and the invited account takes its side.
    const renewed = await register(ini, { ...body, renew_invitation: true })
    expect(renewed.status).toBe(200)
    expect(Math.abs(Date.parse(renewed.json.invitation_expires_at) - (Date.now() + 30 * DAY))).toBeLessThan(60_000)
    expect(await status(invited, { ...body, acceptor_user_id: invited })).toBe(200)
    // Nothing left to renew.
    const again = await register(ini, { ...body, acceptor_user_id: invited, renew_invitation: true })
    expect(again.json).toEqual({ registered: true, ignored_fields: ['renew_invitation'] })
    // renew_invitation must be a boolean.
    expect((await register(ini, { ...body, renew_invitation: 'yes' })).status).toBe(400)
  })

  test('a closed invitation is removed 365 days after it closed; its id stays closed (invitation_expired) for 730 days', async () => {
    const ini = uid('ini')
    const invited = uid('inv')
    const id = hsId()
    const body = { handshake_id: id, initiator_user_id: ini, acceptor_user_id: `${invited}@test.com` }
    expect(await status(ini, body)).toBe(200)
    await setInvitationEnd(id, new Date(Date.now() - 364 * DAY))
    await runCleanup()
    expect((await register(invited, { ...body, acceptor_user_id: invited })).json).toEqual({ error: 'invitation_expired' })
    await setInvitationEnd(id, new Date(Date.now() - 366 * DAY))
    expect((await runCleanup()).closedInvitations).toBeGreaterThanOrEqual(1)
    for (const caller of [ini, invited]) {
      const r = await register(caller, { ...body, acceptor_user_id: caller === ini ? body.acceptor_user_id : invited })
      expect([r.status, r.json]).toEqual([403, { error: 'handshake_closed', reason: 'invitation_expired' }])
    }
    expect((await postCapsule(relay, token(ini), v4Capsule(id))).json).toEqual({ error: 'handshake_closed', reason: 'invitation_expired' })
    await setClosedAt(id, new Date(Date.now() - 731 * DAY))
    await runCleanup()
    expect(await status(ini, body)).toBe(200)
  })

  test('a revoke from a party removes the registration and closes the id; the revoke is still delivered', async () => {
    const a = uid('a')
    const b = uid('b')
    const id = hsId()
    expect(await status(a, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })).toBe(200)
    expect(await status(b, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })).toBe(200)
    expect((await postCapsule(relay, token(a), v4Capsule(id, 'revoke'))).status).toBe(202)

    const bWs = await connectReady(relay, b)
    const [f] = await bWs.waitForCount('capsule', 1)
    expect(f.capsule.capsule_type).toBe('revoke')
    bWs.ack([f.id])
    await settle()
    await bWs.close()

    const closed = { error: 'handshake_closed', reason: 'revoked' }
    for (const caller of [a, b, uid('out')]) {
      const r = await register(caller, { handshake_id: id, initiator_user_id: caller === b ? a : caller, acceptor_user_id: b })
      expect([r.status, r.json]).toEqual([403, closed])
    }
    for (const caller of [a, b]) {
      const s = await postCapsule(relay, token(caller), v4Capsule(id, 'context_sync'))
      expect([s.status, s.json]).toEqual([403, closed])
    }
    // Kept 730 days, then the id may be registered again.
    await setClosedAt(id, new Date(Date.now() - 729 * DAY))
    await runCleanup()
    expect(await status(a, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })).toBe(403)
    await setClosedAt(id, new Date(Date.now() - 731 * DAY))
    await runCleanup()
    expect(await status(a, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })).toBe(200)
  })

  test('a revoke that is refused (429) changes nothing', async () => {
    const a = uid('a')
    const b = uid('b')
    const id = hsId()
    expect((await post(relay, '/beap/register-handshake', token(a, 'free'), { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })).status).toBe(200)
    // Use up the free tier's limits for this sender.
    let last = 0
    for (let i = 0; i < 200 && last !== 429; i++) last = (await postCapsule(relay, token(a, 'free'), v4Capsule(id, 'context_sync'))).status
    expect(last).toBe(429)
    expect((await postCapsule(relay, token(a, 'free'), v4Capsule(id, 'revoke'))).status).toBe(429)
    expect(await status(b, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })).toBe(200)
  })
})
