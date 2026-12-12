/**
 * Contract: delivery over /beap/ws — authentication, live push, queue drain on connect,
 * flush, acknowledgement, order, durability across a relay restart, races, beap_ingest_ack,
 * system events.
 *
 * Delivery is at-least-once until acknowledged: every connect (and every flush or handshake
 * registration) hands out every unacknowledged capsule for that device again. Within one
 * delivery event a capsule is sent once.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import WebSocket from 'ws'
import {
  startRelay,
  post,
  get,
  token,
  uid,
  devId,
  crossHandshake,
  internalHandshake,
  postCapsule,
  v4Capsule,
  messagePackage,
  sealedRpc,
  connect,
  wsUrl,
  connectReady,
  settle,
  sleep,
  waitConnected,
  type Relay,
  type Client,
} from './harness'

let relay: Relay
beforeAll(async () => {
  relay = await startRelay()
})
afterAll(async () => {
  await relay.dispose()
})

const pending = async () => Number((await get(relay, '/health')).json.pending_capsules)

describe('WebSocket authentication', () => {
  test('no token → closed with 4001 Unauthorized', async () => {
    const c = await connect(relay, {})
    expect(await c.closed).toEqual({ code: 4001, reason: 'Unauthorized' })
  })

  test('invalid token → closed with 4001 Unauthorized', async () => {
    const c = await connect(relay, { token: 'not-a-token' })
    expect(await c.closed).toEqual({ code: 4001, reason: 'Unauthorized' })
  })

  test('token accepted in the Authorization header', async () => {
    const h = await crossHandshake(relay)
    const c = await connect(relay, { token: token(h.acceptor), tokenIn: 'header' })
    await get(relay, '/health')
    expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
    await c.waitForCount('capsule', 1)
    await c.close()
  })

  // Decision D-B (wire contract version 3): a token in the URL is refused, valid or not, also
  // when a valid header is sent as well. Before, ?token= and ?access_token= were accepted.
  test.each(['token', 'access_token'] as const)('token in the URL (%s) → closed with 4400 token_in_url_refused', async (where) => {
    const h = await crossHandshake(relay)
    const c = await connect(relay, { token: token(h.acceptor), tokenIn: where })
    expect(await c.closed).toEqual({ code: 4400, reason: 'token_in_url_refused: send the token in the Authorization header' })
    const both = new WebSocket(`${wsUrl(relay, { [where]: token(h.acceptor) })}`, {
      headers: { Authorization: `Bearer ${token(h.acceptor)}` },
    })
    const closed = await new Promise<{ code: number; reason: string }>((resolve) =>
      both.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') })),
    )
    expect(closed.code).toBe(4400)
  })

  test('only the /beap/ws path upgrades', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port()}/beap/other`, { headers: { Authorization: `Bearer ${token(uid())}` } })
    const err = await new Promise<unknown>((resolve) => {
      ws.once('error', resolve)
      ws.once('open', () => resolve(null))
    })
    expect(err).toBeTruthy()
  })

  test('the relay sends nothing on connect when nothing is queued', async () => {
    const c = await connectReady(relay, uid())
    await settle()
    expect(c.frames).toHaveLength(0)
    await c.close()
  })

  test('connected_clients in /health counts sockets', async () => {
    const before = Number((await get(relay, '/health')).json.connected_clients)
    const a = await connectReady(relay, uid())
    const b = await connectReady(relay, uid(), { deviceId: devId() })
    await waitConnected(relay, before + 2)
    await a.close()
    await b.close()
    await waitConnected(relay, before)
  })
})

describe('connection limit', () => {
  test('beyond max_connections → closed with 1013 Try Again Later', async () => {
    const small = await startRelay({ maxConnections: 2 })
    try {
      const a = await connectReady(small, uid())
      const b = await connectReady(small, uid())
      const c = await connect(small, { token: token(uid()) })
      expect(await c.closed).toEqual({ code: 1013, reason: 'Try Again Later' })
      await a.close()
      await b.close()
    } finally {
      await small.dispose()
    }
  })
})

describe('live push and queue', () => {
  test('a capsule queued while offline is delivered on connect; /health counts it as pending until acknowledged', async () => {
    const h = await crossHandshake(relay)
    const p0 = await pending()
    const sent = await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    expect(sent.status).toBe(202)
    expect(await pending()).toBe(p0 + 1)
    const c = await connect(relay, { token: token(h.acceptor) })
    const [f] = await c.waitForCount('capsule', 1)
    expect(f.capsule).toEqual(JSON.parse(sent.sent))
    expect(await pending()).toBe(p0 + 1)
    c.ack([f.id])
    await sleep(100)
    expect(await pending()).toBe(p0)
    await c.close()
  })

  test('an unacknowledged capsule is delivered again on every connect, with the same id', async () => {
    const h = await crossHandshake(relay)
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const c = await connect(relay, { token: token(h.acceptor) })
      const [f] = await c.waitForCount('capsule', 1)
      ids.push(f.id)
      await settle(50)
      expect(c.of('capsule')).toHaveLength(1)
      await c.close()
    }
    expect(new Set(ids).size).toBe(1)
  })

  test('a capsule pushed live but not acknowledged is delivered again on reconnect', async () => {
    const h = await crossHandshake(relay)
    const c1 = await connectReady(relay, h.acceptor)
    expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
    const [live] = await c1.waitForCount('capsule', 1)
    await c1.close()
    const c2 = await connect(relay, { token: token(h.acceptor) })
    const [again] = await c2.waitForCount('capsule', 1)
    expect(again.id).toBe(live.id)
    await c2.close()
  })

  test('an acknowledged capsule is never delivered again', async () => {
    const h = await crossHandshake(relay)
    const c1 = await connectReady(relay, h.acceptor)
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    const [f] = await c1.waitForCount('capsule', 1)
    c1.ack([f.id])
    await settle()
    await c1.close()
    const c2 = await connectReady(relay, h.acceptor)
    await settle()
    expect(c2.of('capsule')).toHaveLength(0)
    await c2.close()
  })

  test('acknowledging twice, unknown ids, empty and mixed lists are harmless', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    const [f1, f2] = await c.waitForCount('capsule', 2)
    c.ack([])
    c.ack(['00000000-0000-4000-8000-000000000000', 42 as unknown as string, f1.id])
    c.ack([f1.id])
    await settle()
    expect(c.ws.readyState).toBe(WebSocket.OPEN)
    await c.close()
    const c2 = await connect(relay, { token: token(h.acceptor) })
    const again = await c2.waitForCount('capsule', 1)
    expect(again[0].id).toBe(f2.id)
    await settle()
    expect(c2.of('capsule')).toHaveLength(1)
    await c2.close()
  })

  test('only the recipient can acknowledge: an ack from the sender or a stranger changes nothing', async () => {
    const h = await crossHandshake(relay)
    const sender = await connectReady(relay, h.initiator)
    const stranger = await connectReady(relay, uid('x'))
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    const r = await connect(relay, { token: token(h.acceptor) })
    const [f] = await r.waitForCount('capsule', 1)
    await r.close()
    sender.ack([f.id])
    stranger.ack([f.id])
    await settle()
    const r2 = await connect(relay, { token: token(h.acceptor) })
    const [again] = await r2.waitForCount('capsule', 1)
    expect(again.id).toBe(f.id)
    await Promise.all([r2.close(), sender.close(), stranger.close()])
  })

  test('any device of the recipient account can acknowledge', async () => {
    const h = await crossHandshake(relay)
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    const d1 = await connect(relay, { token: token(h.acceptor), deviceId: devId() })
    const [f] = await d1.waitForCount('capsule', 1)
    const d2 = await connectReady(relay, h.acceptor, { deviceId: devId() })
    d2.ack([f.id])
    await settle()
    await d1.close()
    await d2.close()
    const d3 = await connectReady(relay, h.acceptor, { deviceId: devId() })
    await settle()
    expect(d3.of('capsule')).toHaveLength(0)
    await d3.close()
  })

  test('order: capsules queued one after another are delivered in the order they were accepted', async () => {
    const h = await crossHandshake(relay)
    const sentIds: number[] = []
    for (let i = 0; i < 25; i++) {
      expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'context_sync', { n: i }))).status).toBe(202)
      sentIds.push(i)
    }
    const c = await connect(relay, { token: token(h.acceptor) })
    const fs = await c.waitForCount('capsule', 25)
    expect(fs.map((f) => f.capsule.core.n)).toEqual(sentIds)
    await c.close()
  })

  test('order: queued capsules of several handshakes keep per-handshake order and come before later live pushes', async () => {
    const a = await crossHandshake(relay)
    const b = await crossHandshake(relay)
    // Same recipient for both: a second handshake of b's initiator with a's acceptor (a new id: a
    // registration never replaces the other side of an existing one).
    const recipient = a.acceptor
    const { registerHandshake, hsId } = await import('./harness')
    const bb = { ...b, id: hsId(), acceptor: recipient }
    await registerHandshake(relay, bb.initiator, bb)
    for (let i = 0; i < 10; i++) {
      await postCapsule(relay, token(a.initiator), v4Capsule(a.id, 'context_sync', { n: i, from: 'a' }))
      await postCapsule(relay, token(bb.initiator), v4Capsule(bb.id, 'context_sync', { n: i, from: 'b' }))
    }
    const c = await connect(relay, { token: token(recipient) })
    await c.waitForCount('capsule', 20)
    await postCapsule(relay, token(a.initiator), v4Capsule(a.id, 'context_sync', { n: 10, from: 'a' }))
    const fs = await c.waitForCount('capsule', 21)
    const seq = (who: string) => fs.filter((f) => f.capsule.core.from === who).map((f) => f.capsule.core.n)
    expect(seq('a')).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(seq('b')).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(fs.map((f) => `${f.capsule.core.from}${f.capsule.core.n}`).slice(0, 4)).toEqual(['a0', 'b0', 'a1', 'b1'])
    await c.close()
  })
})

describe('devices', () => {
  test('a capsule routed to a device is drained only to that device; device-less capsules go to any device', async () => {
    const h = await crossHandshake(relay, { withDevices: true })
    const plain = await crossHandshake(relay)
    // plain: same acceptor account, no device ids (a new id: a registration never replaces the
    // other side of an existing one)
    const { registerHandshake, hsId } = await import('./harness')
    const p2 = { ...plain, id: hsId(), acceptor: h.acceptor }
    await registerHandshake(relay, p2.initiator, p2)
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'context_sync', { to: 'device' }))
    await postCapsule(relay, token(p2.initiator), v4Capsule(p2.id, 'context_sync', { to: 'any' }))
    const other = await connect(relay, { token: token(h.acceptor), deviceId: devId('other') })
    const [o] = await other.waitForCount('capsule', 1)
    expect(o.capsule.core.to).toBe('any')
    const right = await connect(relay, { token: token(h.acceptor), deviceId: h.acceptorDevice })
    const rs = await right.waitForCount('capsule', 2)
    expect(rs.map((f) => f.capsule.core.to)).toEqual(['device', 'any'])
    await settle()
    expect(other.of('capsule')).toHaveLength(1)
    await other.close()
    await right.close()
  })

  test('a device-less capsule is pushed live to one connected device of the account', async () => {
    const h = await crossHandshake(relay)
    const d1 = await connectReady(relay, h.acceptor, { deviceId: devId() })
    const d2 = await connectReady(relay, h.acceptor, { deviceId: devId() })
    expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
    await settle()
    expect(d1.of('capsule').length + d2.of('capsule').length).toBe(1)
    await d1.close()
    await d2.close()
  })

  test('no device_id: the socket counts as device "default"', async () => {
    const a = uid('a')
    const b = uid('b')
    const { registerHandshake, hsId } = await import('./harness')
    const id = hsId()
    await registerHandshake(relay, a, { id, initiator: a, acceptor: b, acceptorDevice: 'default' })
    const c = await connectReady(relay, b)
    expect((await postCapsule(relay, token(a), v4Capsule(id))).status).toBe(200)
    await c.waitForCount('capsule', 1)
    await c.close()
  })

  test('a second socket for the same account and device replaces the first', async () => {
    const h = await crossHandshake(relay, { withDevices: true })
    const first = await connectReady(relay, h.acceptor, { deviceId: h.acceptorDevice })
    const second = await connectReady(relay, h.acceptor, { deviceId: h.acceptorDevice })
    const closed = await first.closed
    expect(closed.code).not.toBe(1000)
    expect(second.ws.readyState).toBe(WebSocket.OPEN)
    expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
    await second.waitForCount('capsule', 1)
    expect(first.of('capsule')).toHaveLength(0)
    await second.close()
  })

  test('the replaced socket closing later does not unregister the new one', async () => {
    const h = await crossHandshake(relay, { withDevices: true })
    const first = await connectReady(relay, h.acceptor, { deviceId: h.acceptorDevice })
    const second = await connectReady(relay, h.acceptor, { deviceId: h.acceptorDevice })
    await first.closed
    await settle()
    expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
    await second.waitForCount('capsule', 1)
    await second.close()
  })
})

describe('POST /beap/flush-queued', () => {
  test('hands every unacknowledged capsule to the caller\'s connected sockets and reports the count', async () => {
    const h = await crossHandshake(relay)
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    const c = await connect(relay, { token: token(h.acceptor) })
    await c.waitForCount('capsule', 2)
    const r = await post(relay, '/beap/flush-queued', token(h.acceptor))
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ ok: true, delivered: 2, user_id: h.acceptor })
    await c.waitForCount('capsule', 4)
    c.ack(c.capsuleIds())
    await settle()
    const r2 = await post(relay, '/beap/flush-queued', token(h.acceptor))
    expect(r2.json).toEqual({ ok: true, delivered: 0, user_id: h.acceptor })
    await c.close()
  })

  test('nothing connected → delivered 0, capsules stay queued', async () => {
    const h = await crossHandshake(relay)
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    const r = await post(relay, '/beap/flush-queued', token(h.acceptor))
    expect(r.json).toEqual({ ok: true, delivered: 0, user_id: h.acceptor })
    const c = await connect(relay, { token: token(h.acceptor) })
    await c.waitForCount('capsule', 1)
    await c.close()
  })

  test('the body is ignored', async () => {
    const u = uid()
    const r = await post(relay, '/beap/flush-queued', token(u), 'not json', 'text/plain')
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ ok: true, delivered: 0, user_id: u })
  })

  test('counts one delivery per connected device', async () => {
    const h = await crossHandshake(relay)
    const d1 = await connectReady(relay, h.acceptor, { deviceId: devId() })
    const d2 = await connectReady(relay, h.acceptor, { deviceId: devId() })
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    await settle()
    const r = await post(relay, '/beap/flush-queued', token(h.acceptor))
    expect(r.json.delivered).toBe(2)
    await Promise.all([d1.close(), d2.close()])
  })
})

describe('durability across a relay restart', () => {
  test('queued, pushed-unacknowledged and acknowledged capsules after a restart', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'context_sync', { k: 'acked' }))
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'context_sync', { k: 'pushed' }))
    const fs = await c.waitForCount('capsule', 2)
    c.ack([fs[0].id])
    await settle()
    await c.close()
    await postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'context_sync', { k: 'queued' }))
    await relay.stop()
    await relay.restart()
    const c2 = await connect(relay, { token: token(h.acceptor) })
    const after = await c2.waitForCount('capsule', 2)
    expect(after.map((f) => f.capsule.core.k)).toEqual(['pushed', 'queued'])
    expect(after[0].id).toBe(fs[1].id)
    await settle()
    expect(c2.of('capsule')).toHaveLength(2)
    await c2.close()
  })

  test('sockets are dropped by a restart and clients reconnect', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    await relay.stop()
    const closed = await c.closed
    expect(closed.code).not.toBe(1000)
    await relay.restart()
    const c2 = await connectReady(relay, h.acceptor)
    expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
    await c2.waitForCount('capsule', 1)
    await c2.close()
  })
})

describe('races', () => {
  test('connect while capsules are being posted: each capsule arrives exactly once', async () => {
    for (let round = 0; round < 5; round++) {
      const h = await crossHandshake(relay)
      const posts = Array.from({ length: 20 }, (_, i) => postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'context_sync', { i })))
      const conn = connect(relay, { token: token(h.acceptor) })
      const rs = await Promise.all(posts)
      const c = await conn
      expect(rs.every((r) => r.status === 200 || r.status === 202)).toBe(true)
      await c.waitForCount('capsule', 20)
      await settle()
      const ids = c.capsuleIds()
      expect(ids).toHaveLength(20)
      expect(new Set(ids).size).toBe(20)
      expect(new Set(c.of('capsule').map((f) => f.capsule.core.i)).size).toBe(20)
      await c.close()
    }
  })

  test('several posts at once to a connected recipient: each pushed exactly once', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    const rs = await Promise.all(Array.from({ length: 30 }, (_, i) => postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'context_sync', { i }))))
    expect(rs.every((r) => r.status === 200)).toBe(true)
    await c.waitForCount('capsule', 30)
    await settle()
    expect(new Set(c.capsuleIds()).size).toBe(30)
    expect(c.capsuleIds()).toHaveLength(30)
    await c.close()
  })

  test('acknowledging while new capsules arrive: only the acknowledged ones are retired', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    const acked: string[] = []
    const rs: Promise<unknown>[] = []
    for (let i = 0; i < 20; i++) {
      rs.push(postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'context_sync', { i })))
      if (i % 2 === 1) {
        const got = c.of('capsule').map((f) => f.id).filter((id) => !acked.includes(id))
        if (got.length) {
          c.ack(got)
          acked.push(...got)
        }
      }
    }
    await Promise.all(rs)
    await c.waitForCount('capsule', 20)
    await settle()
    await c.close()
    const c2 = await connect(relay, { token: token(h.acceptor) })
    await settle(300)
    const redelivered = c2.capsuleIds()
    expect(redelivered.filter((id) => acked.includes(id))).toEqual([])
    expect(redelivered.length).toBe(20 - acked.length)
    await c2.close()
  })
})

describe('frames from the client', () => {
  test('malformed, non-JSON, unknown-type and binary frames are ignored; the socket stays open', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    c.ws.send('not json')
    c.ws.send('{"type":"unknown_frame","x":1}')
    c.ws.send('{"type":"ack"}')
    c.ws.send('{"type":"ack","ids":"x"}')
    c.ws.send('null')
    c.ws.send(Buffer.from([0xff, 0x00, 0x01]))
    c.ws.send('{"type":"beap_ingest_ack"}')
    await settle()
    expect(c.ws.readyState).toBe(WebSocket.OPEN)
    expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
    await c.waitForCount('capsule', 1)
    await c.close()
  })
})

describe('beap_ingest_ack', () => {
  const ingestAck = (c: Client, relayId: string, handshakeId: string, extra: Record<string, unknown> = {}) =>
    c.send({ type: 'beap_ingest_ack', relay_id: relayId, handshake_id: handshakeId, row_id: 'row-1', status: 'ok', ...extra })

  test('forwarded from the recipient to the sender with the documented fields', async () => {
    const h = await crossHandshake(relay)
    const sender = await connectReady(relay, h.initiator)
    const recipient = await connectReady(relay, h.acceptor)
    await postCapsule(relay, token(h.initiator), messagePackage(h.id))
    const [f] = await recipient.waitForCount('capsule', 1)
    ingestAck(recipient, f.id, h.id)
    const ack = await sender.waitFor((x) => x.type === 'beap_ingest_ack')
    expect(ack).toEqual({ type: 'beap_ingest_ack', relay_id: f.id, handshake_id: h.id, row_id: 'row-1', status: 'ok' })
    await Promise.all([sender.close(), recipient.close()])
  })

  test('error status, reason_code and retryable are passed on; other status values become ok', async () => {
    const h = await crossHandshake(relay)
    const sender = await connectReady(relay, h.initiator)
    const recipient = await connectReady(relay, h.acceptor)
    await postCapsule(relay, token(h.initiator), messagePackage(h.id))
    const [f] = await recipient.waitForCount('capsule', 1)
    ingestAck(recipient, f.id, h.id, { status: 'error', reason_code: 'DECRYPT_FAILED', retryable: true, extra: 'dropped' })
    const e = await sender.waitFor((x) => x.type === 'beap_ingest_ack')
    expect(e).toEqual({
      type: 'beap_ingest_ack',
      relay_id: f.id,
      handshake_id: h.id,
      row_id: 'row-1',
      status: 'error',
      reason_code: 'DECRYPT_FAILED',
      retryable: true,
    })
    ingestAck(recipient, f.id, h.id, { status: 'weird', retryable: 'yes', reason_code: 5 })
    const all = await sender.waitForCount('beap_ingest_ack', 2)
    expect(all[1]).toEqual({ type: 'beap_ingest_ack', relay_id: f.id, handshake_id: h.id, row_id: 'row-1', status: 'ok' })
    await Promise.all([sender.close(), recipient.close()])
  })

  test('dropped: wrong handshake id, not the recipient, unknown relay id, sender offline', async () => {
    const h = await crossHandshake(relay)
    const other = await crossHandshake(relay)
    const sender = await connectReady(relay, h.initiator)
    const recipient = await connectReady(relay, h.acceptor)
    const stranger = await connectReady(relay, uid('x'))
    await postCapsule(relay, token(h.initiator), messagePackage(h.id))
    const [f] = await recipient.waitForCount('capsule', 1)
    ingestAck(recipient, f.id, other.id)
    ingestAck(stranger, f.id, h.id)
    ingestAck(sender, f.id, h.id)
    ingestAck(recipient, '00000000-0000-4000-8000-000000000000', h.id)
    await settle()
    expect(sender.of('beap_ingest_ack')).toHaveLength(0)
    await sender.close()
    await settle(50)
    ingestAck(recipient, f.id, h.id)
    await settle()
    await Promise.all([recipient.close(), stranger.close()])
  })

  test('works after the capsule was acknowledged and after a relay restart', async () => {
    const h = await crossHandshake(relay)
    const recipient = await connectReady(relay, h.acceptor)
    await postCapsule(relay, token(h.initiator), messagePackage(h.id))
    const [f] = await recipient.waitForCount('capsule', 1)
    recipient.ack([f.id])
    await settle()
    await relay.stop()
    await relay.restart()
    const sender = await connectReady(relay, h.initiator)
    const r2 = await connectReady(relay, h.acceptor)
    ingestAck(r2, f.id, h.id)
    const a = await sender.waitFor((x) => x.type === 'beap_ingest_ack')
    expect(a.relay_id).toBe(f.id)
    await Promise.all([sender.close(), r2.close()])
  })

  test('internal handshake: routed to the sending device when the capsule names it', async () => {
    const h = await internalHandshake(relay)
    const host = await connectReady(relay, h.initiator, { deviceId: h.initiatorDevice })
    const third = await connectReady(relay, h.initiator, { deviceId: devId('third') })
    const sbx = await connectReady(relay, h.initiator, { deviceId: h.acceptorDevice })
    expect((await postCapsule(relay, token(h.initiator), sealedRpc(h))).status).toBe(200)
    const [f] = await sbx.waitForCount('capsule', 1)
    ingestAck(sbx, f.id, h.id)
    await host.waitFor((x) => x.type === 'beap_ingest_ack')
    await settle()
    expect(third.of('beap_ingest_ack')).toHaveLength(0)
    expect(sbx.of('beap_ingest_ack')).toHaveLength(0)
    await Promise.all([host.close(), third.close(), sbx.close()])
  })
})

describe('POST /beap/system-event', () => {
  test('delivered to a connected client: 200 and a system_event frame with the extra fields and a timestamp', async () => {
    const target = uid()
    const c = await connectReady(relay, target)
    const r = await post(relay, '/beap/system-event', token(uid()), { target_user_id: target, event: 'tier_changed', tier: 'pro', n: 1 })
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ delivered: true, target_user_id: target, event: 'tier_changed', message: 'Event delivered to connected client' })
    const f = await c.waitFor((x) => x.type === 'system_event')
    expect(f).toMatchObject({ type: 'system_event', event: 'tier_changed', tier: 'pro', n: 1 })
    expect(typeof f.timestamp).toBe('string')
    expect(Object.keys(f).sort()).toEqual(['event', 'n', 'tier', 'timestamp', 'type'])
    await c.close()
  })

  test('offline target: 200 delivered:false, not stored', async () => {
    const target = uid()
    const r = await post(relay, '/beap/system-event', token(uid()), { target_user_id: ` ${target} `, event: ' e ' })
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ delivered: false, target_user_id: target, event: 'e', message: 'Client offline — event not delivered' })
    const c = await connectReady(relay, target)
    await settle()
    expect(c.frames).toHaveLength(0)
    await c.close()
  })

  test('errors: invalid JSON 400, missing fields 400, body over 64 KiB 413', async () => {
    const u = uid()
    const bad = await post(relay, '/beap/system-event', token(u), '{', 'application/json')
    expect(bad.status).toBe(400)
    expect(bad.json).toEqual({ error: 'Invalid JSON' })
    for (const body of [{}, { target_user_id: 'x' }, { event: 'e' }, { target_user_id: ' ', event: 'e' }, { target_user_id: 1, event: 'e' }]) {
      const r = await post(relay, '/beap/system-event', token(u), body)
      expect(r.status).toBe(400)
      expect(r.json).toEqual({ error: 'Missing required fields: target_user_id, event' })
    }
    const big = await post(relay, '/beap/system-event', token(u), 'x'.repeat(64 * 1024 + 1), 'application/json')
    expect(big.status).toBe(413)
  })
})
