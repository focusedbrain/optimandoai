/**
 * Contract: POST /beap/capsule — acceptance, refusals and their order, routing, tier limits.
 * Delivery over the WebSocket is in delivery.contract.test.ts.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { SANDBOX_CONTEXT_SYNC_MAX_BYTES } from '@repo/ingestion-core'
import {
  startRelay,
  post,
  token,
  uid,
  hsId,
  devId,
  registerHandshake,
  crossHandshake,
  internalHandshake,
  postCapsule,
  v4Capsule,
  messagePackage,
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

/** Passes every relay check before the ingestion validator, which refuses it (INVALID_ENUM_VALUE). */
function rejectedByValidator(handshakeId: string): Record<string, unknown> {
  return { schema_version: 1, capsule_type: 'inference:chat', handshake_id: handshakeId }
}

const QUEUED = { status: 'Capsule stored, recipient offline' }
const DELIVERED = { status: 'Capsule delivered' }

describe('accepted capsules', () => {
  test('recipient offline → 202 and the documented body', async () => {
    const h = await crossHandshake(relay)
    const r = await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    expect(r.status).toBe(202)
    expect(r.headers['content-type']).toBe('application/json')
    expect(r.json).toEqual(QUEUED)
  })

  test('recipient online → 200 and one capsule frame with a fresh UUID v4 id and the capsule as sent', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    const cap = v4Capsule(h.id, 'context_sync')
    const r = await postCapsule(relay, token(h.initiator), cap)
    expect(r.status).toBe(200)
    expect(r.json).toEqual(DELIVERED)
    const [f] = await c.waitForCount('capsule', 1)
    expect(Object.keys(f).sort()).toEqual(['capsule', 'id', 'type'])
    expect(f.id).toMatch(UUID_V4)
    expect(f.capsule).toEqual(JSON.parse(r.sent))
    await c.close()
  })

  test.each(['accept', 'context_sync', 'refresh', 'revoke'] as const)('handshake type %s is relayed', async (type) => {
    const h = await crossHandshake(relay)
    const r = await postCapsule(relay, token(h.initiator), v4Capsule(h.id, type))
    expect(r.status).toBe(202)
  })

  test('the acceptor can send to the initiator', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.initiator)
    expect((await postCapsule(relay, token(h.acceptor), v4Capsule(h.id))).status).toBe(200)
    await c.waitForCount('capsule', 1)
    await c.close()
  })

  test('BEAP v3 message package: routed by header.handshake_id', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    const pkg = messagePackage(h.id)
    const r = await postCapsule(relay, token(h.initiator), pkg)
    expect(r.status).toBe(200)
    const [f] = await c.waitForCount('capsule', 1)
    expect(f.capsule).toEqual(pkg)
    await c.close()
  })

  test('content is relayed unchanged: unicode, escapes, key order, numbers', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    const cap = v4Capsule(h.id, 'context_sync', {
      note: 'Grüße 😀   "quoted" \\ back\\slash \t tab',
      z_last: 1,
      a_first: [1.5, -0, 1e21, 123456789012345],
      nested: { b: null, a: true },
    })
    const r = await postCapsule(relay, token(h.initiator), cap)
    expect(r.status).toBe(200)
    const [f] = await c.waitForCount('capsule', 1)
    expect(JSON.stringify(f.capsule)).toBe(JSON.stringify(JSON.parse(r.sent)))
    await c.close()
  })

  test('each accepted capsule gets its own id', async () => {
    const h = await crossHandshake(relay)
    const c = await connectReady(relay, h.acceptor)
    for (let i = 0; i < 5; i++) await postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'context_sync'))
    const fs = await c.waitForCount('capsule', 5)
    expect(new Set(fs.map((f) => f.id)).size).toBe(5)
    await c.close()
  })

  test('Content-Type with charset is accepted', async () => {
    const h = await crossHandshake(relay)
    const r = await post(relay, '/beap/capsule', token(h.initiator), JSON.stringify(v4Capsule(h.id)), 'application/json; charset=utf-8')
    expect(r.status).toBe(202)
  })
})

describe('refusals', () => {
  test('wrong Content-Type → 415', async () => {
    const h = await crossHandshake(relay)
    for (const ct of ['text/plain', null]) {
      const r = await post(relay, '/beap/capsule', token(h.initiator), JSON.stringify(v4Capsule(h.id)), ct)
      expect(r.status).toBe(415)
      expect(r.json).toEqual({ error: 'Unsupported media type' })
    }
  })

  test('body over 15 MiB → 413', async () => {
    const r = await post(relay, '/beap/capsule', token(uid()), 'x'.repeat(15 * 1024 * 1024 + 1), 'application/json')
    expect(r.status).toBe(413)
    expect(r.json).toEqual({ error: 'Payload too large' })
  })

  test('invalid JSON → 400', async () => {
    const r = await post(relay, '/beap/capsule', token(uid()), '{"a":', 'application/json')
    expect(r.status).toBe(400)
    expect(r.json).toEqual({ error: 'Bad request' })
  })

  test('a handshake type that is not a v4 wire → 400 handshake_v4_required', async () => {
    const h = await crossHandshake(relay)
    const r = await postCapsule(relay, token(h.initiator), { capsule_type: 'accept', handshake_id: h.id, schema_version: 1 })
    expect(r.status).toBe(400)
    expect(r.json.error).toBe('handshake_v4_required')
    expect(r.json.code).toBe('handshake_v4_required')
    expect(typeof r.json.detail).toBe('string')
  })

  test('no handshake id → 400', async () => {
    const r = await postCapsule(relay, token(uid()), { capsule_type: 'inference:chat' })
    expect(r.status).toBe(400)
    expect(r.json).toEqual({ error: 'Bad request' })
  })

  test('unknown handshake → 403 RELAY_SENDER_UNAUTHORIZED', async () => {
    const r = await postCapsule(relay, token(uid()), v4Capsule(hsId()))
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: 'RELAY_SENDER_UNAUTHORIZED' })
  })

  test('sender not a party → 403 RELAY_SENDER_UNAUTHORIZED', async () => {
    const h = await crossHandshake(relay)
    const r = await postCapsule(relay, token(uid('x')), v4Capsule(h.id))
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: 'RELAY_SENDER_UNAUTHORIZED' })
  })

  test('a v3 package addressed to a foreign handshake → 403', async () => {
    const h = await crossHandshake(relay)
    const r = await postCapsule(relay, token(uid('x')), messagePackage(h.id))
    expect(r.status).toBe(403)
  })

  test('capsule type outside the relay list → 400 capsule_type_not_allowed', async () => {
    const h = await crossHandshake(relay)
    const r = await postCapsule(relay, token(h.initiator), { capsule_type: 'bogus', handshake_id: h.id })
    expect(r.status).toBe(400)
    expect(r.json).toEqual({
      error: 'capsule_type_not_allowed',
      detail:
        "Type 'bogus' must be delivered out-of-band (file, email, USB). Relay accepts: accept, context_sync, refresh, revoke, inference:chat, inference:response, initiate, sealed_service_rpc",
    })
  })

  test('no capsule type → 400 capsule_type_not_allowed (unknown)', async () => {
    const h = await crossHandshake(relay)
    const r = await postCapsule(relay, token(h.initiator), { handshake_id: h.id })
    expect(r.status).toBe(400)
    expect(r.json.error).toBe('capsule_type_not_allowed')
    expect(r.json.detail).toContain("Type 'unknown'")
  })

  test('a capsule the ingestion validator rejects → 422 {error:"Capsule rejected"}', async () => {
    const h = await crossHandshake(relay)
    const r = await postCapsule(relay, token(h.initiator), rejectedByValidator(h.id))
    expect(r.status).toBe(422)
    expect(r.json).toEqual({ error: 'Capsule rejected' })
  })

  test('refused capsules are not stored or delivered', async () => {
    const h = await crossHandshake(relay)
    await postCapsule(relay, token(h.initiator), rejectedByValidator(h.id))
    await postCapsule(relay, token(h.initiator), { capsule_type: 'bogus', handshake_id: h.id })
    const c = await connectReady(relay, h.acceptor)
    await settle()
    expect(c.of('capsule')).toHaveLength(0)
    await c.close()
  })

  describe('initiate', () => {
    test('external initiate → 400 initiate_external_not_allowed', async () => {
      const h = await crossHandshake(relay)
      const r = await postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'initiate'))
      expect(r.status).toBe(400)
      expect(r.json.error).toBe('initiate_external_not_allowed')
      expect(r.json.code).toBe('initiate_external_not_allowed')
    })

    test('internal initiate with missing routing fields → 400 with the list of missing fields', async () => {
      const h = await internalHandshake(relay)
      const r = await postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'initiate', { handshake_type: 'internal' }))
      expect(r.status).toBe(400)
      expect(r.json.error).toBe('initiate_missing_routing_fields')
      expect(r.json.detail).toEqual(['sender_device_id', 'receiver_device_id'])
      const same = await postCapsule(
        relay,
        token(h.initiator),
        v4Capsule(h.id, 'initiate', { handshake_type: 'internal', sender_device_id: 'x', receiver_device_id: 'x' }),
      )
      expect(same.json.detail).toEqual(['sender_device_id_distinct_from_receiver_device_id'])
    })

    test('internal initiate without a registered route → 404 no_route_for_internal_initiate', async () => {
      const h = await internalHandshake(relay)
      const r = await postCapsule(
        relay,
        token(h.initiator),
        v4Capsule(h.id, 'initiate', { handshake_type: 'internal', sender_device_id: devId(), receiver_device_id: devId() }),
      )
      expect(r.status).toBe(404)
      expect(r.json.error).toBe('no_route_for_internal_initiate')
      expect(r.json.code).toBe('no_route_for_internal_initiate')
    })

    test('internal initiate with a registered route is relayed to the other device', async () => {
      const h = await internalHandshake(relay)
      const c = await connectReady(relay, h.initiator, { deviceId: h.acceptorDevice })
      const r = await postCapsule(
        relay,
        token(h.initiator),
        v4Capsule(h.id, 'initiate', {
          handshake_type: 'internal',
          sender_device_id: h.initiatorDevice,
          receiver_device_id: h.acceptorDevice,
        }),
      )
      expect(r.status).toBe(200)
      await c.waitForCount('capsule', 1)
      await c.close()
    })
  })
})

describe('same-principal (internal) routing', () => {
  const internalCap = (h: Handshake, from?: string, to?: string, type: 'context_sync' | 'accept' = 'context_sync') =>
    v4Capsule(h.id, type, {
      ...(from !== undefined ? { sender_device_id: from } : {}),
      ...(to !== undefined ? { receiver_device_id: to } : {}),
    })

  test('delivered to the other device only', async () => {
    const h = await internalHandshake(relay)
    const sender = await connectReady(relay, h.initiator, { deviceId: h.initiatorDevice })
    const receiver = await connectReady(relay, h.initiator, { deviceId: h.acceptorDevice })
    const r = await postCapsule(relay, token(h.initiator), internalCap(h, h.initiatorDevice, h.acceptorDevice))
    expect(r.status).toBe(200)
    await receiver.waitForCount('capsule', 1)
    await settle()
    expect(sender.of('capsule')).toHaveLength(0)
    // And back.
    expect((await postCapsule(relay, token(h.initiator), internalCap(h, h.acceptorDevice, h.initiatorDevice))).status).toBe(200)
    await sender.waitForCount('capsule', 1)
    expect(receiver.of('capsule')).toHaveLength(1)
    await sender.close()
    await receiver.close()
  })

  test('receiving device offline → 202, drained when that device connects (not to another device)', async () => {
    const h = await internalHandshake(relay)
    expect((await postCapsule(relay, token(h.initiator), internalCap(h, h.initiatorDevice, h.acceptorDevice))).status).toBe(202)
    const wrong = await connectReady(relay, h.initiator, { deviceId: devId('third') })
    await settle()
    expect(wrong.of('capsule')).toHaveLength(0)
    const right = await connectReady(relay, h.initiator, { deviceId: h.acceptorDevice })
    await right.waitForCount('capsule', 1)
    await wrong.close()
    await right.close()
  })

  test('missing sender_device_id → 400 INTERNAL_CAPSULE_MISSING_DEVICE_ID', async () => {
    const h = await internalHandshake(relay)
    const r = await postCapsule(relay, token(h.initiator), internalCap(h, undefined, h.acceptorDevice))
    expect(r.status).toBe(400)
    expect(r.json).toEqual({
      error: 'internal_capsule',
      code: 'INTERNAL_CAPSULE_MISSING_DEVICE_ID',
      detail: 'sender_device_id is required for same-principal relay capsules',
    })
  })

  test('unknown sender device → 403 INTERNAL_RELAY_ROUTING_AMBIGUOUS', async () => {
    const h = await internalHandshake(relay)
    const r = await postCapsule(relay, token(h.initiator), internalCap(h, devId(), h.acceptorDevice))
    expect(r.status).toBe(403)
    expect(r.json.error).toBe('INTERNAL_RELAY_ROUTING_AMBIGUOUS')
    expect(r.json.code).toBe('INTERNAL_RELAY_ROUTING_AMBIGUOUS')
  })

  test('missing receiver_device_id → 400', async () => {
    const h = await internalHandshake(relay)
    const r = await postCapsule(relay, token(h.initiator), internalCap(h, h.initiatorDevice, undefined))
    expect(r.status).toBe(400)
    expect(r.json).toEqual({
      error: 'internal_capsule',
      code: 'INTERNAL_CAPSULE_MISSING_DEVICE_ID',
      detail: 'receiver_device_id is required for same-principal relay capsules',
    })
  })

  test('receiver_device_id not the registered peer → 403 RELAY_RECEIVER_DEVICE_MISMATCH', async () => {
    const h = await internalHandshake(relay)
    for (const to of [h.initiatorDevice!, devId()]) {
      const r = await postCapsule(relay, token(h.initiator), internalCap(h, h.initiatorDevice, to))
      expect(r.status).toBe(403)
      expect(r.json.error).toBe('RELAY_RECEIVER_DEVICE_MISMATCH')
      expect(r.json.code).toBe('RELAY_RECEIVER_DEVICE_MISMATCH')
    }
  })

  test('sealed_service_rpc envelope is relayed device to device', async () => {
    const h = await internalHandshake(relay)
    const c = await connectReady(relay, h.initiator, { deviceId: h.acceptorDevice })
    const env = {
      schema_version: 3,
      capsule_type: 'sealed_service_rpc',
      envelope_type: 'sealed_service_rpc',
      handshake_id: h.id,
      sender_device_id: h.initiatorDevice,
      receiver_device_id: h.acceptorDevice,
      message_id: Buffer.alloc(16, 7).toString('base64url'),
      expires_at: Date.now() + 600_000,
      purpose: 'host_ai_request',
      kem: {
        suite: 'WR-KEM-X25519-MLKEM768-HKDFSHA256-AES256GCM-v1',
        rkid: 'kid',
        epk: Buffer.alloc(32, 1).toString('base64url'),
        ct: Buffer.alloc(1088, 2).toString('base64url'),
      },
      nonce: Buffer.alloc(12, 3).toString('base64url'),
      ct: Buffer.alloc(32, 4).toString('base64url'),
      sig_suite: 'WR-SIG-ED25519-MLDSA65-v1',
      sig_kid: 'sigkid',
      sig: { ed25519: Buffer.alloc(64, 5).toString('base64url'), mldsa65: Buffer.alloc(3309, 6).toString('base64url') },
    }
    const r = await postCapsule(relay, token(h.initiator), env)
    expect(r.status).toBe(200)
    const [f] = await c.waitForCount('capsule', 1)
    expect(f.capsule).toEqual(env)
    await c.close()
  })
})

describe('sandbox devices and entitlement', () => {
  test('a message package from a sandbox-role device → 403 sandbox_data_egress_forbidden', async () => {
    const a = uid('a')
    const b = uid('b')
    const id = hsId()
    const dA = devId('sbx')
    await registerHandshake(relay, a, { id, initiator: a, acceptor: b, initiatorDevice: dA, initiatorRole: 'sandbox' })
    const pkg = { ...messagePackage(id), sender_device_id: dA }
    const r = await postCapsule(relay, token(a), pkg)
    expect(r.status).toBe(403)
    expect(r.json.error).toBe('sandbox_data_egress_forbidden')
    expect(r.json.code).toBe('sandbox_data_egress_forbidden')
  })

  test('context_sync from a sandbox device over the ingress cap → 413 sandbox_context_sync_over_cap', async () => {
    const h = await internalHandshake(relay, { initiatorRole: 'host', acceptorRole: 'sandbox' })
    const cap = v4Capsule(h.id, 'context_sync', {
      sender_device_id: h.acceptorDevice,
      receiver_device_id: h.initiatorDevice,
      pad: 'x'.repeat(SANDBOX_CONTEXT_SYNC_MAX_BYTES),
    })
    const r = await postCapsule(relay, token(h.initiator), cap)
    expect(r.status).toBe(413)
    expect(r.json.error).toBe('sandbox_context_sync_over_cap')
    expect(r.json.code).toBe('sandbox_context_sync_over_cap')
  })

  test('sandbox clone without entitlement (free) → 403 sandbox_entitlement_required; pro passes', async () => {
    const free = await crossHandshake(relay, { tier: 'free' })
    const r = await postCapsule(relay, token(free.initiator, 'free'), messagePackage(free.id, 'sandbox_clone'))
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: 'sandbox_entitlement_required', upgrade_url: 'https://optirando.com/pricing' })
    const pro = await crossHandshake(relay)
    expect((await postCapsule(relay, token(pro.initiator, 'pro'), messagePackage(pro.id, 'sandbox_clone'))).status).toBe(202)
  })

  test('the entitlement applies to same-principal traffic too', async () => {
    const h = await internalHandshake(relay)
    const pkg = { ...messagePackage(h.id, 'sandbox_clone'), sender_device_id: h.initiatorDevice, receiver_device_id: h.acceptorDevice }
    const r = await postCapsule(relay, token(h.initiator, 'free'), pkg)
    expect(r.status).toBe(403)
    expect(r.json.error).toBe('sandbox_entitlement_required')
  })
})

describe('tier limits', () => {
  test('per minute: free sends 5, the 6th → 429 with limit, tier and upgrade_url', async () => {
    const h = await crossHandshake(relay, { tier: 'free' })
    for (let i = 0; i < 5; i++) {
      expect((await postCapsule(relay, token(h.initiator, 'free'), v4Capsule(h.id, 'context_sync'))).status).toBe(202)
    }
    const r = await postCapsule(relay, token(h.initiator, 'free'), v4Capsule(h.id, 'context_sync'))
    expect(r.status).toBe(429)
    expect(r.json).toEqual({ error: 'Rate limit exceeded', limit: '5/minute', tier: 'free', upgrade_url: 'https://optirando.com/pricing' })
  })

  test('the limit is per sender: the other party still sends', async () => {
    const h = await crossHandshake(relay, { tier: 'free' })
    for (let i = 0; i < 6; i++) await postCapsule(relay, token(h.initiator, 'free'), v4Capsule(h.id, 'context_sync'))
    expect((await postCapsule(relay, token(h.acceptor, 'free'), v4Capsule(h.id, 'context_sync'))).status).toBe(202)
  })

  test('an unknown tier is limited like free and named as sent', async () => {
    const u = uid()
    const h: Handshake = { id: hsId(), initiator: u, acceptor: uid('b') }
    expect((await registerHandshake(relay, u, h)).status).toBe(200)
    const gold = `test-${u}-gold`
    for (let i = 0; i < 5; i++) expect((await postCapsule(relay, gold, v4Capsule(h.id, 'context_sync'))).status).toBe(202)
    const r = await postCapsule(relay, gold, v4Capsule(h.id, 'context_sync'))
    expect(r.status).toBe(429)
    expect(r.json).toMatchObject({ limit: '5/minute', tier: 'gold' })
  })

  test('tier limits per minute: pro 50', async () => {
    const h = await crossHandshake(relay)
    const rs = await Promise.all(
      Array.from({ length: 53 }, () => postCapsule(relay, token(h.initiator, 'pro'), v4Capsule(h.id, 'context_sync'))),
    )
    expect(rs.filter((r) => r.status === 202)).toHaveLength(50)
    expect(rs.filter((r) => r.status === 429).map((r) => r.json.limit)).toEqual(['50/minute', '50/minute', '50/minute'])
  })

  test('refused requests do not count: 400/403/422 before the limit leave the quota untouched', async () => {
    const h = await crossHandshake(relay, { tier: 'free' })
    for (let i = 0; i < 5; i++) {
      await postCapsule(relay, token(h.initiator, 'free'), rejectedByValidator(h.id))
    }
    for (let i = 0; i < 5; i++) {
      expect((await postCapsule(relay, token(h.initiator, 'free'), v4Capsule(h.id, 'context_sync'))).status).toBe(202)
    }
  })

  test('concurrent sends: exactly the per-minute limit is accepted', async () => {
    const h = await crossHandshake(relay, { tier: 'free' })
    const rs = await Promise.all(
      Array.from({ length: 15 }, () => postCapsule(relay, token(h.initiator, 'free'), v4Capsule(h.id, 'context_sync'))),
    )
    expect(rs.filter((r) => r.status === 202)).toHaveLength(5)
    expect(rs.filter((r) => r.status === 429)).toHaveLength(10)
    for (const r of rs.filter((x) => x.status === 429)) expect(r.json.limit).toBe('5/minute')
  })

  test('stored limit: a free sender cannot queue more than 50 unacknowledged capsules for one recipient (concurrent senders)', async () => {
    const recipient = uid('rcp')
    const senders: Handshake[] = []
    for (let i = 0; i < 11; i++) {
      const s = uid('snd')
      const h: Handshake = { id: hsId(), initiator: s, acceptor: recipient }
      expect((await registerHandshake(relay, s, { ...h, tier: 'free' })).status).toBe(200)
      senders.push(h)
    }
    const rs = await Promise.all(
      senders.flatMap((h) =>
        Array.from({ length: 5 }, () => postCapsule(relay, token(h.initiator, 'free'), v4Capsule(h.id, 'context_sync'))),
      ),
    )
    expect(rs.filter((r) => r.status === 202)).toHaveLength(50)
    const refused = rs.filter((r) => r.status === 429)
    expect(refused).toHaveLength(5)
    for (const r of refused) expect(r.json).toEqual({ error: 'Rate limit exceeded', limit: '50 stored', tier: 'free', upgrade_url: 'https://optirando.com/pricing' })

    // The stored limit follows the sender's tier: a pro sender is not stopped at 50.
    const p = uid('pro')
    const ph: Handshake = { id: hsId(), initiator: p, acceptor: recipient }
    await registerHandshake(relay, p, ph)
    expect((await postCapsule(relay, token(p, 'pro'), v4Capsule(ph.id, 'context_sync'))).status).toBe(202)

    // Acknowledged capsules no longer count.
    const c = await connectReady(relay, recipient)
    const got = await c.waitForCount('capsule', 51)
    c.ack(got.map((f) => f.id))
    await settle()
    const s = uid('snd')
    const sh: Handshake = { id: hsId(), initiator: s, acceptor: recipient }
    await registerHandshake(relay, s, { ...sh, tier: 'free' })
    expect((await postCapsule(relay, token(s, 'free'), v4Capsule(sh.id, 'context_sync'))).status).toBe(200)
    await c.close()
  })

  test('same-principal capsules are not metered', async () => {
    const h = await internalHandshake(relay, { tier: 'free' })
    for (let i = 0; i < 12; i++) {
      const r = await postCapsule(
        relay,
        token(h.initiator, 'free'),
        v4Capsule(h.id, 'context_sync', { sender_device_id: h.initiatorDevice, receiver_device_id: h.acceptorDevice }),
      )
      expect(r.status).toBe(202)
    }
  })

  test('the per-minute window restarts with the relay process (in-memory)', async () => {
    const h = await crossHandshake(relay, { tier: 'free' })
    for (let i = 0; i < 5; i++) await postCapsule(relay, token(h.initiator, 'free'), v4Capsule(h.id, 'context_sync'))
    expect((await postCapsule(relay, token(h.initiator, 'free'), v4Capsule(h.id, 'context_sync'))).status).toBe(429)
    await relay.stop()
    await relay.restart()
    expect((await postCapsule(relay, token(h.initiator, 'free'), v4Capsule(h.id, 'context_sync'))).status).toBe(202)
  })
})
