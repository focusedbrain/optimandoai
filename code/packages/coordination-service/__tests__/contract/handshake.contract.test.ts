/**
 * Contract: POST /beap/register-handshake, POST /beap/handshake-health-report,
 * GET /beap/handshake-health-peer.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import {
  startRelay,
  post,
  get,
  token,
  uid,
  hsId,
  devId,
  registerHandshake,
  crossHandshake,
  internalHandshake,
  postCapsule,
  v4Capsule,
  connectReady,
  settle,
  ISO_MS_Z,
  type Relay,
} from './harness'

let relay: Relay
beforeAll(async () => {
  relay = await startRelay()
})
afterAll(async () => {
  await relay.dispose()
})

const reg = (caller: string, body: unknown) => post(relay, '/beap/register-handshake', token(caller), body as object)

describe('POST /beap/register-handshake', () => {
  test('cross-user: 200 {registered:true}; both parties may then send', async () => {
    const a = uid('a')
    const b = uid('b')
    const id = hsId()
    const r = await reg(a, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toBe('application/json')
    expect(r.json).toEqual({ registered: true })
    expect([200, 202]).toContain((await postCapsule(relay, token(a), v4Capsule(id))).status)
    expect([200, 202]).toContain((await postCapsule(relay, token(b), v4Capsule(id))).status)
  })

  test('the acceptor may register too', async () => {
    const a = uid('a')
    const b = uid('b')
    const r = await reg(b, { handshake_id: hsId(), initiator_user_id: a, acceptor_user_id: b })
    expect(r.status).toBe(200)
  })

  test('re-registration is idempotent (200 each time)', async () => {
    const a = uid('a')
    const b = uid('b')
    const body = { handshake_id: hsId(), initiator_user_id: a, acceptor_user_id: b }
    expect((await reg(a, body)).status).toBe(200)
    expect((await reg(a, body)).status).toBe(200)
    expect((await reg(b, body)).status).toBe(200)
  })

  test('caller not named in the body → 403 handshake_principal_mismatch, nothing registered', async () => {
    const a = uid('a')
    const b = uid('b')
    const id = hsId()
    const r = await reg(uid('x'), { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: 'handshake_principal_mismatch' })
    const send = await postCapsule(relay, token(a), v4Capsule(id))
    expect(send.status).toBe(403)
    expect(send.json).toEqual({ error: 'RELAY_SENDER_UNAUTHORIZED' })
  })

  test.each([
    ['not JSON', '{'],
    ['empty body', ''],
    ['JSON array', '[]'],
    ['JSON string', '"x"'],
    ['JSON null', 'null'],
    ['missing handshake_id', { initiator_user_id: 'A', acceptor_user_id: 'B' }],
    ['missing initiator_user_id', { handshake_id: 'h', acceptor_user_id: 'B' }],
    ['missing acceptor_user_id', { handshake_id: 'h', initiator_user_id: 'A' }],
    ['handshake_id not a string', { handshake_id: 1, initiator_user_id: 'A', acceptor_user_id: 'B' }],
    ['initiator_user_id not a string', { handshake_id: 'h', initiator_user_id: null, acceptor_user_id: 'B' }],
  ])('400 {error:"Bad request"} — %s', async (_l, body) => {
    const r = await post(relay, '/beap/register-handshake', token(uid()), body as object)
    expect(r.status).toBe(400)
    expect(r.json).toEqual({ error: 'Bad request' })
  })

  test('validation runs before the principal check (400 wins over 403)', async () => {
    const r = await post(relay, '/beap/register-handshake', token(uid()), { handshake_id: 'h', initiator_user_id: 'A' })
    expect(r.status).toBe(400)
  })

  describe('same-principal (internal) registration', () => {
    test('200 with two distinct device ids', async () => {
      const u = uid('own')
      const r = await reg(u, {
        handshake_id: hsId(),
        initiator_user_id: u,
        acceptor_user_id: u,
        initiator_device_id: devId(),
        acceptor_device_id: devId(),
        initiator_device_role: 'host',
        acceptor_device_role: 'sandbox',
        initiator_device_name: 'Host PC',
        acceptor_device_name: 'Sandbox PC',
        handshake_type: 'internal',
      })
      expect(r.status).toBe(200)
      expect(r.json).toEqual({ registered: true })
    })

    test.each([
      ['initiator device missing', undefined, 'dev-b', 'INTERNAL_RELAY_REGISTRATION_MISSING_INITIATOR_DEVICE_ID', 'initiator_device_id', 'Same-principal handshakes require non-empty initiator_device_id'],
      ['initiator device blank', '   ', 'dev-b', 'INTERNAL_RELAY_REGISTRATION_MISSING_INITIATOR_DEVICE_ID', 'initiator_device_id', 'Same-principal handshakes require non-empty initiator_device_id'],
      ['acceptor device missing', 'dev-a', undefined, 'INTERNAL_RELAY_REGISTRATION_MISSING_ACCEPTOR_DEVICE_ID', 'acceptor_device_id', 'Same-principal handshakes require non-empty acceptor_device_id'],
      ['device ids equal', 'dev-a', 'dev-a', 'INTERNAL_RELAY_REGISTRATION_DEVICE_IDS_NOT_DISTINCT', 'initiator_device_id', 'initiator_device_id and acceptor_device_id must differ for same-principal routing'],
      ['device ids equal after trim', ' dev-a ', 'dev-a', 'INTERNAL_RELAY_REGISTRATION_DEVICE_IDS_NOT_DISTINCT', 'initiator_device_id', 'initiator_device_id and acceptor_device_id must differ for same-principal routing'],
    ])('400 internal_routing — %s', async (_l, di, da, code, field, detail) => {
      const u = uid('own')
      const r = await reg(u, {
        handshake_id: hsId(),
        initiator_user_id: u,
        acceptor_user_id: u,
        ...(di !== undefined ? { initiator_device_id: di } : {}),
        ...(da !== undefined ? { acceptor_device_id: da } : {}),
      })
      expect(r.status).toBe(400)
      expect(r.json).toEqual({ error: 'internal_routing', code, detail, field })
    })
  })

  test('a later registration fills in a device id that was missing (routing then uses it)', async () => {
    const a = uid('a')
    const b = uid('b')
    const id = hsId()
    expect((await reg(a, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })).status).toBe(200)
    const dB = devId('b')
    expect(
      (await reg(b, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b, acceptor_device_id: dB })).status,
    ).toBe(200)
    // Another device of b is connected; the capsule is routed to dB only, so it is queued.
    const other = await connectReady(relay, b, { deviceId: devId('other') })
    const r = await postCapsule(relay, token(a), v4Capsule(id))
    expect(r.status).toBe(202)
    await settle()
    expect(other.of('capsule')).toHaveLength(0)
    const right = await connectReady(relay, b, { deviceId: dB })
    await right.waitForCount('capsule', 1)
    await other.close()
    await right.close()
  })

  test('a registration without device ids keeps device ids recorded earlier', async () => {
    const a = uid('a')
    const b = uid('b')
    const id = hsId()
    const dB = devId('b')
    expect((await reg(a, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b, acceptor_device_id: dB })).status).toBe(200)
    expect((await reg(a, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })).status).toBe(200)
    const other = await connectReady(relay, b, { deviceId: devId('other') })
    expect((await postCapsule(relay, token(a), v4Capsule(id))).status).toBe(202)
    await settle()
    expect(other.of('capsule')).toHaveLength(0)
    await other.close()
  })

  test('registration hands queued capsules to the connected parties (unacknowledged ones again)', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    const sent = await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    expect(sent.status).toBe(200)
    const [first] = await c.waitForCount('capsule', 1)
    // Not acknowledged: a registration by either party delivers it again.
    expect((await registerHandshake(relay, h.initiator, h)).status).toBe(200)
    const two = await c.waitForCount('capsule', 2)
    expect(two[1].id).toBe(first.id)
    // Acknowledged: not delivered again.
    c.ack([first.id])
    await settle()
    expect((await registerHandshake(relay, h.acceptor, h)).status).toBe(200)
    await settle()
    expect(c.of('capsule')).toHaveLength(2)
    await c.close()
  })

  test('body over 15 MiB → 413', async () => {
    const big = 'x'.repeat(15 * 1024 * 1024 + 1)
    const r = await post(relay, '/beap/register-handshake', token(uid()), big, 'application/json')
    expect(r.status).toBe(413)
    expect(r.json).toEqual({ error: 'Payload too large' })
  })

  test('registration survives a relay restart', async () => {
    const h = await crossHandshake(relay)
    await relay.stop()
    await relay.restart()
    expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id))).status).toBe(202)
  })
})

describe('POST /beap/handshake-health-report and GET /beap/handshake-health-peer', () => {
  const report = (user: string, body: unknown) => post(relay, '/beap/handshake-health-report', token(user), body as object)
  const peer = (user: string, handshakeId: string, deviceId: string) =>
    get(
      relay,
      `/beap/handshake-health-peer?handshake_id=${encodeURIComponent(handshakeId)}&device_id=${encodeURIComponent(deviceId)}`,
      token(user),
    )

  test('internal handshake: a report is visible to the other device; fields and format', async () => {
    const h = await internalHandshake(relay)
    const r = await report(h.initiator, {
      handshake_id: h.id,
      device_id: h.initiatorDevice,
      health_tier: 'DEGRADED',
      reason: 'relay_only',
      endpoint_kind: 'relay',
    })
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ ok: true })
    const p = await peer(h.initiator, h.id, h.acceptorDevice!)
    expect(p.status).toBe(200)
    expect(Object.keys(p.json.peer).sort()).toEqual(['endpoint_kind', 'health_tier', 'reason', 'updated_at'])
    expect(p.json.peer.health_tier).toBe('DEGRADED')
    expect(p.json.peer.reason).toBe('relay_only')
    expect(p.json.peer.endpoint_kind).toBe('relay')
    expect(p.json.peer.updated_at).toMatch(ISO_MS_Z)
    // The reporter's own view: the peer has not reported.
    const own = await peer(h.initiator, h.id, h.initiatorDevice!)
    expect(own.status).toBe(200)
    expect(own.json).toEqual({ peer: null })
  })

  test('a newer report replaces the older one; absent reason/endpoint_kind read back as null', async () => {
    const h = await internalHandshake(relay)
    await report(h.initiator, { handshake_id: h.id, device_id: h.acceptorDevice, health_tier: 'BROKEN', reason: 'x', endpoint_kind: 'direct' })
    const first = (await peer(h.initiator, h.id, h.initiatorDevice!)).json.peer
    await new Promise((r) => setTimeout(r, 5))
    await report(h.initiator, { handshake_id: h.id, device_id: h.acceptorDevice, health_tier: 'OK' })
    const p = (await peer(h.initiator, h.id, h.initiatorDevice!)).json.peer
    expect(p.health_tier).toBe('OK')
    expect(p.reason).toBeNull()
    expect(p.endpoint_kind).toBeNull()
    expect(Date.parse(p.updated_at)).toBeGreaterThan(Date.parse(first.updated_at))
  })

  test('values are trimmed; blank reason/endpoint_kind are stored as null', async () => {
    const h = await internalHandshake(relay)
    const r = await report(h.initiator, {
      handshake_id: `  ${h.id} `,
      device_id: ` ${h.acceptorDevice}  `,
      health_tier: ' SUBOPTIMAL ',
      reason: '  ',
      endpoint_kind: '\t',
    })
    expect(r.status).toBe(200)
    const p = (await peer(h.initiator, h.id, h.initiatorDevice!)).json.peer
    expect(p).toMatchObject({ health_tier: 'SUBOPTIMAL', reason: null, endpoint_kind: null })
  })

  test('cross-user handshake with device ids: each side sees the other side', async () => {
    const h = await crossHandshake(relay, { withDevices: true })
    expect((await report(h.acceptor, { handshake_id: h.id, device_id: h.acceptorDevice, health_tier: 'OK' })).status).toBe(200)
    const p = await peer(h.initiator, h.id, h.initiatorDevice!)
    expect(p.json.peer.health_tier).toBe('OK')
  })

  test('cross-user handshake where the peer has no device id: {peer:null}', async () => {
    const a = uid('a')
    const b = uid('b')
    const id = hsId()
    const dA = devId('a')
    await reg(a, { handshake_id: id, initiator_user_id: a, acceptor_user_id: b, initiator_device_id: dA })
    const p = await peer(a, id, dA)
    expect(p.status).toBe(200)
    expect(p.json).toEqual({ peer: null })
  })

  test('reports survive a relay restart', async () => {
    const h = await internalHandshake(relay)
    await report(h.initiator, { handshake_id: h.id, device_id: h.initiatorDevice, health_tier: 'OK', reason: 'r' })
    await relay.stop()
    await relay.restart()
    const p = await peer(h.initiator, h.id, h.acceptorDevice!)
    expect(p.json.peer).toMatchObject({ health_tier: 'OK', reason: 'r', endpoint_kind: null })
  })

  describe('report errors', () => {
    test.each([
      ['not JSON', '{'],
      ['missing handshake_id', { device_id: 'd', health_tier: 'OK' }],
      ['missing device_id', { handshake_id: 'h', health_tier: 'OK' }],
      ['missing health_tier', { handshake_id: 'h', device_id: 'd' }],
      ['blank handshake_id', { handshake_id: '  ', device_id: 'd', health_tier: 'OK' }],
      ['unknown tier', { handshake_id: 'h', device_id: 'd', health_tier: 'GOOD' }],
      ['tier lower case', { handshake_id: 'h', device_id: 'd', health_tier: 'ok' }],
      ['non-string tier', { handshake_id: 'h', device_id: 'd', health_tier: 1 }],
    ])('400 {error:"Bad request"} — %s', async (_l, body) => {
      const r = await report(uid(), body)
      expect(r.status).toBe(400)
      expect(r.json).toEqual({ error: 'Bad request' })
    })

    test('unknown handshake → 404', async () => {
      const r = await report(uid(), { handshake_id: hsId(), device_id: 'd', health_tier: 'OK' })
      expect(r.status).toBe(404)
      expect(r.json).toEqual({ error: 'Not found' })
    })

    test('caller not a party → 403', async () => {
      const h = await internalHandshake(relay)
      const r = await report(uid('x'), { handshake_id: h.id, device_id: h.initiatorDevice, health_tier: 'OK' })
      expect(r.status).toBe(403)
      expect(r.json).toEqual({ error: 'Forbidden' })
    })

    test('device not registered for the caller → 403', async () => {
      const h = await crossHandshake(relay, { withDevices: true })
      // The acceptor's device reported by the initiator.
      const r = await report(h.initiator, { handshake_id: h.id, device_id: h.acceptorDevice, health_tier: 'OK' })
      expect(r.status).toBe(403)
      const r2 = await report(h.initiator, { handshake_id: h.id, device_id: devId(), health_tier: 'OK' })
      expect(r2.status).toBe(403)
    })

    test('internal handshake, unknown device → 403', async () => {
      const h = await internalHandshake(relay)
      const r = await report(h.initiator, { handshake_id: h.id, device_id: devId(), health_tier: 'OK' })
      expect(r.status).toBe(403)
    })

    test('body over 32 KiB → 413', async () => {
      const r = await post(relay, '/beap/handshake-health-report', token(uid()), 'x'.repeat(32 * 1024 + 1), 'application/json')
      expect(r.status).toBe(413)
    })
  })

  describe('peer errors', () => {
    test('missing or blank parameters → 400', async () => {
      const u = uid()
      for (const q of ['', '?handshake_id=h', '?device_id=d', '?handshake_id=%20&device_id=d', '?handshake_id=h&device_id=%20']) {
        const r = await get(relay, `/beap/handshake-health-peer${q}`, token(u))
        expect(r.status, q).toBe(400)
        expect(r.json).toEqual({ error: 'Bad request' })
      }
    })

    test('unknown handshake → 404; not a party → 403; foreign device → 403', async () => {
      const h = await internalHandshake(relay)
      expect((await peer(uid(), hsId(), 'd')).status).toBe(404)
      expect((await peer(uid('x'), h.id, h.initiatorDevice!)).status).toBe(403)
      expect((await peer(h.initiator, h.id, devId())).status).toBe(403)
    })
  })
})
