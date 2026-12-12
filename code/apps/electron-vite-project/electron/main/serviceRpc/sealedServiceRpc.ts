/**
 * Sealed service RPC v3 (crypto design 3.5, step 11): the one envelope every relay
 * service flow uses (Host AI request/response/signal, ingestion poll, sandbox mail delivery).
 *
 * The relay capsule IS the signed envelope:
 *   capsule_type = envelope_type = "sealed_service_rpc", schema_version 3,
 *   handshake_id, sender_device_id, receiver_device_id,
 *   message_id (16 random bytes, base64url), expires_at (epoch ms), purpose,
 *   kem   WR-KEM/1 to the peer's pinned KEM set (handshakes.peer_kem_keys), context
 *         "service-rpc/3|hid|sender|receiver|message_id|expires_at|purpose", label "service-rpc",
 *   nonce, ct  AES-256-GCM, AAD = canonical JSON of the header (everything except ct and sig),
 *   sig_suite, sig_kid, sig  WR-SIG/1 by this side's handshake signer over the envelope minus sig
 *         (type "wr.service-rpc", version 3), so the signature covers the ciphertext.
 *
 * Receiver order (design 3.5): structure → handshake → sig_kid equals the pinned peer kid →
 * signature → expiry and clock skew → claim message_id in the persistent replay table
 * (service_rpc_replay, in the handshake ledger) → decapsulate and decrypt → inner type
 * must match the purpose.
 *
 * Both directions use only the v4 pinned keys: peer_kem_keys / peer_sig_kid / peer_sig_keys
 * for the peer, handshake_key_store seeds for this side. There is no other key source and no
 * fallback; every failure is a typed E_SEALED_RPC_* result.
 */

import { createCipheriv, randomBytes } from 'node:crypto'
import {
  SIG_SUITE,
  b64uDecode,
  b64uEncode,
  canonicalJsonBytes,
  decodeKemPublicKeys,
  decodeSignerPublicKeys,
  hybridVerifyBody,
  kemEncapsulate,
  type HybridSignatureJson,
  type KemBlockJson,
} from '@repo/wr-crypto'
import { SEALED_SERVICE_RPC_CAPSULE_TYPE } from '@repo/ingestion-core'
import { getHandshakeRecord } from '../handshake/db'
import type { HandshakeRecord } from '../handshake/types'
import { getHandshakePins } from '../handshake/peerKeyPins'
import {
  getHandshakeHybridPublicKeys,
  openItemForHandshake,
  signBodyForHandshake,
} from '../handshake/hybridKeyStore'

export { SEALED_SERVICE_RPC_CAPSULE_TYPE }
export const SEALED_SERVICE_RPC_ENVELOPE_TYPE = SEALED_SERVICE_RPC_CAPSULE_TYPE
export const SEALED_SERVICE_RPC_SCHEMA_VERSION = 3 as const
export const SERVICE_RPC_SIG_TYPE = 'wr.service-rpc'
export const SERVICE_RPC_KEM_LABEL = 'service-rpc'

/** Default lifetime of an envelope; flows may pass a shorter or longer ttlMs up to the maximum. */
export const SEALED_RPC_DEFAULT_TTL_MS = 10 * 60 * 1000
/** Upper bound for ttlMs (mail delivery waits in the relay queue while the host is offline). */
export const SEALED_RPC_MAX_TTL_MS = 24 * 60 * 60 * 1000
/** Accepted clock difference between the two devices. */
export const SEALED_RPC_CLOCK_SKEW_MS = 2 * 60 * 1000

const MESSAGE_ID_BYTES = 16
const MAX_ID_CHARS = 128

/** The flows that use this envelope. The receiver routes on it and checks the inner type against it. */
export const SERVICE_RPC_PURPOSES = [
  'host_ai_request',
  'host_ai_response',
  'host_ai_signal',
  'ingestion_poll_request',
  'ingestion_poll_result',
  'mail_delivery',
  'mail_delivery_ack',
] as const
export type ServiceRpcPurpose = (typeof SERVICE_RPC_PURPOSES)[number]

/** Inner plaintext `type` values allowed for each purpose (seal and open both enforce this). */
export const SERVICE_RPC_PURPOSE_INNER_TYPES: Readonly<Record<ServiceRpcPurpose, ReadonlySet<string>>> = {
  host_ai_request: new Set(['host_ai_inference_request_v1']),
  host_ai_response: new Set(['host_ai_inference_result_v1', 'host_ai_inference_error_v1']),
  host_ai_signal: new Set(['host_ai_p2p_signal_v1']),
  ingestion_poll_request: new Set(['ingestion_poll_request']),
  ingestion_poll_result: new Set(['ingestion_poll_result', 'ingestion_poll_error']),
  mail_delivery: new Set(['sandbox_email_delivery']),
  mail_delivery_ack: new Set(['sandbox_email_delivery_ack']),
}

export function isServiceRpcPurpose(v: unknown): v is ServiceRpcPurpose {
  return typeof v === 'string' && (SERVICE_RPC_PURPOSES as readonly string[]).includes(v)
}

export interface SealedServiceRpcHeader {
  capsule_type: typeof SEALED_SERVICE_RPC_CAPSULE_TYPE
  envelope_type: typeof SEALED_SERVICE_RPC_CAPSULE_TYPE
  schema_version: typeof SEALED_SERVICE_RPC_SCHEMA_VERSION
  handshake_id: string
  sender_device_id: string
  receiver_device_id: string
  message_id: string
  expires_at: number
  purpose: ServiceRpcPurpose
  kem: KemBlockJson
  nonce: string
  sig_suite: string
  sig_kid: string
}

/** The wire object: also the relay capsule body, unchanged. */
export interface SealedServiceRpcEnvelope extends SealedServiceRpcHeader {
  ct: string
  sig: HybridSignatureJson
}

const ENVELOPE_KEYS = [
  'capsule_type',
  'ct',
  'envelope_type',
  'expires_at',
  'handshake_id',
  'kem',
  'message_id',
  'nonce',
  'purpose',
  'receiver_device_id',
  'schema_version',
  'sender_device_id',
  'sig',
  'sig_kid',
  'sig_suite',
].join(',')

/** Typed failure codes. Every failure on this path is one of these. */
export const SealedRpcErrorCode = {
  MALFORMED: 'E_SEALED_RPC_MALFORMED',
  WRONG_RECEIVER: 'E_SEALED_RPC_WRONG_RECEIVER',
  NO_HANDSHAKE: 'E_SEALED_RPC_NO_HANDSHAKE',
  NO_PEER_KEYS: 'E_SEALED_RPC_NO_PEER_KEYS',
  NO_LOCAL_KEYS: 'E_SEALED_RPC_NO_LOCAL_KEYS',
  SIGNER_MISMATCH: 'E_SEALED_RPC_SIGNER_MISMATCH',
  BAD_SIGNATURE: 'E_SEALED_RPC_BAD_SIGNATURE',
  EXPIRED: 'E_SEALED_RPC_EXPIRED',
  NOT_YET_VALID: 'E_SEALED_RPC_NOT_YET_VALID',
  REPLAY: 'E_SEALED_RPC_REPLAY',
  REPLAY_STORE: 'E_SEALED_RPC_REPLAY_STORE_UNAVAILABLE',
  DECRYPT_FAILED: 'E_SEALED_RPC_DECRYPT_FAILED',
  PURPOSE_MISMATCH: 'E_SEALED_RPC_PURPOSE_MISMATCH',
  INVALID_INPUT: 'E_SEALED_RPC_INVALID_INPUT',
  SEAL_FAILED: 'E_SEALED_RPC_SEAL_FAILED',
  /** The handshake ledger on this device is not open (vault locked / signed out). */
  VAULT_LOCKED: 'E_SEALED_RPC_VAULT_LOCKED',
} as const
export type SealedRpcErrorCodeValue = (typeof SealedRpcErrorCode)[keyof typeof SealedRpcErrorCode]

export type SealedRpcFailure = { readonly ok: false; readonly code: SealedRpcErrorCodeValue; readonly message: string }

export interface SealServiceRpcInput {
  readonly handshake_id: string
  readonly sender_device_id: string
  readonly receiver_device_id: string
  readonly purpose: ServiceRpcPurpose
  readonly plaintextJson: string | Record<string, unknown> | object
  /** Envelope lifetime; default SEALED_RPC_DEFAULT_TTL_MS, at most SEALED_RPC_MAX_TTL_MS. */
  readonly ttlMs?: number
}

export type SealServiceRpcResult = { readonly ok: true; readonly envelope: SealedServiceRpcEnvelope } | SealedRpcFailure

export type OpenServiceRpcFailure = SealedRpcFailure & {
  readonly envelope?: SealedServiceRpcEnvelope
  readonly record?: HandshakeRecord
}

export type OpenServiceRpcResult =
  | {
      readonly ok: true
      readonly envelope: SealedServiceRpcEnvelope
      readonly record: HandshakeRecord
      readonly plaintextJson: string
      readonly inner: Record<string, unknown>
      readonly innerType: string
    }
  | OpenServiceRpcFailure

/** A capsule that passed every receiver check (what the dispatcher hands to a flow handler). */
export type OpenedServiceRpc = Extract<OpenServiceRpcResult, { ok: true }>

/**
 * What a flow handler reports back to the dispatcher. `ok: false` means the flow refused the
 * message after opening it; the dispatcher reports `code` to the sender (never a silent drop).
 */
export type ServiceRpcHandlerOutcome = { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string }

function fail(code: SealedRpcErrorCodeValue, message: string): SealedRpcFailure {
  return { ok: false, code, message }
}

function boundedId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_CHARS && v.trim() === v && !v.includes('|')
}

export function serviceRpcKemContext(h: {
  handshake_id: string
  sender_device_id: string
  receiver_device_id: string
  message_id: string
  expires_at: number
  purpose: string
}): string {
  return `service-rpc/3|${h.handshake_id}|${h.sender_device_id}|${h.receiver_device_id}|${h.message_id}|${h.expires_at}|${h.purpose}`
}

function headerOf(e: SealedServiceRpcEnvelope): SealedServiceRpcHeader {
  const { ct: _ct, sig: _sig, ...header } = e
  return header
}

function innerTypeOf(plaintextJson: string): { inner: Record<string, unknown>; type: string } | null {
  let o: unknown
  try {
    o = JSON.parse(plaintextJson)
  } catch {
    return null
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null
  const t = (o as Record<string, unknown>).type
  return typeof t === 'string' && t.trim() ? { inner: o as Record<string, unknown>, type: t.trim() } : null
}

// ── Persistent replay table (handshake ledger) ───────────────────────────────

const replaySchemaReady = new WeakSet<object>()

export function ensureServiceRpcReplaySchema(db: any): void {
  if (db && typeof db === 'object' && replaySchemaReady.has(db)) return
  db.exec(
    `CREATE TABLE IF NOT EXISTS service_rpc_replay (
       handshake_id TEXT NOT NULL,
       message_id TEXT NOT NULL,
       expires_at INTEGER NOT NULL,
       claimed_at INTEGER NOT NULL,
       PRIMARY KEY (handshake_id, message_id)
     );
     CREATE INDEX IF NOT EXISTS idx_service_rpc_replay_expires ON service_rpc_replay(expires_at);`,
  )
  if (db && typeof db === 'object') replaySchemaReady.add(db)
}

/**
 * Claim `message_id` once. Rows whose envelope can no longer be accepted (expires_at plus clock
 * skew in the past) are pruned on the way. Returns false when the id was already claimed.
 */
export function claimServiceRpcMessageId(db: any, handshakeId: string, messageId: string, expiresAt: number, now: number): boolean {
  ensureServiceRpcReplaySchema(db)
  db.prepare('DELETE FROM service_rpc_replay WHERE expires_at < ?').run(now - SEALED_RPC_CLOCK_SKEW_MS)
  const r = db
    .prepare('INSERT OR IGNORE INTO service_rpc_replay (handshake_id, message_id, expires_at, claimed_at) VALUES (?, ?, ?, ?)')
    .run(handshakeId, messageId, expiresAt, now)
  return Number(r?.changes ?? 0) === 1
}

// ── Structure ────────────────────────────────────────────────────────────────

/** True when the capsule declares itself a sealed service RPC (routing only; no validation). */
export function isSealedServiceRpcCapsule(capsule: unknown): boolean {
  return (
    !!capsule &&
    typeof capsule === 'object' &&
    (capsule as Record<string, unknown>).capsule_type === SEALED_SERVICE_RPC_CAPSULE_TYPE
  )
}

/**
 * Structural check of a received capsule: exact member set, types, lengths. No key or ledger
 * access. Returns the typed envelope or a MALFORMED failure.
 */
export function parseSealedServiceRpcEnvelope(
  raw: unknown,
): { ok: true; envelope: SealedServiceRpcEnvelope } | SealedRpcFailure {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(SealedRpcErrorCode.MALFORMED, 'envelope must be an object')
  const o = raw as Record<string, unknown>
  if (Object.keys(o).sort().join(',') !== ENVELOPE_KEYS) {
    return fail(SealedRpcErrorCode.MALFORMED, 'envelope members do not match sealed service RPC v3')
  }
  if (o.capsule_type !== SEALED_SERVICE_RPC_CAPSULE_TYPE || o.envelope_type !== SEALED_SERVICE_RPC_CAPSULE_TYPE) {
    return fail(SealedRpcErrorCode.MALFORMED, 'capsule_type and envelope_type must be sealed_service_rpc')
  }
  if (o.schema_version !== SEALED_SERVICE_RPC_SCHEMA_VERSION) {
    return fail(SealedRpcErrorCode.MALFORMED, `unsupported schema_version ${String(o.schema_version)}`)
  }
  if (!boundedId(o.handshake_id) || !boundedId(o.sender_device_id) || !boundedId(o.receiver_device_id)) {
    return fail(SealedRpcErrorCode.MALFORMED, 'handshake_id, sender_device_id and receiver_device_id must be bounded ids')
  }
  if (o.sender_device_id === o.receiver_device_id) {
    return fail(SealedRpcErrorCode.MALFORMED, 'sender and receiver device ids must differ')
  }
  try {
    b64uDecode(o.message_id, MESSAGE_ID_BYTES)
    b64uDecode(o.nonce, 12)
    b64uDecode(o.ct)
  } catch {
    return fail(SealedRpcErrorCode.MALFORMED, 'message_id, nonce or ct is not valid base64url')
  }
  if (typeof o.expires_at !== 'number' || !Number.isSafeInteger(o.expires_at) || o.expires_at <= 0) {
    return fail(SealedRpcErrorCode.MALFORMED, 'expires_at must be a positive safe integer (epoch ms)')
  }
  if (!isServiceRpcPurpose(o.purpose)) return fail(SealedRpcErrorCode.MALFORMED, 'unknown purpose')
  const kem = o.kem as Record<string, unknown> | null
  if (!kem || typeof kem !== 'object' || Array.isArray(kem) || Object.keys(kem).sort().join(',') !== 'ct,epk,rkid,suite') {
    return fail(SealedRpcErrorCode.MALFORMED, 'kem must be a WR-KEM/1 block')
  }
  if (typeof kem.suite !== 'string' || typeof kem.rkid !== 'string' || typeof kem.epk !== 'string' || typeof kem.ct !== 'string') {
    return fail(SealedRpcErrorCode.MALFORMED, 'kem members must be strings')
  }
  if (o.sig_suite !== SIG_SUITE || typeof o.sig_kid !== 'string' || !o.sig_kid || o.sig_kid.length > MAX_ID_CHARS) {
    return fail(SealedRpcErrorCode.MALFORMED, 'sig_suite / sig_kid invalid')
  }
  const sig = o.sig as Record<string, unknown> | null
  if (!sig || typeof sig !== 'object' || Array.isArray(sig)) return fail(SealedRpcErrorCode.MALFORMED, 'sig must be an object')
  return { ok: true, envelope: o as unknown as SealedServiceRpcEnvelope }
}

// ── Seal ─────────────────────────────────────────────────────────────────────

/**
 * Seal `plaintextJson` for the peer of `handshake_id`: WR-KEM/1 to the pinned peer KEM set,
 * AES-256-GCM over the canonical header, WR-SIG/1 with this side's handshake signer.
 */
export function sealServiceRpc(db: any, input: SealServiceRpcInput, now: number = Date.now()): SealServiceRpcResult {
  if (!db) return fail(SealedRpcErrorCode.VAULT_LOCKED, 'vault locked: the handshake ledger is not open')
  const hid = typeof input.handshake_id === 'string' ? input.handshake_id.trim() : ''
  const sender = typeof input.sender_device_id === 'string' ? input.sender_device_id.trim() : ''
  const receiver = typeof input.receiver_device_id === 'string' ? input.receiver_device_id.trim() : ''
  if (!boundedId(hid) || !boundedId(sender) || !boundedId(receiver) || sender === receiver) {
    return fail(SealedRpcErrorCode.INVALID_INPUT, 'handshake id and two distinct device ids are required')
  }
  if (!isServiceRpcPurpose(input.purpose)) return fail(SealedRpcErrorCode.INVALID_INPUT, 'unknown purpose')
  const ttl = input.ttlMs ?? SEALED_RPC_DEFAULT_TTL_MS
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > SEALED_RPC_MAX_TTL_MS) {
    return fail(SealedRpcErrorCode.INVALID_INPUT, `ttlMs must be in (0, ${SEALED_RPC_MAX_TTL_MS}]`)
  }

  const plaintextJson = typeof input.plaintextJson === 'string' ? input.plaintextJson : JSON.stringify(input.plaintextJson)
  const inner = innerTypeOf(plaintextJson)
  if (!inner || !SERVICE_RPC_PURPOSE_INNER_TYPES[input.purpose].has(inner.type)) {
    return fail(SealedRpcErrorCode.PURPOSE_MISMATCH, `inner type does not match purpose ${input.purpose}`)
  }

  let pins: ReturnType<typeof getHandshakePins>
  try {
    pins = getHandshakePins(db, hid)
  } catch (e: any) {
    return fail(SealedRpcErrorCode.NO_HANDSHAKE, `handshake ledger unavailable: ${e?.message ?? e}`)
  }
  if (!pins) return fail(SealedRpcErrorCode.NO_HANDSHAKE, 'handshake not found')
  if (!pins.peer_kem_keys) return fail(SealedRpcErrorCode.NO_PEER_KEYS, 'no pinned peer KEM keys on this handshake')

  let localSigKid: string
  try {
    const local = getHandshakeHybridPublicKeys(db, hid)
    if (!local) return fail(SealedRpcErrorCode.NO_LOCAL_KEYS, 'no local signing keys for this handshake')
    localSigKid = local.sig_kid
  } catch (e: any) {
    return fail(SealedRpcErrorCode.NO_LOCAL_KEYS, `local keys unavailable: ${e?.message ?? e}`)
  }

  try {
    const routing = {
      handshake_id: hid,
      sender_device_id: sender,
      receiver_device_id: receiver,
      message_id: b64uEncode(new Uint8Array(randomBytes(MESSAGE_ID_BYTES))),
      expires_at: Math.floor(now + ttl),
      purpose: input.purpose,
    }
    const { block, schedule } = kemEncapsulate(decodeKemPublicKeys(pins.peer_kem_keys), serviceRpcKemContext(routing))
    const nonce = randomBytes(12)
    const header: SealedServiceRpcHeader = {
      capsule_type: SEALED_SERVICE_RPC_CAPSULE_TYPE,
      envelope_type: SEALED_SERVICE_RPC_CAPSULE_TYPE,
      schema_version: SEALED_SERVICE_RPC_SCHEMA_VERSION,
      ...routing,
      kem: block,
      nonce: b64uEncode(new Uint8Array(nonce)),
      sig_suite: SIG_SUITE,
      sig_kid: localSigKid,
    }
    const cipher = createCipheriv('aes-256-gcm', schedule.key(SERVICE_RPC_KEM_LABEL), nonce, { authTagLength: 16 })
    cipher.setAAD(canonicalJsonBytes(header as any))
    const ct = Buffer.concat([cipher.update(Buffer.from(plaintextJson, 'utf8')), cipher.final(), cipher.getAuthTag()])
    const body = { ...header, ct: b64uEncode(new Uint8Array(ct)) }
    const sig = signBodyForHandshake(db, hid, SERVICE_RPC_SIG_TYPE, SEALED_SERVICE_RPC_SCHEMA_VERSION, body)
    return { ok: true, envelope: { ...body, sig } }
  } catch (e: any) {
    if (e?.name === 'HybridKeyStoreError') return fail(SealedRpcErrorCode.NO_LOCAL_KEYS, String(e?.message ?? e))
    return fail(SealedRpcErrorCode.SEAL_FAILED, String(e?.message ?? e))
  }
}

// ── Open ─────────────────────────────────────────────────────────────────────

export interface OpenServiceRpcOptions {
  /** This device's coordination id; the envelope must be addressed to it. */
  readonly localDeviceId: string
  readonly now?: number
}

/**
 * Verify and open a received envelope in the design order. Never decrypts before the signature
 * against the pinned peer signer and the replay claim have passed.
 */
export async function openServiceRpc(db: any, raw: unknown, opts: OpenServiceRpcOptions): Promise<OpenServiceRpcResult> {
  // 1. structure
  const parsed = parseSealedServiceRpcEnvelope(raw)
  if (!parsed.ok) return parsed
  const envelope = parsed.envelope
  const local = typeof opts.localDeviceId === 'string' ? opts.localDeviceId.trim() : ''
  if (!local || envelope.receiver_device_id !== local) {
    return { ...fail(SealedRpcErrorCode.WRONG_RECEIVER, 'envelope is addressed to another device'), envelope }
  }
  if (!db) return { ...fail(SealedRpcErrorCode.VAULT_LOCKED, 'vault locked: the handshake ledger is not open'), envelope }

  // 2. handshake
  let record: HandshakeRecord | null
  let pins: ReturnType<typeof getHandshakePins>
  try {
    record = getHandshakeRecord(db, envelope.handshake_id)
    pins = record ? getHandshakePins(db, envelope.handshake_id) : null
  } catch (e: any) {
    return { ...fail(SealedRpcErrorCode.NO_HANDSHAKE, `handshake ledger unavailable: ${e?.message ?? e}`), envelope }
  }
  if (!record || !pins) return { ...fail(SealedRpcErrorCode.NO_HANDSHAKE, 'handshake not found'), envelope }
  if (!pins.peer_sig_kid || !pins.peer_sig_keys) {
    return { ...fail(SealedRpcErrorCode.NO_PEER_KEYS, 'no pinned peer signer on this handshake'), envelope, record }
  }

  // 3. signer
  if (envelope.sig_kid !== pins.peer_sig_kid) {
    return { ...fail(SealedRpcErrorCode.SIGNER_MISMATCH, 'sig_kid is not the pinned peer signer'), envelope, record }
  }

  // 4. signature (covers header and ct)
  try {
    const { sig, ...body } = envelope
    hybridVerifyBody(
      SERVICE_RPC_SIG_TYPE,
      SEALED_SERVICE_RPC_SCHEMA_VERSION,
      body,
      sig,
      decodeSignerPublicKeys(pins.peer_sig_keys),
      pins.peer_sig_kid,
    )
  } catch {
    return { ...fail(SealedRpcErrorCode.BAD_SIGNATURE, 'signature does not verify against the pinned peer signer'), envelope, record }
  }

  // 5. expiry and clock skew
  const now = opts.now ?? Date.now()
  if (now > envelope.expires_at + SEALED_RPC_CLOCK_SKEW_MS) {
    return { ...fail(SealedRpcErrorCode.EXPIRED, 'envelope expired'), envelope, record }
  }
  if (envelope.expires_at > now + SEALED_RPC_MAX_TTL_MS + SEALED_RPC_CLOCK_SKEW_MS) {
    return { ...fail(SealedRpcErrorCode.NOT_YET_VALID, 'expires_at is further ahead than the maximum lifetime'), envelope, record }
  }

  // 6. replay (persistent)
  let fresh: boolean
  try {
    fresh = claimServiceRpcMessageId(db, envelope.handshake_id, envelope.message_id, envelope.expires_at, now)
  } catch (e: any) {
    return { ...fail(SealedRpcErrorCode.REPLAY_STORE, `replay table unavailable: ${e?.message ?? e}`), envelope, record }
  }
  if (!fresh) return { ...fail(SealedRpcErrorCode.REPLAY, 'message_id already processed'), envelope, record }

  // 7. decapsulate and decrypt
  let plaintext: Uint8Array
  try {
    const opened = await openItemForHandshake(
      db,
      envelope.handshake_id,
      { header: headerOf(envelope), nonce: envelope.nonce, ct: envelope.ct },
      serviceRpcKemContext(envelope),
      SERVICE_RPC_KEM_LABEL,
    )
    plaintext = opened.plaintext
  } catch (e: any) {
    if (e?.name === 'HybridKeyStoreError') {
      return { ...fail(SealedRpcErrorCode.NO_LOCAL_KEYS, String(e?.message ?? e)), envelope, record }
    }
    return { ...fail(SealedRpcErrorCode.DECRYPT_FAILED, `cannot open envelope (${e?.code ?? 'error'})`), envelope, record }
  }

  const plaintextJson = Buffer.from(plaintext).toString('utf8')
  const inner = innerTypeOf(plaintextJson)
  if (!inner || !SERVICE_RPC_PURPOSE_INNER_TYPES[envelope.purpose].has(inner.type)) {
    return { ...fail(SealedRpcErrorCode.PURPOSE_MISMATCH, `inner type does not match purpose ${envelope.purpose}`), envelope, record }
  }
  return { ok: true, envelope, record, plaintextJson, inner: inner.inner, innerType: inner.type }
}
