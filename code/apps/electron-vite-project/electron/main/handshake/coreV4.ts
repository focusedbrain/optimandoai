/**
 * Handshake core v4 in desktop main: build and sign, verify, and project (design 3.3, 3.4, 4.2).
 *
 * Emission: the capsule builders still assemble the flat capsule; buildWireV4() turns it into
 * { capsule_type, core, sig }. The core is every flat field except the legacy signature surface,
 * plus the v4 fields (version, prev_core_hash, sig_suite, sig_kid, and on first contact the
 * sender's sig_keys and kem_keys; on accept initiate_core_hash). Nothing outside the core is sent.
 *
 * Receipt: verifyWireV4() checks the hybrid signature against the key set the capsule type calls
 * for, and nothing else:
 *   initiate  the core's own sig_keys, whose kid must equal core.sig_kid (first contact, self-signed)
 *   accept    the same, plus core.initiate_core_hash must equal the hash of the initiate this
 *             side sent (checked by the caller against the stored value)
 *   later     the peer key set pinned on the handshake row; core.sig_kid must be the pinned kid
 * viewFromCoreV4() then builds the flat view the pipeline consumes from the verified core alone.
 * Its capsule_hash is the core hash computed here and prev_hash is core.prev_core_hash, so the
 * existing dedup, chain and seq bookkeeping run on signed values only.
 *
 * Hashes: coreHash = SHA-256(signingInput("wr.handshake.core", 4, core)), hex. prev_core_hash is
 * the coreHash of the sender's own previous core; initiate_core_hash is the initiate's coreHash.
 */
import { createHash } from 'node:crypto'
import {
  decodeKemPublicKeys,
  decodeSignerPublicKeys,
  hybridVerifyBody,
  kemKid,
  signerKid,
  signingInput,
  SIG_SUITE,
  type HybridSignatureJson,
  type KemPublicKeysJson,
  type SignerPublicKeysJson,
} from '@repo/wr-crypto'
import {
  HANDSHAKE_CORE_OBJECT_TYPE,
  HANDSHAKE_CORE_VERSION,
  parseHandshakeV4Wire,
  type HandshakeCoreV4,
  type HandshakeWireV4,
} from '@repo/ingestion-core'
import { getHandshakeHybridPublicKeys, signBodyForHandshake, signBodyWithNextSigner, type PendingKeyRotation } from './hybridKeyStore'

/** Flat-capsule fields that never enter a v4 core (the legacy signature and key surface). */
const NOT_IN_CORE: ReadonlySet<string> = new Set([
  'schema_version',
  'capsule_hash',
  'sender_signature',
  'countersigned_hash',
  'wr_canonical_v3',
  'sender_public_key',
  'sender_x25519_public_key_b64',
  'sender_mlkem768_public_key_b64',
  'prev_hash',
])

/** v4 members of the core that are not part of the flat pipeline view. */
const V4_ONLY: ReadonlySet<string> = new Set([
  'version',
  'prev_core_hash',
  'sig_suite',
  'sig_kid',
  'sig_keys',
  'kem_keys',
  'initiate_core_hash',
  'next_sig_keys',
])

export class HandshakeV4Error extends Error {
  constructor(
    readonly code: 'FORMAT' | 'NO_KEYS' | 'SIGNATURE' | 'KID_MISMATCH' | 'NOT_PINNED',
    message: string,
  ) {
    super(`${code}: ${message}`)
    this.name = 'HandshakeV4Error'
  }
}

/** SHA-256 (hex) of the core's signing input. */
export function coreHashV4(core: Record<string, unknown>): string {
  return createHash('sha256').update(signingInput(HANDSHAKE_CORE_OBJECT_TYPE, HANDSHAKE_CORE_VERSION, core)).digest('hex')
}

/** JSON-clean copy: drops undefined members (they have no JSON form) at every level. */
function jsonClean(v: unknown): unknown {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v))
}

export interface BuildWireV4Options {
  /** coreHash of this side's previous core on this handshake; null on initiate and accept. */
  prevCoreHash: string | null
  /** accept only: coreHash of the initiate this side accepts. */
  initiateCoreHash?: string
  /** refresh only: publish prepared next key set(s) (prepareHandshakeKeyRotation). */
  rotation?: PendingKeyRotation
}

export interface BuiltWireV4 {
  wire: HandshakeWireV4
  coreHash: string
  sigKid: string
  kemKid: string
}

/**
 * Build and sign the v4 wire for a flat capsule built by capsuleBuilder. This side's hybrid key
 * sets for the handshake must exist (createHandshakeHybridKeys at initiate/accept).
 */
export function buildWireV4(db: any, flat: Record<string, unknown>, opts: BuildWireV4Options): BuiltWireV4 {
  const type = flat.capsule_type
  const handshakeId = flat.handshake_id
  if (typeof type !== 'string' || typeof handshakeId !== 'string') throw new HandshakeV4Error('FORMAT', 'capsule_type and handshake_id required')
  const keys = getHandshakeHybridPublicKeys(db, handshakeId)
  if (!keys) throw new HandshakeV4Error('NO_KEYS', 'no hybrid key sets for this handshake')
  const firstContact = type === 'initiate' || type === 'accept'
  const rotation = opts.rotation && (opts.rotation.next_sig || opts.rotation.new_kem) ? opts.rotation : undefined
  if (rotation && type !== 'refresh') throw new HandshakeV4Error('FORMAT', 'key rotation is carried by a refresh only')

  const body: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(flat)) {
    if (v === undefined || NOT_IN_CORE.has(k) || V4_ONLY.has(k)) continue
    body[k] = v
  }
  Object.assign(body, {
    version: HANDSHAKE_CORE_VERSION,
    prev_core_hash: firstContact ? null : opts.prevCoreHash,
    sig_suite: SIG_SUITE,
    sig_kid: keys.sig_kid,
    ...(firstContact ? { sig_keys: keys.sig_keys, kem_keys: keys.kem_keys } : {}),
    ...(type === 'accept' ? { initiate_core_hash: opts.initiateCoreHash } : {}),
    ...(rotation?.next_sig ? { next_sig_keys: rotation.next_sig.sig_keys } : {}),
    ...(rotation?.new_kem ? { kem_keys: rotation.new_kem.kem_keys } : {}),
  })
  const core = jsonClean(body) as HandshakeCoreV4
  const sig = signBodyForHandshake(db, handshakeId, HANDSHAKE_CORE_OBJECT_TYPE, HANDSHAKE_CORE_VERSION, core)
  const sigNext = rotation?.next_sig
    ? signBodyWithNextSigner(db, handshakeId, HANDSHAKE_CORE_OBJECT_TYPE, HANDSHAKE_CORE_VERSION, core)
    : undefined
  const wire = { capsule_type: type, core, sig, ...(sigNext ? { sig_next: sigNext } : {}) } as HandshakeWireV4
  const parsed = parseHandshakeV4Wire(wire)
  if (!parsed.ok) throw new HandshakeV4Error('FORMAT', `built capsule is not valid v4: ${parsed.reason}`)
  return { wire, coreHash: coreHashV4(core), sigKid: keys.sig_kid, kemKid: keys.kem_kid }
}

/** The peer key sets a first-contact capsule publishes (to be pinned by the caller). */
export interface PeerKeysV4 {
  sig_kid: string
  sig_keys: SignerPublicKeysJson
  kem_kid: string
  kem_keys: KemPublicKeysJson
}

export type VerifyWireV4Result =
  | { ok: true; core: HandshakeCoreV4; coreHash: string; peerKeys: PeerKeysV4 | null; nextSig: { sig_kid: string; sig_keys: SignerPublicKeysJson } | null; newKem: { kem_kid: string; kem_keys: KemPublicKeysJson } | null }
  | { ok: false; reason: string }

export interface PinnedSignerV4 {
  sig_kid: string
  /** JSON text or object of the pinned signer key set. */
  sig_keys: string | SignerPublicKeysJson
}

/**
 * Verify a v4 wire. First-contact capsules (initiate, accept) are verified under their own
 * published key set; every other capsule requires `pinned` and is verified under it only.
 */
export function verifyWireV4(raw: unknown, pinned: PinnedSignerV4 | null): VerifyWireV4Result {
  const parsed = parseHandshakeV4Wire(raw)
  if (!parsed.ok) return { ok: false, reason: `format:${parsed.reason}` }
  const { wire } = parsed
  const core = wire.core as unknown as Record<string, unknown>
  const type = wire.capsule_type
  const firstContact = type === 'initiate' || type === 'accept'
  try {
    let peerKeys: PeerKeysV4 | null = null
    if (firstContact) {
      const sigKeys = decodeSignerPublicKeys(core.sig_keys)
      const kemKeys = decodeKemPublicKeys(core.kem_keys)
      const kid = signerKid(sigKeys)
      if (kid !== core.sig_kid) return { ok: false, reason: 'kid_mismatch' }
      hybridVerifyBody(HANDSHAKE_CORE_OBJECT_TYPE, HANDSHAKE_CORE_VERSION, core, wire.sig, sigKeys, kid)
      peerKeys = {
        sig_kid: kid,
        sig_keys: core.sig_keys as SignerPublicKeysJson,
        kem_kid: kemKid(kemKeys),
        kem_keys: core.kem_keys as KemPublicKeysJson,
      }
    } else {
      if (!pinned || !pinned.sig_kid || !pinned.sig_keys) return { ok: false, reason: 'not_pinned' }
      const pinnedJson = typeof pinned.sig_keys === 'string' ? JSON.parse(pinned.sig_keys) : pinned.sig_keys
      const keys = decodeSignerPublicKeys(pinnedJson)
      if (core.sig_kid !== pinned.sig_kid) return { ok: false, reason: 'kid_mismatch' }
      hybridVerifyBody(HANDSHAKE_CORE_OBJECT_TYPE, HANDSHAKE_CORE_VERSION, core, wire.sig, keys, pinned.sig_kid)
    }
    let nextSig: { sig_kid: string; sig_keys: SignerPublicKeysJson } | null = null
    if (core.next_sig_keys !== undefined) {
      const next = decodeSignerPublicKeys(core.next_sig_keys)
      const nextKid = signerKid(next)
      hybridVerifyBody(HANDSHAKE_CORE_OBJECT_TYPE, HANDSHAKE_CORE_VERSION, core, wire.sig_next, next, nextKid, {
        requireBodyKid: false,
      })
      nextSig = { sig_kid: nextKid, sig_keys: core.next_sig_keys as SignerPublicKeysJson }
    }
    let newKem: { kem_kid: string; kem_keys: KemPublicKeysJson } | null = null
    if (!firstContact && core.kem_keys !== undefined) {
      newKem = { kem_kid: kemKid(decodeKemPublicKeys(core.kem_keys)), kem_keys: core.kem_keys as KemPublicKeysJson }
    }
    return { ok: true, core: wire.core, coreHash: coreHashV4(core), peerKeys, nextSig, newKem }
  } catch {
    return { ok: false, reason: 'signature' }
  }
}

/**
 * The flat capsule view of a VERIFIED core: every core field except the v4 members, with
 * schema_version 4, capsule_hash = the core hash, and prev_hash = prev_core_hash.
 */
export function viewFromCoreV4(core: HandshakeCoreV4, coreHash: string): Record<string, unknown> {
  const view: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(core)) {
    if (!V4_ONLY.has(k)) view[k] = v
  }
  view.schema_version = 4
  view.capsule_hash = coreHash
  if (typeof core.prev_core_hash === 'string') view.prev_hash = core.prev_core_hash
  return view
}

export type { HybridSignatureJson }
