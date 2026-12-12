/**
 * Contract: GET /health, unknown routes, methods, and the authentication gate shared by all
 * authenticated routes.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { startRelay, request, get, post, token, uid, type Relay } from './harness'

let relay: Relay
beforeAll(async () => {
  relay = await startRelay()
})
afterAll(async () => {
  await relay.dispose()
})

describe('GET /health', () => {
  test('200 with the documented fields when the relay can serve', async () => {
    const r = await get(relay, '/health')
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toBe('application/json')
    const b = r.json
    expect(b.status).toBe('ok')
    expect(typeof b.connected_clients).toBe('number')
    expect(typeof b.pending_capsules).toBe('number')
    expect(typeof b.uptime).toBe('number')
    expect(b.storage_ok).toBe(true)
    expect(typeof b.storage_encrypted).toBe('boolean')
    expect(b.jwks_ok).toBe(true)
    expect(b.event_loop_ok).toBe(true)
    expect(typeof b.build.commit).toBe('string')
    expect(typeof b.build.built_at).toBe('string')
    expect(b.host_ai_p2p_signaling).toEqual({
      supported: true,
      schema_version: 1,
      ws_path: '/beap/ws',
      signal_path: '/beap/p2p-signal',
    })
  })

  test('needs no token and ignores a query string', async () => {
    const r = await request(relay, 'GET', '/health?x=1', { authorization: 'Bearer garbage' })
    expect(r.status).toBe(200)
    expect(r.json.status).toBe('ok')
  })

  test('only GET: POST /health → 404', async () => {
    const r = await post(relay, '/health', undefined, {})
    expect(r.status).toBe(404)
    expect(r.json).toEqual({ error: 'Not found' })
  })
})

describe('unknown routes and methods', () => {
  test.each([
    ['GET', '/'],
    ['GET', '/beap/capsule'],
    ['GET', '/beap/register-handshake'],
    ['PUT', '/beap/capsule'],
    ['DELETE', '/beap/capsule'],
    ['POST', '/beap/handshake-health-peer'],
    ['GET', '/beap/flush-queued'],
    ['POST', '/api/coordination/resolve-pairing-code'],
    ['GET', '/api/coordination/register-pairing-code'],
    ['GET', '/beap/p2p-signal'],
    ['POST', '/beap/unknown'],
    ['GET', '/beap/ws'],
  ])('%s %s → 404 {error:"Not found"} (with or without token)', async (method, path) => {
    const anon = await request(relay, method, path)
    expect(anon.status).toBe(404)
    expect(anon.json).toEqual({ error: 'Not found' })
    const authed = await request(relay, method, path, { token: token(uid()) })
    expect(authed.status).toBe(404)
    expect(authed.json).toEqual({ error: 'Not found' })
  })
})

describe('authentication gate', () => {
  const routes: Array<[string, string]> = [
    ['POST', '/beap/system-event'],
    ['POST', '/beap/register-handshake'],
    ['POST', '/beap/handshake-health-report'],
    ['GET', '/beap/handshake-health-peer?handshake_id=h&device_id=d'],
    ['POST', '/beap/flush-queued'],
    ['POST', '/api/coordination/register-pairing-code'],
    ['GET', '/api/coordination/resolve-pairing-code?code=123456'],
    ['POST', '/beap/p2p-signal'],
    ['POST', '/beap/capsule'],
  ]
  const badAuth: Array<[string, string | undefined]> = [
    ['no header', undefined],
    ['not Bearer', 'Basic dXNlcjpwYXNz'],
    ['empty Bearer', 'Bearer '],
    ['not a valid token', 'Bearer not-a-jwt'],
    ['lowercase scheme', `bearer ${'test-x-pro'}`],
  ]
  for (const [method, path] of routes) {
    for (const [label, authorization] of badAuth) {
      test(`${method} ${path.split('?')[0]} — ${label} → 401 {error:"Unauthorized"}`, async () => {
        const r = await request(relay, method, path, {
          ...(authorization !== undefined ? { authorization } : {}),
          body: method === 'POST' ? '{}' : undefined,
        })
        expect(r.status).toBe(401)
        expect(r.json).toEqual({ error: 'Unauthorized' })
      })
    }
  }

  test('a token is checked before the body is read (401 even for an oversized or invalid body)', async () => {
    const r = await request(relay, 'POST', '/beap/capsule', { body: 'x'.repeat(200_000), contentType: 'text/plain' })
    expect(r.status).toBe(401)
  })
})
