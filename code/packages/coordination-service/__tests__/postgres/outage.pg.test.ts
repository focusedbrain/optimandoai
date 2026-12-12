/**
 * PostgreSQL stopped under a running relay (B4: no silent failure; a database failure never ends
 * the relay process).
 *
 * The relay runs on a PostgreSQL of its own: a second container of the pinned test image, started
 * here, its data in the container (kept across stop and start). The shared test PostgreSQL is
 * never stopped. While the database is down, every request that needs the store is answered
 * 503 "Storage unavailable", /health is 503, WebSocket frames are contained and logged, and the
 * process keeps running. When the database is back the relay serves again without a restart.
 * A relay started while the database is down waits for it (startWhenDatabaseReady).
 *
 * Runs inside scripts/relay-pg-testdb.cjs (it passes the image and the container CLI).
 */
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo, Socket } from 'node:net'
import { createServer } from '../../src/server.js'
import type { CoordinationConfig } from '../../src/config.js'
import { createServerWhenDatabaseReady } from '../../src/startWhenDatabaseReady.js'
import { adminConnection, adminPassword, createTestDatabase, pgTestAvailable, withClient, type TestDatabase } from './pgTestDb'
import { routingKeysForTests } from '../routingKeysForTests.js'
import {
  connect,
  crossHandshake,
  get,
  post,
  postCapsule,
  registerHandshake,
  hsId,
  uid,
  token,
  v4Capsule,
  type Relay,
} from '../contract/harness'

const CLI = process.env.RELAY_TEST_CONTAINER_CLI ?? 'podman'
const IMAGE = process.env.RELAY_TEST_PG_IMAGE ?? ''
const NAME = 'wrdesk-relay-pg-outage'
const PORT = Number(process.env.RELAY_TEST_PG_OUTAGE_PORT ?? 55434)
const available = pgTestAvailable() && IMAGE !== ''

function cli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(CLI, args, { encoding: 'utf8' })
  if (r.error) throw r.error
  return r
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** The database answers on its published port (after the image's initdb restart on first start). */
async function waitForDatabase(timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      await withClient(adminConnection('postgres', PORT), (c) => c.query('SELECT 1'))
      return
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`${NAME} did not answer: ${(err as Error).message}`)
      await sleep(500)
    }
  }
}

function stopDatabase(): void {
  const r = cli(['stop', '-t', '5', NAME])
  if (r.status !== 0) throw new Error(`stopping ${NAME} failed: ${r.stderr}`)
}

async function startDatabase(): Promise<void> {
  const r = cli(['start', NAME])
  if (r.status !== 0) throw new Error(`starting ${NAME} failed: ${r.stderr}`)
  await waitForDatabase()
}

async function waitFor(pred: () => Promise<boolean> | boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(250)
  }
}

describe.skipIf(!available)('PostgreSQL stopped under a running relay', () => {
  let stateDir = ''
  let db: TestDatabase
  let config: CoordinationConfig
  let created: Awaited<ReturnType<typeof createServer>> | undefined
  let port = 0
  const sockets = new Set<Socket>()
  const relay = { port: () => port } as unknown as Relay
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)

  beforeAll(async () => {
    process.on('unhandledRejection', onUnhandled)
    cli(['rm', '-f', NAME])
    stateDir = mkdtempSync(join(tmpdir(), 'relay-pg-outage-'))
    const envFile = join(stateDir, 'container.env')
    writeFileSync(envFile, `POSTGRES_PASSWORD=${adminPassword()}\n`, { mode: 0o600 })
    try {
      const r = cli([
        'run', '-d', '--name', NAME,
        '-p', `127.0.0.1:${PORT}:5432`,
        '--env-file', envFile,
        IMAGE,
        'postgres', '-c', 'fsync=off', '-c', 'synchronous_commit=off',
      ])
      if (r.status !== 0) throw new Error(`starting ${NAME} failed: ${r.stderr}`)
    } finally {
      rmSync(envFile, { force: true })
    }
    await waitForDatabase()
    db = await createTestDatabase({ port: PORT })
    config = {
      pg: db.app,
      pg_replicas_expected: 0,
      backup_repository_configured: false,
      port: 0,
      host: '127.0.0.1',
      tls_cert_path: null,
      tls_key_path: null,
      oidc_issuer: 'https://auth.contract.invalid/realms/wrdesk',
      oidc_jwks_url: 'http://127.0.0.1:9/certs',
      oidc_audience: null,
      capsule_retention_days: 7,
      ws_heartbeat_interval: 60_000,
      max_connections: 100,
      session_ttl_seconds: 86_400,
      routing_keys: routingKeysForTests(),
    } as unknown as CoordinationConfig
    created = await createServer(config)
    created.server.on('connection', (s: Socket) => {
      sockets.add(s)
      s.on('close', () => sockets.delete(s))
    })
    await new Promise<void>((r) => created!.server.listen(0, '127.0.0.1', () => r()))
    port = (created.server.address() as AddressInfo).port
  }, 180_000)

  afterAll(async () => {
    process.off('unhandledRejection', onUnhandled)
    if (created) {
      for (const s of sockets) s.destroy()
      await new Promise<void>((r) => created!.server.close(() => r()))
      await created.relay.store.close().catch(() => undefined)
    }
    cli(['rm', '-f', NAME])
    if (stateDir) rmSync(stateDir, { recursive: true, force: true })
  }, 60_000)

  test('down: 503 on every store path, WebSocket frames contained and logged; back: serves again without a restart', async () => {
    const errors = vi.spyOn(console, 'error')
    try {
      // Serving: a handshake, a live recipient, a capsule delivered.
      const h = await crossHandshake(relay)
      const b = await connect(relay, { token: token(h.acceptor) })
      await b.waitForHello()
      expect((await get(relay, '/health')).status).toBe(200)
      expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
      await b.waitForCount('capsule', 1)

      stopDatabase()

      const health = await get(relay, '/health')
      expect(health.status).toBe(503)
      expect(health.json.storage_ok).toBe(false)
      const unavailable = { error: 'Storage unavailable' }
      const capsule = await postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'context_sync'))
      expect([capsule.status, capsule.json]).toEqual([503, unavailable])
      const ini = uid('ini')
      const reg = await registerHandshake(relay, ini, { id: hsId(), initiator: ini, acceptor: uid('acc') })
      expect(reg.status).toBe(503)
      const flush = await post(relay, '/beap/flush-queued', token(h.acceptor))
      expect([flush.status, flush.json]).toEqual([503, unavailable])

      // WebSocket: an ack frame and a new connection's queue drain fail in the store; both are
      // contained and logged, and the sockets stay open.
      b.ack(['00000000-0000-4000-8000-000000000000'])
      const a = await connect(relay, { token: token(h.initiator) })
      await a.waitForHello()
      const where = () =>
        errors.mock.calls.filter((c) => c[0] === '[Coordination] CONTAINED_FAILURE').map((c) => (c[1] as { where: string }).where)
      await waitFor(() => where().includes('ws_ack') && where().includes('ws_connect_drain'), 30_000, 'contained failures logged')
      expect(b.ws.readyState).toBe(b.ws.OPEN)
      expect(a.ws.readyState).toBe(a.ws.OPEN)

      // Still the same process, still answering.
      expect((await get(relay, '/health')).status).toBe(503)

      await startDatabase()

      await waitFor(async () => (await get(relay, '/health')).status === 200, 60_000, '/health 200 after the database came back')
      expect((await postCapsule(relay, token(h.initiator), v4Capsule(h.id, 'context_sync'))).status).toBe(200)
      await b.waitForCount('capsule', 2)
      expect((await post(relay, '/beap/flush-queued', token(h.acceptor))).status).toBe(200)
      await a.close()
      await b.close()
      expect(unhandled).toEqual([])
    } finally {
      errors.mockRestore()
    }
  }, 240_000)

  test('a relay started while the database is down waits for it, logging each attempt, then serves', async () => {
    stopDatabase()
    const lines: string[] = []
    let done = false
    const starting = createServerWhenDatabaseReady(config, { delaysMs: [250], log: (l) => lines.push(l) }).finally(() => {
      done = true
    })
    await waitFor(() => lines.length >= 2, 60_000, 'two logged start attempts')
    expect(done).toBe(false)
    expect(lines[0]).toMatch(/database not ready \(attempt 1\): the relay database is not reachable \(relay_app@127\.0\.0\.1:\d+\/relay_t_/)
    expect(lines.join('\n')).not.toContain(adminPassword())

    await startDatabase()
    const second = await starting
    try {
      expect(lines[lines.length - 1]).toMatch(/database ready after \d+ attempts/)
      await new Promise<void>((r) => second.server.listen(0, '127.0.0.1', () => r()))
      const p = (second.server.address() as AddressInfo).port
      expect((await get({ port: () => p } as unknown as Relay, '/health')).status).toBe(200)
    } finally {
      await new Promise<void>((r) => second.server.close(() => r()))
      await second.relay.store.close().catch(() => undefined)
    }
    expect(unhandled).toEqual([])
  }, 240_000)
})
