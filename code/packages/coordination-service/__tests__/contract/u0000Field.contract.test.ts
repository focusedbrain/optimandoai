/**
 * Contract (decision F6): U+0000 in a field the relay stores or looks up is refused with 400
 * "Bad request", the same on every store. Nothing is stored or delivered.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import WebSocket from 'ws'
import {
  startRelay,
  post,
  get,
  token,
  uid,
  hsId,
  crossHandshake,
  internalHandshake,
  registerHandshake,
  postCapsule,
  v4Capsule,
  messagePackage,
  sealedRpc,
  p2pSignal,
  connectReady,
  settle,
  wsUrl,
  type Relay,
} from './harness'

const NUL = '\u0000'
const BAD = { error: 'Bad request' }

let relay: Relay
beforeAll(async () => {
  relay = await startRelay()
})
afterAll(async () => {
  await relay.dispose()
})

describe('register-handshake', () => {
  const fields = [
    'handshake_id',
    'initiator_user_id',
    'acceptor_user_id',
    'initiator_email',
    'acceptor_email',
    'initiator_device_id',
    'acceptor_device_id',
    'initiator_device_role',
    'acceptor_device_role',
    'initiator_device_name',
    'acceptor_device_name',
  ]
  test.each(fields)('U+0000 in %s → 400', async (field) => {
    const a = uid('a')
    const b = uid('b')
    const body: Record<string, string> = {
      handshake_id: hsId(),
      initiator_user_id: a,
      acceptor_user_id: b,
      initiator_email: 'a@x',
      acceptor_email: 'b@x',
      initiator_device_id: 'da',
      acceptor_device_id: 'db',
      initiator_device_role: 'host',
      acceptor_device_role: 'host',
      initiator_device_name: 'A',
      acceptor_device_name: 'B',
    }
    body[field] = `${body[field]}${NUL}x`
    const r = await post(relay, '/beap/register-handshake', token(a), body)
    expect(r.status).toBe(400)
    expect(r.json).toEqual(BAD)
    // Nothing registered.
    const clean = { ...body, [field]: body[field].replace(`${NUL}x`, '') }
    if (field !== 'initiator_user_id') {
      const send = await postCapsule(relay, token(a), v4Capsule(clean.handshake_id))
      expect(send.status).toBe(403)
    }
  })

  test('the U+0000 check precedes the principal check', async () => {
    const r = await post(relay, '/beap/register-handshake', token(uid()), {
      handshake_id: `h${NUL}`,
      initiator_user_id: 'someone',
      acceptor_user_id: 'else',
    })
    expect(r.status).toBe(400)
  })
})

describe('health report and peer', () => {
  test.each(['handshake_id', 'device_id', 'health_tier', 'reason', 'endpoint_kind'])('U+0000 in report %s → 400', async (field) => {
    const h = await internalHandshake(relay)
    const body: Record<string, string> = {
      handshake_id: h.id,
      device_id: h.initiatorDevice!,
      health_tier: 'OK',
      reason: 'r',
      endpoint_kind: 'relay',
    }
    body[field] = `${body[field]}${NUL}`
    const r = await post(relay, '/beap/handshake-health-report', token(h.initiator), body)
    expect(r.status).toBe(400)
    expect(r.json).toEqual(BAD)
  })

  test('U+0000 in peer query parameters → 400', async () => {
    const h = await internalHandshake(relay)
    const a = await get(relay, `/beap/handshake-health-peer?handshake_id=${h.id}%00&device_id=${h.initiatorDevice}`, token(h.initiator))
    expect(a.status).toBe(400)
    expect(a.json).toEqual(BAD)
    const b = await get(relay, `/beap/handshake-health-peer?handshake_id=${h.id}&device_id=${h.initiatorDevice}%00`, token(h.initiator))
    expect(b.status).toBe(400)
  })
})

describe('pairing codes', () => {
  test.each(['user_id', 'instance_id', 'device_name'])('U+0000 in %s → 400', async (field) => {
    const u = uid()
    const body: Record<string, string> = { user_id: u, instance_id: 'i', pairing_code: '654321', device_name: 'n' }
    body[field] = `${body[field]}${NUL}`
    const r = await post(relay, '/api/coordination/register-pairing-code', token(u), body)
    expect(r.status).toBe(400)
    expect(r.json).toEqual(BAD)
    expect((await get(relay, '/api/coordination/resolve-pairing-code?code=654321', token(u))).status).toBe(404)
  })
})

describe('p2p-signal', () => {
  test.each(['handshake_id', 'sender_device_id', 'receiver_device_id'])('U+0000 in %s → 400', async (field) => {
    const h = await internalHandshake(relay)
    const body = p2pSignal(h) as Record<string, string>
    body[field] = `${body[field]}${NUL}`
    const r = await post(relay, '/beap/p2p-signal', token(h.initiator), body)
    expect(r.status).toBe(400)
    expect(r.json).toEqual(BAD)
  })
})

describe('capsule', () => {
  test('U+0000 in the handshake id of a v4 wire → 400', async () => {
    const h = await crossHandshake(relay)
    const r = await postCapsule(relay, token(h.initiator), v4Capsule(`${h.id}${NUL}`))
    expect(r.status).toBe(400)
    expect(r.json).toEqual(BAD)
  })

  test('U+0000 in the handshake id of a v3 package → 400', async () => {
    const h = await crossHandshake(relay)
    const r = await postCapsule(relay, token(h.initiator), messagePackage(`${h.id}${NUL}`))
    expect(r.status).toBe(400)
  })

  test.each(['sender_device_id', 'receiver_device_id'])('U+0000 in %s → 400, nothing delivered', async (field) => {
    const h = await internalHandshake(relay)
    const c = await connectReady(relay, h.initiator, { deviceId: h.acceptorDevice })
    const env = sealedRpc(h) as Record<string, string>
    env[field] = `${env[field]}${NUL}`
    const r = await postCapsule(relay, token(h.initiator), env)
    expect(r.status).toBe(400)
    expect(r.json).toEqual(BAD)
    await settle()
    expect(c.frames).toHaveLength(0)
    await c.close()
  })

  test('U+0000 elsewhere in the capsule content is relayed unchanged', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    const cap = v4Capsule(h.id, 'context_sync', { note: `a${NUL}b` })
    const r = await postCapsule(relay, token(h.initiator), cap)
    expect(r.status).toBe(200)
    const [f] = await c.waitForCount('capsule', 1)
    expect(f.capsule.core.note).toBe(`a${NUL}b`)
    await c.close()
    // And from the queue.
    const r2 = await postCapsule(relay, token(h.initiator), cap)
    expect(r2.status).toBe(202)
    const c2 = await (await import('./harness')).connect(relay, { token: token(h.acceptor) })
    const fs = await c2.waitForCount('capsule', 2)
    expect(fs.every((x) => x.capsule.core.note === `a${NUL}b`)).toBe(true)
    await c2.close()
  })
})

describe('WebSocket', () => {
  const upgradeStatus = (url: string) =>
    new Promise<number>((resolve) => {
      const ws = new WebSocket(url)
      ws.once('unexpected-response', (_q, res) => resolve(res.statusCode ?? 0))
      ws.once('open', () => {
        ws.close()
        resolve(101)
      })
      ws.once('error', () => undefined)
    })

  test('U+0000 in device_id → upgrade refused with 400', async () => {
    expect(await upgradeStatus(wsUrl(relay, { token: token(uid()), device_id: `d${NUL}` }))).toBe(400)
  })

  test('U+0000 in the token parameter → upgrade refused with 400', async () => {
    expect(await upgradeStatus(wsUrl(relay, { token: `${token(uid())}${NUL}` }))).toBe(400)
    expect(await upgradeStatus(wsUrl(relay, { access_token: `${token(uid())}${NUL}` }))).toBe(400)
  })

  test('ack ids with U+0000 are ignored; the socket stays open and the capsule stays pending', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    const [f] = await c.waitForCount('capsule', 1)
    c.ack([`${f.id}${NUL}`])
    c.send({ type: 'beap_ingest_ack', relay_id: `${f.id}${NUL}`, handshake_id: h.id, row_id: 'r' })
    await settle()
    expect(c.ws.readyState).toBe(WebSocket.OPEN)
    await c.close()
    const c2 = await (await import('./harness')).connect(relay, { token: token(h.acceptor) })
    await c2.waitForCount('capsule', 1)
    await c2.close()
  })

  test('a device id without U+0000 still works (control)', async () => {
    const h = await crossHandshake(relay, { withDevices: true })
    await registerHandshake(relay, h.initiator, h)
    const c = await connectReady(relay, h.acceptor, { deviceId: h.acceptorDevice })
    expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
    await c.waitForCount('capsule', 1)
    await c.close()
  })
})
