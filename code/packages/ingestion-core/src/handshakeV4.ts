/**
 * Handshake capsule wire format v4 (design 3.3): `{ capsule_type, core, sig }` and nothing else.
 *
 *   capsule_type  repeated outside the core only so relays can route without reading the core;
 *                 it must equal core.capsule_type.
 *   core          every capsule field, signed as a whole: sig = WR-SIG/1 over
 *                 signingInput("wr.handshake.core", 4, core). The core carries sig_suite and sig_kid.
 *   sig           { ed25519, mldsa65 } (base64url).
 *
 * This module checks structure only. The signature is verified in desktop main against the key
 * set the capsule type calls for (initiate/accept: the core's own sig_keys, bound by its kid;
 * every later capsule: the peer key set pinned on the handshake row). Nothing here trusts a key.
 *
 * Receivers build their view of the capsule from the core alone; there are no other fields.
 */

export const HANDSHAKE_CORE_OBJECT_TYPE = 'wr.handshake.core'
export const HANDSHAKE_CORE_VERSION = 4 as const
export const HANDSHAKE_SIG_SUITE = 'WR-SIG-ED25519-MLDSA65-v1'

export type HandshakeV4CapsuleType = 'initiate' | 'accept' | 'refresh' | 'revoke' | 'context_sync'

export interface HandshakeV4KeySetJson {
  [member: string]: string
}

export interface HandshakeCoreV4 {
  version: 4
  capsule_type: HandshakeV4CapsuleType
  handshake_id: string
  relationship_id: string
  seq: number
  timestamp: string
  nonce: string
  /** SHA-256 (hex) of the sender's previous core's signing input; null on initiate and accept. */
  prev_core_hash: string | null
  sender_id: string
  sig_suite: string
  sig_kid: string
  /** Signer key set (Ed25519 + ML-DSA-65); initiate, accept and signing-key rotation. */
  sig_keys?: HandshakeV4KeySetJson
  /** KEM key set (X25519 + ML-KEM-768); initiate, accept, KEM rotation. */
  kem_keys?: HandshakeV4KeySetJson
  /** accept only: SHA-256 (hex) of the initiate core's signing input. */
  initiate_core_hash?: string
  /** refresh only: next signer key set; the capsule then also carries sig_next. */
  next_sig_keys?: HandshakeV4KeySetJson
  [field: string]: unknown
}

export interface HandshakeWireV4 {
  capsule_type: HandshakeV4CapsuleType
  core: HandshakeCoreV4
  sig: { ed25519: string; mldsa65: string }
  /** refresh with next_sig_keys only: signature by the next key over the same core. */
  sig_next?: { ed25519: string; mldsa65: string }
}

export type HandshakeV4ParseResult = { ok: true; wire: HandshakeWireV4 } | { ok: false; reason: string }

const TYPES: ReadonlySet<string> = new Set(['initiate', 'accept', 'refresh', 'revoke', 'context_sync'])
const HEX64 = /^[0-9a-f]{64}$/
const KID = /^[A-Za-z0-9_-]{22}$/
const B64U = /^[A-Za-z0-9_-]+$/
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

/** Lengths of the base64url members (no padding). */
const SIG_LEN = { ed25519: 86, mldsa65: 4412 }
const SIG_KEYS_LEN = { ed25519: 43, mldsa65: 2603 }
const KEM_KEYS_LEN = { x25519: 43, mlkem768: 1579 }

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function exactMembers(o: Record<string, unknown>, lens: Record<string, number>): boolean {
  const want = Object.keys(lens).sort().join(',')
  if (Object.keys(o).sort().join(',') !== want) return false
  return Object.entries(lens).every(([k, n]) => typeof o[k] === 'string' && (o[k] as string).length === n && B64U.test(o[k] as string))
}

function str(v: unknown, max = 512): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= max
}

/**
 * Relay validator (design 3.3, step 7e): a capsule whose capsule_type is a handshake type must be
 * a structurally valid v4 wire; the old flat formats are refused. Relays hold no pins, so the
 * signatures are checked by the receiver only. Other capsule types are not handshakes ('other').
 */
export function relayHandshakeWireCheck(obj: unknown): { ok: true; kind: 'handshake_v4' | 'other' } | { ok: false; reason: string } {
  const type = obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj as Record<string, unknown>).capsule_type : undefined
  if (typeof type !== 'string' || !TYPES.has(type)) return { ok: true, kind: 'other' }
  const r = parseHandshakeV4Wire(obj)
  return r.ok ? { ok: true, kind: 'handshake_v4' } : { ok: false, reason: r.reason }
}

/** True when `obj` has the v4 wire shape (exactly capsule_type, core, sig and optionally sig_next). */
export function isHandshakeV4Wire(obj: unknown): boolean {
  if (!isObj(obj)) return false
  const keys = Object.keys(obj).sort().join(',')
  return keys === 'capsule_type,core,sig' || keys === 'capsule_type,core,sig,sig_next'
}

/**
 * The object to read routing fields from (handshake_id, sender_device_id, receiver_device_id,
 * handshake_type, ...): the core of a v4 wire, otherwise the object itself. Routing reads are
 * advisory (relays, early dispatch); nothing read here is trusted before the signature check.
 */
export function handshakeRoutingView(obj: unknown): Record<string, unknown> | null {
  if (!isObj(obj)) return null
  if (isHandshakeV4Wire(obj) && isObj(obj.core)) return obj.core
  return obj
}

/** Structural parse of a v4 capsule. Returns the same object references (the signed core is untouched). */
export function parseHandshakeV4Wire(raw: unknown): HandshakeV4ParseResult {
  const fail = (reason: string): HandshakeV4ParseResult => ({ ok: false, reason })
  if (!isHandshakeV4Wire(raw)) return fail('wire must have exactly capsule_type, core and sig')
  const w = raw as Record<string, unknown>
  const type = w.capsule_type
  if (typeof type !== 'string' || !TYPES.has(type)) return fail('unknown capsule_type')
  const core = w.core
  if (!isObj(core)) return fail('core must be an object')
  if (core.version !== HANDSHAKE_CORE_VERSION) return fail('core.version must be 4')
  if (core.capsule_type !== type) return fail('capsule_type differs from core.capsule_type')

  for (const f of ['handshake_id', 'relationship_id', 'sender_id'] as const) {
    if (!str(core[f], 256)) return fail(`core.${f} must be a non-empty string`)
  }
  if (!Number.isSafeInteger(core.seq) || (core.seq as number) < 0) return fail('core.seq must be a non-negative integer')
  if (!str(core.timestamp, 64) || !ISO_8601.test(core.timestamp as string)) return fail('core.timestamp must be ISO-8601')
  if (typeof core.nonce !== 'string' || !HEX64.test(core.nonce)) return fail('core.nonce must be 64 lowercase hex')
  if (core.sig_suite !== HANDSHAKE_SIG_SUITE) return fail('core.sig_suite unsupported')
  if (typeof core.sig_kid !== 'string' || !KID.test(core.sig_kid)) return fail('core.sig_kid malformed')

  const firstContact = type === 'initiate' || type === 'accept'
  if (firstContact) {
    if (core.prev_core_hash !== null) return fail('core.prev_core_hash must be null on initiate and accept')
    if (core.seq !== 0) return fail('core.seq must be 0 on initiate and accept')
    if (!isObj(core.sig_keys) || !exactMembers(core.sig_keys, SIG_KEYS_LEN)) return fail('core.sig_keys malformed')
    if (!isObj(core.kem_keys) || !exactMembers(core.kem_keys, KEM_KEYS_LEN)) return fail('core.kem_keys malformed')
  } else {
    if (typeof core.prev_core_hash !== 'string' || !HEX64.test(core.prev_core_hash)) return fail('core.prev_core_hash must be 64 lowercase hex')
    if (core.sig_keys !== undefined) return fail('core.sig_keys only on initiate and accept (rotation uses next_sig_keys)')
    if (core.kem_keys !== undefined) {
      if (type !== 'refresh') return fail('core.kem_keys after first contact only on refresh (KEM rotation)')
      if (!isObj(core.kem_keys) || !exactMembers(core.kem_keys, KEM_KEYS_LEN)) return fail('core.kem_keys malformed')
    }
  }
  if (type === 'accept') {
    if (typeof core.initiate_core_hash !== 'string' || !HEX64.test(core.initiate_core_hash)) return fail('core.initiate_core_hash must be 64 lowercase hex')
  } else if (core.initiate_core_hash !== undefined) {
    return fail('core.initiate_core_hash only on accept')
  }
  if (core.next_sig_keys !== undefined) {
    if (type !== 'refresh') return fail('core.next_sig_keys only on refresh')
    if (!isObj(core.next_sig_keys) || !exactMembers(core.next_sig_keys, SIG_KEYS_LEN)) return fail('core.next_sig_keys malformed')
    if (!isObj(w.sig_next) || !exactMembers(w.sig_next, SIG_LEN)) return fail('sig_next required with next_sig_keys')
  } else if (w.sig_next !== undefined) {
    return fail('sig_next without next_sig_keys')
  }
  // Legacy signature surface must not reappear inside the core.
  for (const f of [
    'capsule_hash',
    'sender_signature',
    'countersigned_hash',
    'sender_public_key',
    'sender_x25519_public_key_b64',
    'sender_mlkem768_public_key_b64',
    'wr_canonical_v3',
    'prev_hash',
    'schema_version',
  ]) {
    if (f in core) return fail(`core.${f} is not part of v4`)
  }
  if (!isObj(w.sig) || !exactMembers(w.sig, SIG_LEN)) return fail('sig malformed')
  return { ok: true, wire: raw as unknown as HandshakeWireV4 }
}
