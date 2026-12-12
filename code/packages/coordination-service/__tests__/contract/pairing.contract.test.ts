/**
 * Contract: POST /api/coordination/register-pairing-code, GET /api/coordination/resolve-pairing-code.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { startRelay, post, get, token, uid, type Relay } from './harness'

let relay: Relay
beforeAll(async () => {
  relay = await startRelay()
})
afterAll(async () => {
  await relay.dispose()
})

const register = (caller: string, body: unknown) =>
  post(relay, '/api/coordination/register-pairing-code', token(caller), body as object)
const resolve = (caller: string, code: string) =>
  get(relay, `/api/coordination/resolve-pairing-code?code=${encodeURIComponent(code)}`, token(caller))

let codeSeq = 100000 + Math.floor(Math.random() * 800000)
const code = () => String(codeSeq++)

describe('register and resolve', () => {
  test('201 inserted, then resolvable by the same account', async () => {
    const u = uid()
    const c = code()
    const r = await register(u, { user_id: u, instance_id: 'inst-1', pairing_code: c, device_name: 'Laptop' })
    expect(r.status).toBe(201)
    expect(r.headers['content-type']).toBe('application/json')
    expect(r.json).toEqual({ status: 'inserted' })
    const g = await resolve(u, c)
    expect(g.status).toBe(200)
    expect(g.json).toEqual({ instance_id: 'inst-1', device_name: 'Laptop' })
  })

  test('same code, same device → 200 idempotent; a new device_name replaces the old one', async () => {
    const u = uid()
    const c = code()
    expect((await register(u, { user_id: u, instance_id: 'i', pairing_code: c, device_name: 'A' })).status).toBe(201)
    const again = await register(u, { user_id: u, instance_id: 'i', pairing_code: c, device_name: 'A' })
    expect(again.status).toBe(200)
    expect(again.json).toEqual({ status: 'idempotent' })
    const renamed = await register(u, { user_id: u, instance_id: 'i', pairing_code: c, device_name: 'B' })
    expect(renamed.status).toBe(200)
    expect(renamed.json).toEqual({ status: 'idempotent' })
    expect((await resolve(u, c)).json).toEqual({ instance_id: 'i', device_name: 'B' })
  })

  test('same code, other device of the same account → 409; the first mapping stays', async () => {
    const u = uid()
    const c = code()
    await register(u, { user_id: u, instance_id: 'first', pairing_code: c })
    const r = await register(u, { user_id: u, instance_id: 'second', pairing_code: c })
    expect(r.status).toBe(409)
    expect(r.json).toEqual({ error: 'pairing_code already registered to a different device' })
    expect((await resolve(u, c)).json.instance_id).toBe('first')
  })

  test('a device holds one code: registering a new code removes its old code', async () => {
    const u = uid()
    const c1 = code()
    const c2 = code()
    await register(u, { user_id: u, instance_id: 'dev', pairing_code: c1 })
    expect((await register(u, { user_id: u, instance_id: 'dev', pairing_code: c2 })).status).toBe(201)
    expect((await resolve(u, c1)).status).toBe(404)
    expect((await resolve(u, c2)).json.instance_id).toBe('dev')
    // The freed code may now go to another device.
    expect((await register(u, { user_id: u, instance_id: 'other', pairing_code: c1 })).status).toBe(201)
  })

  test('device_name defaults to instance_id; values are trimmed', async () => {
    const u = uid()
    const c = code()
    const r = await register(u, { user_id: ` ${u} `, instance_id: '  inst-x ', pairing_code: ` ${c} `, device_name: '   ' })
    expect(r.status).toBe(201)
    expect((await resolve(u, ` ${c} `)).json).toEqual({ instance_id: 'inst-x', device_name: 'inst-x' })
  })

  test('codes are scoped per account: two accounts may hold the same code; no cross-account lookup', async () => {
    const u1 = uid()
    const u2 = uid()
    const c = code()
    expect((await register(u1, { user_id: u1, instance_id: 'one', pairing_code: c })).status).toBe(201)
    expect((await register(u2, { user_id: u2, instance_id: 'two', pairing_code: c })).status).toBe(201)
    expect((await resolve(u1, c)).json.instance_id).toBe('one')
    expect((await resolve(u2, c)).json.instance_id).toBe('two')
    const other = await resolve(uid(), c)
    expect(other.status).toBe(404)
    expect(other.json).toEqual({ error: 'pairing_code not found in this account' })
  })

  test('the same instance_id in two accounts is independent', async () => {
    const u1 = uid()
    const u2 = uid()
    const c1 = code()
    const c2 = code()
    await register(u1, { user_id: u1, instance_id: 'shared', pairing_code: c1 })
    await register(u2, { user_id: u2, instance_id: 'shared', pairing_code: c2 })
    expect((await resolve(u1, c1)).status).toBe(200)
    expect((await resolve(u2, c2)).status).toBe(200)
  })

  test('codes survive a relay restart', async () => {
    const u = uid()
    const c = code()
    await register(u, { user_id: u, instance_id: 'persist', pairing_code: c, device_name: 'N' })
    await relay.stop()
    await relay.restart()
    expect((await resolve(u, c)).json).toEqual({ instance_id: 'persist', device_name: 'N' })
  })
})

describe('register errors', () => {
  test('invalid JSON → 400 {error:"Invalid JSON"}', async () => {
    const r = await post(relay, '/api/coordination/register-pairing-code', token(uid()), '{', 'application/json')
    expect(r.status).toBe(400)
    expect(r.json).toEqual({ error: 'Invalid JSON' })
  })

  const invalid = { error: 'Missing or invalid fields: user_id, instance_id, pairing_code (6 digits)' }
  test.each([
    ['missing user_id', { instance_id: 'i', pairing_code: '123456' }],
    ['missing instance_id', { user_id: 'U', pairing_code: '123456' }],
    ['missing code', { user_id: 'U', instance_id: 'i' }],
    ['5 digits', { user_id: 'U', instance_id: 'i', pairing_code: '12345' }],
    ['7 digits', { user_id: 'U', instance_id: 'i', pairing_code: '1234567' }],
    ['letters', { user_id: 'U', instance_id: 'i', pairing_code: '12a456' }],
    ['number type', { user_id: 'U', instance_id: 'i', pairing_code: 123456 }],
    ['blank user_id', { user_id: '  ', instance_id: 'i', pairing_code: '123456' }],
    ['empty object', {}],
  ])('400 — %s', async (_l, body) => {
    const r = await register(uid(), body)
    expect(r.status).toBe(400)
    expect(r.json).toEqual(invalid)
  })

  test('user_id other than the token subject → 403', async () => {
    const r = await register(uid(), { user_id: uid(), instance_id: 'i', pairing_code: code() })
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: 'user_id must equal token.sub' })
  })

  test('field validation runs before the subject check (400 wins over 403)', async () => {
    const r = await register(uid(), { user_id: uid(), instance_id: 'i', pairing_code: '1' })
    expect(r.status).toBe(400)
  })

  test('body over 64 KiB → 413', async () => {
    const r = await post(relay, '/api/coordination/register-pairing-code', token(uid()), 'x'.repeat(64 * 1024 + 1), 'application/json')
    expect(r.status).toBe(413)
  })
})

describe('resolve errors', () => {
  test.each(['', '12345', '1234567', 'abcdef', '12 456'])('code %j → 400', async (c) => {
    const r = await resolve(uid(), c)
    expect(r.status).toBe(400)
    expect(r.json).toEqual({ error: 'code must be 6 digits' })
  })

  test('missing code parameter → 400', async () => {
    const r = await get(relay, '/api/coordination/resolve-pairing-code', token(uid()))
    expect(r.status).toBe(400)
  })

  test('unknown code → 404', async () => {
    const r = await resolve(uid(), code())
    expect(r.status).toBe(404)
    expect(r.json).toEqual({ error: 'pairing_code not found in this account' })
  })
})

describe('concurrency', () => {
  test('two devices racing for one code: exactly one 201, the other 409 (never 5xx)', async () => {
    for (let round = 0; round < 10; round++) {
      const u = uid()
      const c = code()
      const rs = await Promise.all([
        register(u, { user_id: u, instance_id: 'dev-a', pairing_code: c }),
        register(u, { user_id: u, instance_id: 'dev-b', pairing_code: c }),
      ])
      expect(rs.map((r) => r.status).sort()).toEqual([201, 409])
      const winner = rs.find((r) => r.status === 201) === rs[0] ? 'dev-a' : 'dev-b'
      expect((await resolve(u, c)).json.instance_id).toBe(winner)
    }
  })

  test('one device registering the same code twice at once: one 201, one 200', async () => {
    for (let round = 0; round < 10; round++) {
      const u = uid()
      const c = code()
      const rs = await Promise.all([
        register(u, { user_id: u, instance_id: 'dev', pairing_code: c }),
        register(u, { user_id: u, instance_id: 'dev', pairing_code: c }),
      ])
      expect(rs.map((r) => r.status).sort()).toEqual([200, 201])
    }
  })

  test('one device registering two codes at once: it ends with exactly one of them', async () => {
    for (let round = 0; round < 10; round++) {
      const u = uid()
      const c1 = code()
      const c2 = code()
      const rs = await Promise.all([
        register(u, { user_id: u, instance_id: 'dev', pairing_code: c1 }),
        register(u, { user_id: u, instance_id: 'dev', pairing_code: c2 }),
      ])
      expect(rs.map((r) => r.status)).toEqual([201, 201])
      const found = [(await resolve(u, c1)).status, (await resolve(u, c2)).status]
      expect(found.filter((s) => s === 200)).toHaveLength(1)
    }
  })
})
