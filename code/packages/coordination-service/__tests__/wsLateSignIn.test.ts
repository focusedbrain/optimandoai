/** The token check answers after the socket has closed, or later than its time limit: nothing is registered. */
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { AddressInfo } from 'node:net'
import { createServer } from '../src/server.js'
import { createRelayTestDb } from './relayTestDb'
import { routingKeysForTests } from './routingKeysForTests'
import { connect, get, sleep, type Relay } from './contract/harness'

let created: any, db: any, relay: Relay
beforeAll(async () => {
  db = await createRelayTestDb()
  created = await createServer({ pg: db.pg, host: '127.0.0.1', port: 0, tls_cert_path: null, tls_key_path: null, oidc_issuer: 'https://x.invalid', oidc_jwks_url: 'http://127.0.0.1:9/c', oidc_audience: null, capsule_retention_days: 7, ws_heartbeat_interval: 60000, max_connections: 10, session_ttl_seconds: 86400, routing_keys: routingKeysForTests(), ws_limits: { signInTimeoutMs: 300 } } as any)
  created.relay.auth.validateOidcToken = async (t: string) => { await sleep(Number(t)); return { userId: `u${t}`, iss: 'i', emailRoutes: [], emailVerified: true, tier: 'pro' } }
  await new Promise<void>((r) => created.server.listen(0, '127.0.0.1', r))
  relay = { port: () => (created.server.address() as AddressInfo).port } as any
})
afterAll(async () => { created.server.closeAllConnections(); created.server.close(); await created.relay.store.close(); await db.dispose() })
const count = async () => (await get(relay, '/health')).json.connected_clients

test('client gone during the check: nothing is registered', async () => {
  const c = await connect(relay, { token: '200' }); c.ws.terminate(); await sleep(400); expect(await count()).toBe(0)
})
test('check slower than its limit: closed with 1013, the late answer registers nothing', async () => {
  const c = await connect(relay, { token: '700' }); expect((await c.closed).code).toBe(1013); await sleep(700); expect(await count()).toBe(0)
})
test('check within its limit: signed in', async () => {
  const c = await connect(relay, { token: '100' }); await sleep(300); expect(await count()).toBe(1); await c.close()
})
