/**
 * Contract: POST /beap/p2p-signal — WebRTC signalling for Host AI. Never stored: an offline
 * recipient gets 202 and the signal is gone.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import {
  startRelay,
  post,
  token,
  uid,
  devId,
  crossHandshake,
  internalHandshake,
  postCapsule,
  v4Capsule,
  p2pSignal,
  connectReady,
  settle,
  UUID_V4,
  type Relay,
  type Handshake,
} from './harness'

let relay: Relay
beforeAll(async () => {
  relay = await startRelay()
})
afterAll(async () => {
  await relay.dispose()
})

const signal = (user: string, body: unknown, tier: 'free' | 'pro' = 'pro', ct: string | null = 'application/json') =>
  post(relay, '/beap/p2p-signal', token(user, tier), typeof body === 'string' ? body : JSON.stringify(body), ct)

describe('delivery', () => {
  test('internal handshake: 200, one p2p_signal frame to the receiving device with the normalised body', async () => {
    const h = await internalHandshake(relay)
    const host = await connectReady(relay, h.initiator, { deviceId: h.acceptorDevice })
    const body = p2pSignal(h, { extra: { schema_version: '1.0', candidate: { candidate: 'c', sdpMid: null } } })
    const r = await signal(h.initiator, body)
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ status: 'p2p_signal delivered' })
    const f = await host.waitFor((x) => x.type === 'p2p_signal')
    expect(Object.keys(f).sort()).toEqual(['id', 'payload', 'type'])
    expect(f.id).toMatch(UUID_V4)
    expect(f.payload).toEqual({ ...body, schema_version: 1, candidate: JSON.stringify({ candidate: 'c', sdpMid: null }) })
    await host.close()
  })

  test('the sending device does not receive its own signal; a third device neither', async () => {
    const h = await internalHandshake(relay)
    const me = await connectReady(relay, h.initiator, { deviceId: h.initiatorDevice })
    const third = await connectReady(relay, h.initiator, { deviceId: devId() })
    const r = await signal(h.initiator, p2pSignal(h))
    expect(r.status).toBe(202)
    expect(r.json).toEqual({ status: 'recipient offline' })
    await settle()
    expect(me.frames).toHaveLength(0)
    expect(third.frames).toHaveLength(0)
    await Promise.all([me.close(), third.close()])
  })

  test('offline: 202 and not stored (nothing arrives on a later connect)', async () => {
    const h = await internalHandshake(relay)
    expect((await signal(h.initiator, p2pSignal(h))).status).toBe(202)
    const host = await connectReady(relay, h.initiator, { deviceId: h.acceptorDevice })
    await settle()
    expect(host.frames).toHaveLength(0)
    await host.close()
  })

  test('cross-user handshake without device ids: delivered to the other account', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    const r = await signal(h.initiator, p2pSignal(h, { from: 'dev-x', to: 'anything' }))
    expect(r.status).toBe(200)
    await c.waitFor((x) => x.type === 'p2p_signal')
    await c.close()
  })

  test.each([
    'p2p_inference_offer',
    'p2p_inference_answer',
    'p2p_inference_ice',
    'p2p_inference_close',
    'p2p_inference_error',
  ])('signal type %s is relayed', async (type) => {
    const h = await internalHandshake(relay)
    expect((await signal(h.initiator, p2pSignal(h, { type }))).status).toBe(202)
  })

  test('Host AI direct BEAP advertisement and its request', async () => {
    const h = await internalHandshake(relay)
    const ad = p2pSignal(h, {
      type: 'p2p_host_ai_direct_beap_ad',
      ttlMs: 300_000,
      extra: { endpoint_url: 'https://192.0.2.10:51249/beap/ingest', ad_seq: 3, owner_role: 'host' },
    })
    expect((await signal(h.initiator, ad)).status).toBe(202)
    const req = p2pSignal(h, { type: 'p2p_host_ai_direct_beap_ad_request', from: h.acceptorDevice, to: h.initiatorDevice, extra: { owner_role: 'sandbox' } })
    expect((await signal(h.initiator, req)).status).toBe(202)
  })

  test('accepted with Content-Type application/json; charset=utf-8', async () => {
    const h = await internalHandshake(relay)
    expect((await signal(h.initiator, p2pSignal(h), 'pro', 'application/json; charset=utf-8')).status).toBe(202)
  })
})

describe('refusals', () => {
  test('wrong Content-Type → 415', async () => {
    const h = await internalHandshake(relay)
    expect((await signal(h.initiator, p2pSignal(h), 'pro', 'text/plain')).status).toBe(415)
  })

  test('body over 16 KiB → 413', async () => {
    const r = await signal(uid(), 'x'.repeat(16_385))
    expect(r.status).toBe(413)
    expect(r.json).toEqual({ error: 'Payload too large' })
  })

  const rejected = (reason: string) => ({ error: 'P2P_SIGNAL_REJECTED', reason })
  const now = Date.now()
  const h0: Handshake = { id: 'hs-x', initiator: 'a', acceptor: 'b', initiatorDevice: 'd1', acceptorDevice: 'd2' }
  test.each([
    ['invalid JSON', '{', 'invalid_json'],
    ['JSON array', '[]', 'invalid_json'],
    ['JSON null', 'null', 'invalid_json'],
    ['forbidden field prompt', { ...p2pSignal(h0), prompt: 'hi' }, 'forbidden_field'],
    ['forbidden field capsule', { ...p2pSignal(h0), capsule: {} }, 'forbidden_field'],
    ['schema_version 2', { ...p2pSignal(h0), schema_version: 2 }, 'schema_version'],
    ['schema_version "1.1"', { ...p2pSignal(h0), schema_version: '1.1' }, 'schema_version'],
    ['unknown signal type', { ...p2pSignal(h0), signal_type: 'p2p_other' }, 'signal_type'],
    ['missing session_id', { ...p2pSignal(h0), session_id: undefined }, 'field_required'],
    ['candidate not string/object', { ...p2pSignal(h0), candidate: 5 }, 'field_required'],
    ['bad created_at', { ...p2pSignal(h0), created_at: 'yesterday' }, 'field_required'],
    ['expired', { ...p2pSignal(h0), created_at: new Date(now - 600_000).toISOString(), expires_at: new Date(now - 120_000).toISOString() }, 'expired'],
    ['ttl not positive', { ...p2pSignal(h0), expires_at: new Date(now - 1000).toISOString(), created_at: new Date(now).toISOString() }, 'expired'],
    ['offer ttl over 120 s', p2pSignal(h0, { ttlMs: 121_000 }), 'signaling_ttl'],
    ['ice ttl over 120 s', p2pSignal(h0, { type: 'p2p_inference_ice', ttlMs: 121_000 }), 'ice_ttl'],
    ['ad without endpoint', p2pSignal(h0, { type: 'p2p_host_ai_direct_beap_ad', ttlMs: 300_000, extra: { ad_seq: 1 } }), 'field_required'],
    ['ad ttl under 60 s', p2pSignal(h0, { type: 'p2p_host_ai_direct_beap_ad', ttlMs: 30_000, extra: { endpoint_url: 'https://h/x', ad_seq: 1 } }), 'signaling_ttl'],
  ])('400 %s → reason %s', async (_l, body, reason) => {
    const r = await signal(uid(), body)
    expect(r.status).toBe(400)
    expect(r.json).toEqual(rejected(reason))
  })

  test('wire validation runs before the handshake check (400 for an unknown handshake)', async () => {
    const r = await signal(uid(), { ...p2pSignal({ ...h0, id: 'hs-unknown' }), signal_type: 'nope' })
    expect(r.status).toBe(400)
  })

  test('not a party → 403 RELAY_SENDER_UNAUTHORIZED', async () => {
    const h = await internalHandshake(relay)
    const r = await signal(uid('x'), p2pSignal(h))
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: 'RELAY_SENDER_UNAUTHORIZED' })
  })

  test('internal: unknown sender device → 403 RELAY_RECIPIENT_RESOLUTION_FAILED', async () => {
    const h = await internalHandshake(relay)
    const r = await signal(h.initiator, p2pSignal(h, { from: devId() }))
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: 'RELAY_RECIPIENT_RESOLUTION_FAILED' })
  })

  test('internal: wrong receiver device → 403 RELAY_RECEIVER_DEVICE_MISMATCH', async () => {
    const h = await internalHandshake(relay)
    const r = await signal(h.initiator, p2pSignal(h, { to: devId() }))
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: 'RELAY_RECEIVER_DEVICE_MISMATCH' })
  })

  test('cross-user with a registered peer device: wrong receiver → 403', async () => {
    const h = await crossHandshake(relay, { withDevices: true })
    const r = await signal(h.initiator, p2pSignal(h, { to: devId() }))
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: 'RELAY_RECEIVER_DEVICE_MISMATCH' })
  })
})

describe('metering', () => {
  test('cross-user signals share the sender\'s capsule limit; ICE is not metered', async () => {
    const h = await crossHandshake(relay, { tier: 'free' })
    for (let i = 0; i < 4; i++) expect((await postCapsule(relay, token(h.initiator, 'free'), v4Capsule(h.id, 'context_sync'))).status).toBe(202)
    expect((await signal(h.initiator, p2pSignal(h), 'free')).status).toBe(202)
    const over = await signal(h.initiator, p2pSignal(h), 'free')
    expect(over.status).toBe(429)
    expect(over.json).toEqual({ error: 'Rate limit exceeded' })
    expect((await postCapsule(relay, token(h.initiator, 'free'), v4Capsule(h.id, 'context_sync'))).status).toBe(429)
    for (let i = 0; i < 10; i++) {
      expect((await signal(h.initiator, p2pSignal(h, { type: 'p2p_inference_ice' }), 'free')).status).toBe(202)
    }
  })

  test('same-principal signals are not metered', async () => {
    const h = await internalHandshake(relay)
    for (let i = 0; i < 12; i++) expect((await signal(h.initiator, p2pSignal(h), 'free')).status).toBe(202)
  })

  test('the stored-capsule limit of the recipient applies to cross-user signals', async () => {
    const recipient = uid('rcp')
    const { registerHandshake, hsId } = await import('./harness')
    for (let i = 0; i < 10; i++) {
      const s = uid('snd')
      const id = hsId()
      await registerHandshake(relay, s, { id, initiator: s, acceptor: recipient })
      for (let k = 0; k < 5; k++) await postCapsule(relay, token(s, 'free'), v4Capsule(id, 'context_sync'))
    }
    const s = uid('snd')
    const h: Handshake = { id: hsId(), initiator: s, acceptor: recipient }
    await registerHandshake(relay, s, h)
    const r = await signal(s, p2pSignal(h), 'free')
    expect(r.status).toBe(429)
    expect((await signal(s, p2pSignal(h, { type: 'p2p_inference_ice' }), 'free')).status).toBe(202)
  })
})
