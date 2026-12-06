/**
 * WR-KEM/1 — hybrid key establishment "WR-KEM-X25519-MLKEM768-HKDFSHA256-AES256GCM-v1".
 * Specification: packages/wr-crypto/docs/WR-KEM-1.md.
 *
 * Sender, given the recipient's public set (pk_x, pk_m) and a context string:
 *   (e, E)      ephemeral X25519 key pair
 *   ss_x        = X25519(e, pk_x)                 (all-zero output rejected)
 *   (ct, ss_m)  = ML-KEM-768.Encaps(pk_m)
 *   th          = SHA-256("WR-KEM/1" ‖ lp(suite) ‖ lp(context) ‖ lp(ct) ‖ lp(E) ‖ lp(pk_x) ‖ lp(pk_m))
 *   PRK         = HKDF-Extract(salt = th, IKM = ss_m ‖ ss_x)
 *   K_label     = HKDF-Expand(PRK, "WR-KEM/1|" ‖ label, 32)
 * Wire block: { suite, rkid, epk: E, ct }. Both shared secrets, the KEM ciphertext and both
 * recipient public keys enter the key derivation; nothing in the block is optional.
 */
import {
  WrCryptoError,
  b64uDecode,
  b64uEncode,
  concatBytes,
  lengthPrefixed,
  randomBytes,
  utf8,
} from './bytes.js'
import { canonicalJsonBytes, type CanonicalJsonValue } from './canonical.js'
import {
  SIZES,
  aesGcmDecrypt,
  aesGcmEncrypt,
  hkdfExpand,
  hkdfExtract,
  mlkem768Decapsulate,
  mlkem768Encapsulate,
  mlkem768Keypair,
  sha256,
  x25519PublicKey,
  x25519SharedSecret,
} from './primitives.js'

export const KEM_SUITE = 'WR-KEM-X25519-MLKEM768-HKDFSHA256-AES256GCM-v1'
const KEM_TAG = utf8('WR-KEM/1')
const LABEL_PREFIX = 'WR-KEM/1|'

/** Secret part of a recipient KEM key set: X25519 seed (32 B) and ML-KEM-768 seed d ‖ z (64 B). */
export interface KemSeeds {
  x25519: Uint8Array
  mlkem768: Uint8Array
}

export interface KemPublicKeys {
  x25519: Uint8Array
  mlkem768: Uint8Array
}

export interface KemPublicKeysJson {
  x25519: string
  mlkem768: string
}

// A type alias (not an interface) so it is assignable to CanonicalJsonValue.
export type KemBlockJson = {
  suite: string
  rkid: string
  epk: string
  ct: string
}

export function generateKemSeeds(): KemSeeds {
  return { x25519: randomBytes(SIZES.x25519Seed), mlkem768: randomBytes(SIZES.mlkem768Seed) }
}

export function kemPublicKeys(seeds: KemSeeds): KemPublicKeys {
  return { x25519: x25519PublicKey(seeds.x25519), mlkem768: mlkem768Keypair(seeds.mlkem768).publicKey }
}

/** Key id: base64url of the first 16 bytes of SHA-256("WR-KID/1|kem|" ‖ pk_x ‖ pk_m). */
export function kemKid(keys: KemPublicKeys): string {
  return b64uEncode(sha256(concatBytes(utf8('WR-KID/1|kem|'), keys.x25519, keys.mlkem768)).subarray(0, 16))
}

export function encodeKemPublicKeys(keys: KemPublicKeys): KemPublicKeysJson {
  return { x25519: b64uEncode(keys.x25519), mlkem768: b64uEncode(keys.mlkem768) }
}

export function decodeKemPublicKeys(json: unknown): KemPublicKeys {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new WrCryptoError('FORMAT', 'KEM key set must be an object')
  const o = json as Record<string, unknown>
  if (Object.keys(o).sort().join(',') !== 'mlkem768,x25519') throw new WrCryptoError('FORMAT', 'KEM key set must have exactly x25519 and mlkem768')
  return {
    x25519: b64uDecode(o.x25519, SIZES.x25519PublicKey),
    mlkem768: b64uDecode(o.mlkem768, SIZES.mlkem768PublicKey),
  }
}

export function kemTranscriptHash(context: string, ct: Uint8Array, epk: Uint8Array, recipient: KemPublicKeys): Uint8Array {
  return sha256(
    concatBytes(
      KEM_TAG,
      lengthPrefixed(utf8(KEM_SUITE)),
      lengthPrefixed(utf8(context)),
      lengthPrefixed(ct),
      lengthPrefixed(epk),
      lengthPrefixed(recipient.x25519),
      lengthPrefixed(recipient.mlkem768),
    ),
  )
}

/** Derived key schedule of one WR-KEM/1 exchange. */
export class KemKeySchedule {
  readonly #prk: Uint8Array
  constructor(prk: Uint8Array) {
    this.#prk = prk
  }
  /** 32-byte key for `label` (labels are format-defined, e.g. "capsule", "inner", "blob|<id>"). */
  key(label: string): Uint8Array {
    if (!label || label.length > 200) throw new WrCryptoError('FORMAT', 'invalid key label')
    return hkdfExpand(this.#prk, utf8(LABEL_PREFIX + label), 32)
  }
}

function validateContext(context: string): void {
  if (typeof context !== 'string' || context.length === 0 || context.length > 1024) {
    throw new WrCryptoError('FORMAT', 'KEM context must be a non-empty string of at most 1024 characters')
  }
}

export interface KemEncapsulateTestHooks {
  /** Known-answer tests only. */
  ephemeralSeed?: Uint8Array
  /** Known-answer tests only (ML-KEM message m, 32 B). */
  mlkemM?: Uint8Array
}

export function kemEncapsulate(
  recipient: KemPublicKeys,
  context: string,
  hooks: KemEncapsulateTestHooks = {},
): { block: KemBlockJson; schedule: KemKeySchedule } {
  validateContext(context)
  const e = hooks.ephemeralSeed ?? randomBytes(SIZES.x25519Seed)
  const E = x25519PublicKey(e)
  const ssX = x25519SharedSecret(e, recipient.x25519)
  const { ciphertext, sharedSecret: ssM } = mlkem768Encapsulate(recipient.mlkem768, hooks.mlkemM)
  const th = kemTranscriptHash(context, ciphertext, E, recipient)
  const prk = hkdfExtract(th, concatBytes(ssM, ssX))
  return {
    block: { suite: KEM_SUITE, rkid: kemKid(recipient), epk: b64uEncode(E), ct: b64uEncode(ciphertext) },
    schedule: new KemKeySchedule(prk),
  }
}

/**
 * Recipient side. Accepts only the one suite, only a block addressed to `seeds`' key id, only the
 * exact member set and lengths. There is no fallback of any kind.
 */
export function kemDecapsulate(block: unknown, seeds: KemSeeds, context: string): KemKeySchedule {
  validateContext(context)
  if (!block || typeof block !== 'object' || Array.isArray(block)) throw new WrCryptoError('KEM', 'missing KEM block')
  const b = block as Record<string, unknown>
  if (Object.keys(b).sort().join(',') !== 'ct,epk,rkid,suite') throw new WrCryptoError('KEM', 'KEM block members')
  if (b.suite !== KEM_SUITE) throw new WrCryptoError('KEM', 'unsupported KEM suite')
  const own = kemPublicKeys(seeds)
  if (b.rkid !== kemKid(own)) throw new WrCryptoError('KEM', 'KEM block is addressed to another key')
  let E: Uint8Array
  let ct: Uint8Array
  try {
    E = b64uDecode(b.epk, SIZES.x25519PublicKey)
    ct = b64uDecode(b.ct, SIZES.mlkem768Ciphertext)
  } catch {
    throw new WrCryptoError('KEM', 'KEM block encoding')
  }
  const ssX = x25519SharedSecret(seeds.x25519, E)
  const ssM = mlkem768Decapsulate(mlkem768Keypair(seeds.mlkem768).secretKey, ct)
  const th = kemTranscriptHash(context, ct, E, own)
  return new KemKeySchedule(hkdfExtract(th, concatBytes(ssM, ssX)))
}

// ── AEAD helpers (AES-256-GCM, random 96-bit nonce) ────────────────────────

export interface AeadBoxJson {
  nonce: string
  ct: string
}

export async function aeadSeal(key: Uint8Array, plaintext: Uint8Array, aad: Uint8Array, nonce?: Uint8Array): Promise<AeadBoxJson> {
  const n = nonce ?? randomBytes(SIZES.gcmNonce)
  return { nonce: b64uEncode(n), ct: b64uEncode(await aesGcmEncrypt(key, n, plaintext, aad)) }
}

export async function aeadOpen(key: Uint8Array, box: unknown, aad: Uint8Array): Promise<Uint8Array> {
  if (!box || typeof box !== 'object') throw new WrCryptoError('DECRYPT', 'missing AEAD box')
  const o = box as Record<string, unknown>
  let nonce: Uint8Array
  let ct: Uint8Array
  try {
    nonce = b64uDecode(o.nonce, SIZES.gcmNonce)
    ct = b64uDecode(o.ct)
  } catch {
    throw new WrCryptoError('DECRYPT', 'AEAD box encoding')
  }
  return aesGcmDecrypt(key, nonce, ct, aad)
}

// ── One-shot seal for single-item formats ─────────────────────────────────

/** A sealed single item: `header` is authenticated (AAD = canonical JSON of header incl. kem). */
export interface SealedItemJson<H extends Record<string, unknown>> {
  header: H & { kem: KemBlockJson }
  nonce: string
  ct: string
}

/**
 * Seal one plaintext to `recipient`. The AAD is the canonical JSON of `header` with the KEM block
 * added, so the header, the KEM ciphertext and the ephemeral key are also covered by the AEAD.
 */
export async function sealItem<H extends Record<string, unknown>>(
  recipient: KemPublicKeys,
  context: string,
  label: string,
  header: H,
  plaintext: Uint8Array,
): Promise<SealedItemJson<H>> {
  if ('kem' in header) throw new WrCryptoError('FORMAT', 'header must not contain kem')
  const { block, schedule } = kemEncapsulate(recipient, context)
  const fullHeader = { ...header, kem: block }
  const box = await aeadSeal(schedule.key(label), plaintext, canonicalJsonBytes(fullHeader as unknown as CanonicalJsonValue))
  return { header: fullHeader, nonce: box.nonce, ct: box.ct }
}

export async function openItem(sealed: unknown, seeds: KemSeeds, context: string, label: string): Promise<{ header: Record<string, unknown>; plaintext: Uint8Array }> {
  if (!sealed || typeof sealed !== 'object') throw new WrCryptoError('FORMAT', 'sealed item must be an object')
  const s = sealed as Record<string, unknown>
  if (Object.keys(s).sort().join(',') !== 'ct,header,nonce') throw new WrCryptoError('FORMAT', 'sealed item members')
  const header = s.header as Record<string, unknown>
  if (!header || typeof header !== 'object' || Array.isArray(header)) throw new WrCryptoError('FORMAT', 'sealed item header')
  const schedule = kemDecapsulate(header.kem, seeds, context)
  let aad: Uint8Array
  try {
    aad = canonicalJsonBytes(header as CanonicalJsonValue)
  } catch {
    throw new WrCryptoError('FORMAT', 'header is not canonicalisable')
  }
  const plaintext = await aeadOpen(schedule.key(label), { nonce: s.nonce, ct: s.ct }, aad)
  return { header, plaintext }
}
