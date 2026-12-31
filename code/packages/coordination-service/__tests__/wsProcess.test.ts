/**
 * WebSocket connections against the relay as its own process: invalid frames, message and connection
 * limits, sign-in, takeover, heartbeat, reconnect. After each group the process still runs, a valid
 * client connects, and a capsule is delivered and acknowledged.
 *
 * The process is started from a bundle of the current sources, so no build step is needed first.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import WebSocket from 'ws'
import { createRelayTestDb, type RelayTestDb } from './relayTestDb'
import { TEST_ROUTING_KEY } from './routingKeysForTests'
import { connect, connectReady, crossHandshake, devId, get, postCapsule, sleep, token, uid, v4Capsule, type Relay } from './contract/harness'

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-process-'))
const bundle = path.join(workDir, 'dist', 'relay.mjs')
beforeAll(async () => {
  // The relay looks for its migrations next to its dist folder.
  fs.cpSync(path.resolve(__dirname, '../migrations'), path.join(workDir, 'migrations'), { recursive: true })
  await build({
    entryPoints: [path.resolve(__dirname, '../src/index.ts')],
    bundle: true, platform: 'node', format: 'esm', outfile: bundle, logLevel: 'error',
    // pg and ws are CommonJS and need require().
    banner: { js: "import { createRequire as relayRequire } from 'node:module'; const require = relayRequire(import.meta.url);" },
    alias: { '@repo/ingestion-core': path.resolve(__dirname, '../../ingestion-core/src/index.ts') },
    external: ['bufferutil', 'utf-8-validate', 'pg-native'],
  })
}, 60_000)
afterAll(() => fs.rmSync(workDir, { recursive: true, force: true }))

interface Proc { relay: Relay; exit(): number | null; log(): string; stop(): Promise<void> }

const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)) }) })

async function startProcess(extra: Record<string, string> = {}): Promise<Proc> {
  const db: RelayTestDb = await createRelayTestDb()
  const port = await freePort()
  const jwksPort = await freePort()
  const keys = JSON.stringify({ active: 1, keys: { '1': TEST_ROUTING_KEY.toString('base64') } })
  const env: Record<string, string> = {
    COORD_TEST_MODE: '1', COORD_PORT: String(port), COORD_HOST: '127.0.0.1',
    COORD_PG_HOST: db.pg.host, COORD_PG_PORT: String(db.pg.port), COORD_PG_DATABASE: db.pg.database, COORD_PG_USER: db.pg.user, COORD_PG_SSLMODE: 'disable',
    // Never answers: a token that is not a test token stays "being checked".
    COORD_OIDC_JWKS_URL: `http://127.0.0.1:${jwksPort}/hang`,
    ...extra,
  }
  const dir = fs.mkdtempSync(path.join(workDir, 'run-'))
  fs.writeFileSync(path.join(dir, 'pw'), db.pg.password, { mode: 0o600 })
  fs.writeFileSync(path.join(dir, 'keys'), keys, { mode: 0o600 })
  const hang = http.createServer(() => {})
  await new Promise<void>((r) => hang.listen(jwksPort, '127.0.0.1', r))
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(COORD_|NODE_OPTIONS|NODE_ENV|VITEST)/.test(k)))
  const child = spawn(process.execPath, [bundle], {
    env: { ...clean, ELECTRON_RUN_AS_NODE: '1', ...env, COORD_PG_PASSWORD_FILE: path.join(dir, 'pw'), COORD_ROUTING_KEY_FILE: path.join(dir, 'keys') },
  })
  const stop = async (): Promise<void> => {
    child.kill('SIGKILL')
    hang.closeAllConnections()
    hang.close()
    await sleep(200)
    await db.dispose()
  }
  let out = ''
  let code: number | null = null
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d)); child.on('exit', (c) => (code = c ?? -1))
  const relay = { store: 'postgres', port: () => port } as unknown as Relay
  for (let i = 0; ; i++) {
    if (code !== null || i > 300) {
      await stop()
      throw new Error(`relay did not start: ${out}`)
    }
    try { if ((await get(relay, '/health')).status === 200) break } catch { /* not yet */ }
    await sleep(100)
  }
  return { relay, exit: () => code, log: () => out, stop }
}

/** A raw client: upgrades by hand, then sends any bytes; answers nothing. */
function raw(relay: Relay, o: { auth?: string; query?: string; withUpgrade?: Buffer } = {}): Promise<{ s: net.Socket; status: string; closedAt: () => number; got: () => Buffer; t0: number }> {
  return new Promise((resolve) => {
    let closed = 0; let got = Buffer.alloc(0); let done = false; const t0 = Date.now()
    const s = net.connect(relay.port(), '127.0.0.1', () => {
      const head = `GET /beap/ws${o.query ?? ''} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 13\r\n${o.auth ? `Authorization: Bearer ${o.auth}\r\n` : ''}\r\n`
      s.write(o.withUpgrade ? Buffer.concat([Buffer.from(head), o.withUpgrade]) : head)
    })
    const fin = () => { if (!done) { done = true; resolve({ s, status: got.toString('latin1').split('\r\n')[0], closedAt: () => closed, got: () => got, t0 }) } }
    s.on('error', () => {}); s.on('data', (d) => { got = Buffer.concat([got, d]); fin() }); s.on('close', () => { closed = Date.now(); fin() })
  })
}
const frame = (b0: number, len: number, body = Buffer.alloc(len)) => {
  const h = len < 126 ? Buffer.from([b0, 0x80 | len]) : len < 65536 ? Buffer.from([b0, 0xfe, len >> 8, len & 255]) : (() => { const x = Buffer.alloc(10); x[0] = b0; x[1] = 0xff; x.writeBigUInt64BE(BigInt(len), 2); return x })()
  return Buffer.concat([h, Buffer.alloc(4), body])
}
const BAD: Record<string, Buffer> = {
  'reserved opcode': frame(0x83, 0), 'reserved bit': frame(0xc1, 1), 'not masked': Buffer.from([0x81, 0x01, 0x41]),
  'invalid text': frame(0x81, 2, Buffer.from([0xc3, 0x28])), 'long control frame': frame(0x89, 200), 'bad close code': frame(0x88, 2, Buffer.from([0x00, 0x01])),
}
const until = async (f: () => boolean, ms: number) => { const e = Date.now() + ms; while (!f() && Date.now() < e) await sleep(25); return f() }

/** The process still runs, a valid client connects, a capsule is delivered and acknowledged. */
async function stillServes(p: Proc): Promise<void> {
  expect(p.exit()).toBeNull()
  const before = Number((await get(p.relay, '/health')).json.pending_capsules)
  const h = await crossHandshake(p.relay)
  const c = await connectReady(p.relay, h.acceptor)
  expect((await postCapsule(p.relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
  const f = await c.waitFor((x) => x.type === 'capsule')
  c.ack([f.id])
  const end = Date.now() + 3000
  let n = -1
  while (Date.now() < end && (n = Number((await get(p.relay, '/health')).json.pending_capsules)) !== before) await sleep(30)
  expect(n).toBe(before)
  await c.close()
}

describe('invalid frames', () => {
  // Nothing listens there: a token that is not a test token is refused at once.
  const REFUSES = { COORD_OIDC_JWKS_URL: 'http://127.0.0.1:9/certs' }
  const cases: Array<[string, () => { auth?: string; query?: string }, Record<string, string>?]> = [
    ['without token', () => ({})],
    ['with a refused token', () => ({ auth: 'not-a-token' }), REFUSES],
    ['with a token in the URL', () => ({ query: '?token=test-a-pro' })],
    ['during the token check', () => ({ auth: 'aaa.bbb.ccc' })],
    ['after login', () => ({ auth: token(uid()) })],
  ]
  for (const [name, opts, env] of cases) {
    test(name, async () => {
      const p = await startProcess(env)
      try {
        if (env) expect((await (await connect(p.relay, { token: 'not-a-token' })).closed).code).toBe(4001)
        for (const [kind, bytes] of Object.entries(BAD)) {
          const a = await raw(p.relay, opts()); expect(a.status, kind).toContain('101'); a.s.write(bytes)
          const b = await raw(p.relay, { ...opts(), withUpgrade: bytes })
          expect(await until(() => p.exit() !== null || (a.closedAt() > 0 && b.closedAt() > 0), 4000), kind).toBe(true)
          expect(p.exit(), `${kind}: ${p.log().slice(-600)}`).toBeNull()
        }
        await stillServes(p)
        const lines = p.log().split('\n').map((l) => l.trim()).filter((l) => l.includes('WS connection ended'))
        expect(lines).toEqual(['[Coordination] WS connection ended with an error'])
        expect(p.log()).not.toContain('aaa.bbb')
      } finally { await p.stop() }
    }, 60_000)
  }
})

describe('limits', () => {
  let p: Proc
  beforeAll(async () => { p = await startProcess() }, 60_000)
  afterAll(async () => { await p.stop() })

  test('message size: 1 MiB passes, one byte more is refused, before and after login', async () => {
    const MiB = 1024 * 1024
    for (const auth of [undefined, token(uid())]) {
      const over = await raw(p.relay, { auth }); over.s.write(frame(0x82, MiB + 1, Buffer.alloc(0)))
      expect(await until(() => over.closedAt() > 0, 3000)).toBe(true)
    }
    const h = await crossHandshake(p.relay)
    const c = await connectReady(p.relay, h.acceptor)
    // An acknowledgement of about 26,000 capsules, just under the limit, with a real one at the end.
    expect((await postCapsule(p.relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
    const f = await c.waitFor((x) => x.type === 'capsule')
    const ids = Array.from({ length: Math.floor((MiB - 100) / 39) - 1 }, () => randomUUID()).concat(f.id)
    const size = JSON.stringify({ type: 'ack', ids }).length
    expect(size).toBeLessThanOrEqual(MiB); expect(size).toBeGreaterThan(MiB - 200)
    c.ack(ids); await sleep(1500)
    expect(c.ws.readyState).toBe(WebSocket.OPEN)
    expect(Number((await get(p.relay, '/health')).json.pending_capsules)).toBe(0)
    c.ws.send(Buffer.alloc(MiB + 1)); expect((await c.closed).code).toBe(1009)
    await stillServes(p)
  }, 60_000)

  test('message in many parts, before and after login', async () => {
    const parts = Buffer.concat([frame(0x02, 1), ...Array.from({ length: 20_000 }, () => frame(0x00, 1))])
    for (const auth of [undefined, 'aaa.bbb.ccc', token(uid())]) {
      const a = await raw(p.relay, { auth }); a.s.write(parts)
      expect(await until(() => a.closedAt() > 0, 5000)).toBe(true)
    }
    await stillServes(p)
  }, 60_000)

  test('a refused socket ends after about two seconds although the client does not answer', async () => {
    for (const o of [{}, { query: '?token=x' }]) {
      const a = await raw(p.relay, o); expect(await until(() => a.closedAt() > 0, 5000)).toBe(true)
      expect(a.closedAt() - a.t0).toBeGreaterThan(1500); expect(a.closedAt() - a.t0).toBeLessThan(3500)
    }
    await stillServes(p)
  }, 60_000)

  test('many connections without login: own limit, signed-in clients unaffected, room again afterwards', async () => {
    const h = await crossHandshake(p.relay)
    const c = await connectReady(p.relay, h.acceptor)
    const all = await Promise.all(Array.from({ length: 300 }, () => raw(p.relay, { auth: 'aaa.bbb.ccc' })))
    const open = all.filter((a) => a.status.includes('101')); const refused = all.filter((a) => a.status.includes('503'))
    expect([open.length, refused.length]).toEqual([200, 100])
    // A signed-in client goes on working meanwhile.
    expect((await postCapsule(p.relay, token(h.initiator), v4Capsule(h.id))).status).toBe(200)
    c.ack([(await c.waitFor((x) => x.type === 'capsule')).id])
    // The token check never answers: every waiting socket ends after its time limit.
    expect(await until(() => open.every((a) => a.closedAt() > 0), 16_000)).toBe(true)
    const life = open.map((a) => a.closedAt() - a.t0)
    expect(Math.min(...life)).toBeGreaterThan(9_000); expect(Math.max(...life)).toBeLessThan(15_000)
    await stillServes(p); await c.close()
    expect(p.log().split('\n').filter((l) => /WS not accepted|WS sign-in/.test(l)).length).toBe(2)
  }, 60_000)
})

describe('normal use', () => {
  let p: Proc
  beforeAll(async () => { p = await startProcess({ COORD_WS_HEARTBEAT_INTERVAL: '1000' }) }, 60_000)
  afterAll(async () => { await p.stop() })
  const count = async () => Number((await get(p.relay, '/health')).json.connected_clients)

  test('login, takeover by the same device, reconnect', async () => {
    const u = uid(); const d = devId()
    const a = await connectReady(p.relay, u, { deviceId: d }); await a.waitForHello()
    const b = await connectReady(p.relay, u, { deviceId: d }); await b.waitForHello()
    await a.closed; expect(b.ws.readyState).toBe(WebSocket.OPEN); expect(await count()).toBe(1)
    b.ws.terminate(); await sleep(200); expect(await count()).toBe(0)
    const c = await connectReady(p.relay, u, { deviceId: d }); expect(await count()).toBe(1)
    await c.close(); await stillServes(p)
  }, 30_000)

  test('heartbeat: a client that answers stays connected', async () => {
    const c = await connectReady(p.relay, uid()); let pings = 0; c.ws.on('ping', () => pings++)
    await sleep(5000); expect(pings).toBeGreaterThanOrEqual(4); expect(c.ws.readyState).toBe(WebSocket.OPEN); await c.close()
  }, 30_000)
})
