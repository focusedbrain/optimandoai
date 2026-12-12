/**
 * Contract suite harness: a real relay, driven only from outside (HTTP + WebSocket), the way the
 * desktop app and the scripts drive it. Nothing here reads or writes the relay's store; the store
 * is chosen in storeBackend.ts.
 *
 * Identities use the relay's test mode: token `test-<user>-<tier>` → sub <user>, email
 * <user>@test.com, the given tier. User ids therefore never contain '-'.
 */
import http from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { randomBytes, randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { createServer } from '../../src/server.js'
import type { CoordinationConfig } from '../../src/config.js'
import { createContractStore, type ContractStore } from './storeBackend.js'
import { toV4Wire } from '../../../ingestion-core/test-fixtures/handshakeV4Wire'
import { syntheticQBeapV3 } from '../../../ingestion-core/test-fixtures/beapV3Wire'
import { routingKeysForTests } from '../routingKeysForTests.js'

process.env.COORD_TEST_MODE = '1'

// ── relay lifecycle ──────────────────────────────────────────────────────────

export interface RelayOptions {
  maxConnections?: number
  heartbeatMs?: number
}

export interface Relay {
  readonly store: ContractStore['name']
  port(): number
  /** Stop listening, drop every connection, close the store (relay down). */
  stop(): Promise<void>
  /** Start again on the same store (relay back up). */
  restart(): Promise<void>
  dispose(): Promise<void>
}

export async function startRelay(opts: RelayOptions = {}): Promise<Relay> {
  const store = await createContractStore()
  const config = {
    port: 0,
    host: '127.0.0.1',
    tls_cert_path: null,
    tls_key_path: null,
    oidc_issuer: 'https://auth.contract.invalid/realms/wrdesk',
    // Unreachable on purpose: a token that is not a test token fails fast with 401.
    oidc_jwks_url: 'http://127.0.0.1:9/certs',
    oidc_audience: null,
    capsule_retention_days: 7,
    ws_heartbeat_interval: opts.heartbeatMs ?? 60_000,
    max_connections: opts.maxConnections ?? 10_000,
    session_ttl_seconds: 86_400,
    handshake_ttl_seconds: 604_800,
    routing_keys: routingKeysForTests(),
    ...store.config,
  } as unknown as CoordinationConfig

  let current: Awaited<ReturnType<typeof createServer>> | undefined
  let sockets = new Set<Socket>()
  let boundPort = 0

  const boot = async (port: number): Promise<void> => {
    const created = await createServer(config)
    sockets = new Set<Socket>()
    created.server.on('connection', (s: Socket) => {
      sockets.add(s)
      s.on('close', () => sockets.delete(s))
    })
    await new Promise<void>((resolve, reject) => {
      created.server.once('error', reject)
      created.server.listen(port, '127.0.0.1', () => {
        created.server.removeListener('error', reject)
        resolve()
      })
    })
    boundPort = (created.server.address() as AddressInfo).port
    current = created
  }

  const stop = async (): Promise<void> => {
    const c = current
    current = undefined
    if (!c) return
    for (const s of sockets) s.destroy()
    await new Promise<void>((resolve) => c.server.close(() => resolve()))
    await Promise.resolve(c.relay.store.close())
  }

  await boot(0)
  return {
    store: store.name,
    port: () => boundPort,
    stop,
    restart: () => boot(boundPort),
    dispose: async () => {
      await stop()
      await store.dispose()
    },
  }
}

// ── identities and ids ───────────────────────────────────────────────────────

export type Tier = 'free' | 'pro' | 'publisher' | 'enterprise'

/** A fresh user id (letters and digits only). */
export function uid(prefix = 'u'): string {
  return `${prefix}${randomBytes(5).toString('hex')}`
}

export function token(user: string, tier: Tier = 'pro'): string {
  return `test-${user}-${tier}`
}

export function hsId(): string {
  return `hs-${randomUUID()}`
}

export function devId(prefix = 'dev'): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`
}

export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const ISO_MS_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

// ── HTTP ─────────────────────────────────────────────────────────────────────

export interface HttpResult {
  status: number
  headers: http.IncomingHttpHeaders
  text: string
  /** Parsed JSON body, or undefined when the body is not JSON. */
  json: any
}

export interface HttpOptions {
  token?: string
  /** Raw Authorization header (overrides token). */
  authorization?: string
  body?: string | object
  contentType?: string | null
}

export function request(relay: Relay, method: string, path: string, opts: HttpOptions = {}): Promise<HttpResult> {
  const body = opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)
  const headers: Record<string, string | number> = {}
  if (body !== undefined) headers['Content-Length'] = Buffer.byteLength(body)
  const ct = opts.contentType === undefined ? (body !== undefined ? 'application/json' : null) : opts.contentType
  if (ct) headers['Content-Type'] = ct
  if (opts.authorization !== undefined) headers.Authorization = opts.authorization
  else if (opts.token) headers.Authorization = `Bearer ${opts.token}`
  return new Promise((resolve, reject) => {
    // agent: false — one connection per request, so a relay restart never meets a pooled socket.
    const req = http.request({ host: '127.0.0.1', port: relay.port(), method, path, headers, timeout: 15_000, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json: unknown
        try {
          json = text ? JSON.parse(text) : undefined
        } catch {
          json = undefined
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy()
      reject(new Error(`timeout ${method} ${path}`))
    })
    if (body !== undefined) req.write(body)
    req.end()
  })
}

export const post = (relay: Relay, path: string, tok: string | undefined, body?: string | object, contentType?: string | null) =>
  request(relay, 'POST', path, { token: tok, body, contentType })

export const get = (relay: Relay, path: string, tok?: string) => request(relay, 'GET', path, { token: tok })

// ── WebSocket ────────────────────────────────────────────────────────────────

export interface Client {
  readonly ws: WebSocket
  /**
   * Every JSON frame received, in order, except the session's `relay_hello` (S3.1), which is kept
   * in `hellos` so that the pinned frame sequences stay what clients see after it.
   */
  readonly frames: any[]
  /** `relay_hello` frames received, and the type of the very first frame of the session. */
  readonly hellos: any[]
  firstFrameType(): string | undefined
  waitForHello(timeoutMs?: number): Promise<any>
  /** Frames of one type, in order. */
  of(type: string): any[]
  /** Capsule ids received, in order (duplicates kept). */
  capsuleIds(): string[]
  waitFor(pred: (frame: any) => boolean, timeoutMs?: number): Promise<any>
  waitForCount(type: string, n: number, timeoutMs?: number): Promise<any[]>
  send(obj: unknown): void
  ack(ids: string[]): void
  close(): Promise<void>
  /** Resolves with the close code and reason once the socket is closed. */
  readonly closed: Promise<{ code: number; reason: string }>
}

export interface ConnectOptions {
  token?: string
  deviceId?: string
  /**
   * Where the token goes: the Authorization header (default; the only place the relay accepts,
   * decision D-B), or a query parameter (refused; used to pin the refusal).
   */
  tokenIn?: 'token' | 'access_token' | 'header'
}

export function wsUrl(relay: Relay, params: Record<string, string> = {}): string {
  const q = new URLSearchParams(params).toString()
  return `ws://127.0.0.1:${relay.port()}/beap/ws${q ? `?${q}` : ''}`
}

/** Open a socket and resolve on `open` (the relay authenticates after the upgrade). */
export function connect(relay: Relay, opts: ConnectOptions = {}): Promise<Client> {
  const params: Record<string, string> = {}
  const where = opts.tokenIn ?? 'header'
  if (opts.token && where !== 'header') params[where] = opts.token
  if (opts.deviceId !== undefined) params.device_id = opts.deviceId
  const ws = new WebSocket(wsUrl(relay, params), {
    headers: opts.token && where === 'header' ? { Authorization: `Bearer ${opts.token}` } : undefined,
  })
  const frames: any[] = []
  const hellos: any[] = []
  let firstType: string | undefined
  const waiters: Array<() => void> = []
  ws.on('message', (data: Buffer) => {
    let frame: any
    try {
      frame = JSON.parse(data.toString('utf8'))
    } catch {
      frame = { type: '(non-json)', raw: data.toString('utf8') }
    }
    if (firstType === undefined) firstType = String(frame?.type)
    if (frame?.type === 'relay_hello') hellos.push(frame)
    else frames.push(frame)
    for (const w of [...waiters]) w()
  })
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on('close', (code: number, reason: Buffer) => {
      resolve({ code, reason: reason.toString('utf8') })
      for (const w of [...waiters]) w()
    })
  })
  const waitUntil = <T>(check: () => T | undefined, timeoutMs: number, what: string): Promise<T> =>
    new Promise((resolve, reject) => {
      const first = check()
      if (first !== undefined) return resolve(first)
      const t = setTimeout(() => {
        waiters.splice(waiters.indexOf(fn), 1)
        reject(new Error(`timeout waiting for ${what}; frames: ${JSON.stringify(frames.map((f) => f.type))}`))
      }, timeoutMs)
      const fn = () => {
        const v = check()
        if (v !== undefined) {
          clearTimeout(t)
          waiters.splice(waiters.indexOf(fn), 1)
          resolve(v)
        }
      }
      waiters.push(fn)
    })
  const client: Client = {
    ws,
    frames,
    hellos,
    firstFrameType: () => firstType,
    waitForHello: (timeoutMs = 5000) => waitUntil(() => hellos[0], timeoutMs, 'relay_hello'),
    of: (type) => frames.filter((f) => f?.type === type),
    capsuleIds: () => frames.filter((f) => f?.type === 'capsule').map((f) => f.id),
    waitFor: (pred, timeoutMs = 5000) => waitUntil(() => frames.find(pred), timeoutMs, 'frame'),
    waitForCount: (type, n, timeoutMs = 5000) =>
      waitUntil(
        () => {
          const l = frames.filter((f) => f?.type === type)
          return l.length >= n ? l : undefined
        },
        timeoutMs,
        `${n} ${type} frame(s)`,
      ),
    send: (obj) => ws.send(JSON.stringify(obj)),
    ack: (ids) => ws.send(JSON.stringify({ type: 'ack', ids })),
    close: async () => {
      if (ws.readyState === WebSocket.CLOSED) return
      ws.close()
      await closed
    },
    closed,
  }
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(client))
    ws.once('error', reject)
    ws.once('unexpected-response', (_req, res) => reject(new Error(`unexpected-response ${res.statusCode}`)))
  })
}

/**
 * Connect and wait until the relay has authenticated and registered the socket. The relay sends
 * nothing on connect when nothing is queued; a /health round trip after 'open' is the barrier
 * (authentication of a test token and registration happen before the relay answers it).
 */
export async function connectReady(relay: Relay, user: string, opts: Omit<ConnectOptions, 'token'> & { tier?: Tier } = {}): Promise<Client> {
  const c = await connect(relay, { ...opts, token: token(user, opts.tier ?? 'pro') })
  await get(relay, '/health')
  return c
}

export async function connectedCount(relay: Relay): Promise<number> {
  const r = await get(relay, '/health')
  return Number(r.json?.connected_clients ?? 0)
}

/** Wait until /health reports exactly n connected sockets. */
export async function waitConnected(relay: Relay, n: number, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs
  for (;;) {
    if ((await connectedCount(relay)) === n) return
    if (Date.now() > until) throw new Error(`connected_clients never reached ${n}`)
    await sleep(20)
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** Resolves when no further frame arrived for `quietMs`. */
export async function settle(quietMs = 150): Promise<void> {
  await sleep(quietMs)
}

// ── handshakes and capsules ──────────────────────────────────────────────────

export interface Handshake {
  id: string
  initiator: string
  acceptor: string
  initiatorDevice?: string
  acceptorDevice?: string
}

export async function registerHandshake(
  relay: Relay,
  caller: string,
  h: Handshake & { initiatorRole?: string; acceptorRole?: string; type?: string; tier?: Tier },
): Promise<HttpResult> {
  return post(relay, '/beap/register-handshake', token(caller, h.tier ?? 'pro'), {
    handshake_id: h.id,
    initiator_user_id: h.initiator,
    acceptor_user_id: h.acceptor,
    initiator_email: `${h.initiator}@test.com`,
    acceptor_email: `${h.acceptor}@test.com`,
    ...(h.initiatorDevice ? { initiator_device_id: h.initiatorDevice } : {}),
    ...(h.acceptorDevice ? { acceptor_device_id: h.acceptorDevice } : {}),
    ...(h.initiatorRole ? { initiator_device_role: h.initiatorRole } : {}),
    ...(h.acceptorRole ? { acceptor_device_role: h.acceptorRole } : {}),
    ...(h.type ? { handshake_type: h.type } : {}),
  })
}

/** Two users, one handshake between them, registered by the initiator. */
export async function crossHandshake(relay: Relay, opts: { tier?: Tier; withDevices?: boolean } = {}): Promise<Handshake> {
  const h: Handshake = {
    id: hsId(),
    initiator: uid('ini'),
    acceptor: uid('acc'),
    ...(opts.withDevices ? { initiatorDevice: devId('di'), acceptorDevice: devId('da') } : {}),
  }
  const r = await registerHandshake(relay, h.initiator, { ...h, tier: opts.tier })
  if (r.status !== 200) throw new Error(`register-handshake ${r.status} ${r.text}`)
  return h
}

/** One user, two devices (internal / same-principal handshake). */
export async function internalHandshake(
  relay: Relay,
  opts: { tier?: Tier; initiatorRole?: string; acceptorRole?: string } = {},
): Promise<Handshake> {
  const user = uid('own')
  const h: Handshake = { id: hsId(), initiator: user, acceptor: user, initiatorDevice: devId('dh'), acceptorDevice: devId('ds') }
  const r = await registerHandshake(relay, user, { ...h, type: 'internal', ...opts })
  if (r.status !== 200) throw new Error(`register-handshake ${r.status} ${r.text}`)
  return h
}

/** A structurally valid handshake v4 wire (accept by default). */
export function v4Capsule(
  handshakeId: string,
  type: 'accept' | 'context_sync' | 'refresh' | 'revoke' | 'initiate' = 'accept',
  core: Record<string, unknown> = {},
): Record<string, unknown> {
  const wire = toV4Wire({
    capsule_type: type,
    handshake_id: handshakeId,
    sender_id: 'sender',
    timestamp: new Date().toISOString(),
    seq: 1,
  }) as { core: Record<string, unknown> }
  Object.assign(wire.core, core)
  return wire
}

/** A synthetic qBEAP v3 message package addressed to a handshake. */
export function messagePackage(handshakeId: string, purpose: 'message' | 'sandbox_clone' = 'message'): Record<string, unknown> {
  return syntheticQBeapV3(handshakeId, purpose)
}

/** POST /beap/capsule with a JSON object (serialised once; the exact bytes are returned). */
export async function postCapsule(relay: Relay, tok: string, capsule: Record<string, unknown> | string): Promise<HttpResult & { sent: string }> {
  const sent = typeof capsule === 'string' ? capsule : JSON.stringify(capsule)
  const r = await post(relay, '/beap/capsule', tok, sent)
  return { ...r, sent }
}

/** A P2P signal body that passes wire validation. */
export function p2pSignal(h: Handshake, opts: { type?: string; from?: string; to?: string; extra?: Record<string, unknown>; ttlMs?: number } = {}): Record<string, unknown> {
  const now = Date.now()
  const ttl = opts.ttlMs ?? 60_000
  return {
    schema_version: 1,
    signal_type: opts.type ?? 'p2p_inference_offer',
    handshake_id: h.id,
    correlation_id: randomUUID(),
    session_id: randomUUID(),
    sender_device_id: opts.from ?? h.initiatorDevice ?? 'dev-sender',
    receiver_device_id: opts.to ?? h.acceptorDevice ?? 'dev-receiver',
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttl).toISOString(),
    sdp: 'v=0',
    ...(opts.extra ?? {}),
  }
}

/** An opaque sealed service-RPC envelope (Host AI over the relay), device to device. */
export function sealedRpc(h: Handshake, from = h.initiatorDevice, to = h.acceptorDevice): Record<string, unknown> {
  return {
    schema_version: 3,
    capsule_type: 'sealed_service_rpc',
    envelope_type: 'sealed_service_rpc',
    handshake_id: h.id,
    sender_device_id: from,
    receiver_device_id: to,
    message_id: randomBytes(16).toString('base64url'),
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
}
