/**
 * WR-SIG/1 — hybrid signature suite "WR-SIG-ED25519-MLDSA65-v1".
 *
 *  M   = signingInput(type, version, body)            (body = signed object without `sig`)
 *  sig = { ed25519: Ed25519.Sign(sk_ed, M),
 *          mldsa65: ML-DSA-65.Sign(sk_ml, M, ctx = "WR-SIG/1") }      (pure, hedged)
 *
 * The body MUST contain `sig_suite` (= SIG_SUITE) and `sig_kid` (the signer's key id), so both are
 * covered by both signatures. A verifier accepts only this one suite, requires BOTH signatures, and
 * verifies against a key set it obtained from its own binding (pinned handshake key, pinned job
 * key, compiled-in anchor) — there is intentionally no API that takes the key from the object.
 */
import {
  WrCryptoError,
  b64uDecode,
  b64uEncode,
  bytesEqual,
  concatBytes,
  randomBytes,
  utf8,
} from './bytes.js'
import { signingInput } from './canonical.js'
import {
  SIZES,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  mldsa65Keypair,
  mldsa65Sign,
  mldsa65Verify,
  sha256,
} from './primitives.js'

export const SIG_SUITE = 'WR-SIG-ED25519-MLDSA65-v1'
export const SIG_CONTEXT = utf8('WR-SIG/1')

/** Secret part of a signer key set: two 32-byte seeds. */
export interface SignerSeeds {
  ed25519: Uint8Array
  mldsa65: Uint8Array
}

/** Public part of a signer key set. */
export interface SignerPublicKeys {
  ed25519: Uint8Array
  mldsa65: Uint8Array
}

/** JSON form of a public signer key set (base64url, no padding). */
export interface SignerPublicKeysJson {
  ed25519: string
  mldsa65: string
}

/** JSON form of a hybrid signature. */
export interface HybridSignatureJson {
  ed25519: string
  mldsa65: string
}

export function generateSignerSeeds(): SignerSeeds {
  return { ed25519: randomBytes(SIZES.ed25519Seed), mldsa65: randomBytes(SIZES.mldsa65Seed) }
}

export function signerPublicKeys(seeds: SignerSeeds): SignerPublicKeys {
  return {
    ed25519: ed25519PublicKey(seeds.ed25519),
    mldsa65: mldsa65Keypair(seeds.mldsa65).publicKey,
  }
}

/** Key id: base64url of the first 16 bytes of SHA-256("WR-KID/1|sig|" ‖ pk_ed25519 ‖ pk_mldsa65). */
export function signerKid(keys: SignerPublicKeys): string {
  return b64uEncode(sha256(concatBytes(utf8('WR-KID/1|sig|'), keys.ed25519, keys.mldsa65)).subarray(0, 16))
}

export function encodeSignerPublicKeys(keys: SignerPublicKeys): SignerPublicKeysJson {
  return { ed25519: b64uEncode(keys.ed25519), mldsa65: b64uEncode(keys.mldsa65) }
}

/** Strict decoding: exactly these two members, exact lengths. */
export function decodeSignerPublicKeys(json: unknown): SignerPublicKeys {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new WrCryptoError('FORMAT', 'signer key set must be an object')
  const o = json as Record<string, unknown>
  const keys = Object.keys(o).sort().join(',')
  if (keys !== 'ed25519,mldsa65') throw new WrCryptoError('FORMAT', 'signer key set must have exactly ed25519 and mldsa65')
  return {
    ed25519: b64uDecode(o.ed25519, SIZES.ed25519PublicKey),
    mldsa65: b64uDecode(o.mldsa65, SIZES.mldsa65PublicKey),
  }
}

function decodeSignature(json: unknown): { ed25519: Uint8Array; mldsa65: Uint8Array } {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new WrCryptoError('SIGNATURE')
  const o = json as Record<string, unknown>
  if (Object.keys(o).sort().join(',') !== 'ed25519,mldsa65') throw new WrCryptoError('SIGNATURE')
  try {
    return {
      ed25519: b64uDecode(o.ed25519, SIZES.ed25519Signature),
      mldsa65: b64uDecode(o.mldsa65, SIZES.mldsa65Signature),
    }
  } catch {
    throw new WrCryptoError('SIGNATURE')
  }
}

export interface HybridSignOptions {
  /** Known-answer tests only: fixed ML-DSA randomness (32 zero bytes = deterministic variant). */
  mldsaRnd?: Uint8Array
  /**
   * When true (default), body.sig_kid must equal the kid of `seeds`. Set false only for an
   * additional signature by a second key over the same body (a key rotation's `sig_next`); the
   * verifier uses HybridVerifyOptions.requireBodyKid = false for it.
   */
  requireBodyKid?: boolean
}

/**
 * Sign `body` (which must already carry sig_suite = SIG_SUITE and sig_kid = kid of `seeds`).
 * Returns the `sig` member.
 */
export function hybridSignBody(
  type: string,
  version: number,
  body: Record<string, unknown>,
  seeds: SignerSeeds,
  opts: HybridSignOptions = {},
): HybridSignatureJson {
  const pub = signerPublicKeys(seeds)
  if (body.sig_suite !== SIG_SUITE) throw new WrCryptoError('FORMAT', 'body.sig_suite must be ' + SIG_SUITE)
  if ((opts.requireBodyKid ?? true) && body.sig_kid !== signerKid(pub)) {
    throw new WrCryptoError('FORMAT', 'body.sig_kid does not match the signing key')
  }
  const m = signingInput(type, version, body)
  const { secretKey } = mldsa65Keypair(seeds.mldsa65)
  const sigEd = ed25519Sign(seeds.ed25519, m)
  const sigMl = mldsa65Sign(secretKey, m, SIG_CONTEXT, opts.mldsaRnd)
  return { ed25519: b64uEncode(sigEd), mldsa65: b64uEncode(sigMl) }
}

export interface HybridVerifyOptions {
  /**
   * When true (default), body.sig_kid must equal the kid of `keys`. Set false only for an
   * additional signature by a second key over the same body (e.g. a key rotation's `sig_next`),
   * whose key the caller has bound by other means.
   */
  requireBodyKid?: boolean
}

/**
 * Verify a hybrid signature over `body` against `keys`, which the caller took from its own binding.
 * `expectedKid` is the pinned key id; it must match `keys` (guards against a mixed-up lookup).
 * Throws WrCryptoError('SIGNATURE') on any failure; returns normally only if BOTH halves verify.
 */
export function hybridVerifyBody(
  type: string,
  version: number,
  body: Record<string, unknown>,
  sig: unknown,
  keys: SignerPublicKeys,
  expectedKid: string,
  opts: HybridVerifyOptions = {},
): void {
  const fail = (): never => {
    throw new WrCryptoError('SIGNATURE')
  }
  if (typeof expectedKid !== 'string' || signerKid(keys) !== expectedKid) fail()
  if (body.sig_suite !== SIG_SUITE) fail()
  if ((opts.requireBodyKid ?? true) && body.sig_kid !== expectedKid) fail()
  const s = decodeSignature(sig)
  let m: Uint8Array
  try {
    m = signingInput(type, version, body)
  } catch {
    return fail()
  }
  const okEd = ed25519Verify(keys.ed25519, m, s.ed25519)
  const okMl = mldsa65Verify(keys.mldsa65, m, s.mldsa65, SIG_CONTEXT)
  if (!(okEd && okMl)) fail()
}

/** Convenience: sign an object whose `sig` member sits at the top level. */
export function signObject<T extends Record<string, unknown>>(
  type: string,
  version: number,
  obj: T,
  seeds: SignerSeeds,
  opts: HybridSignOptions = {},
): T & { sig_suite: string; sig_kid: string; sig: HybridSignatureJson } {
  if ('sig' in obj || 'sig_suite' in obj || 'sig_kid' in obj) {
    throw new WrCryptoError('FORMAT', 'object already carries signature members')
  }
  const body = { ...obj, sig_suite: SIG_SUITE, sig_kid: signerKid(signerPublicKeys(seeds)) }
  return { ...body, sig: hybridSignBody(type, version, body, seeds, opts) }
}

/** Convenience: verify an object with a top-level `sig` member. */
export function verifyObject(
  type: string,
  version: number,
  obj: Record<string, unknown>,
  keys: SignerPublicKeys,
  expectedKid: string,
): void {
  if (!obj || typeof obj !== 'object') throw new WrCryptoError('SIGNATURE')
  const { sig, ...body } = obj
  hybridVerifyBody(type, version, body, sig, keys, expectedKid)
}

export function signerKeysEqual(a: SignerPublicKeys, b: SignerPublicKeys): boolean {
  return bytesEqual(a.ed25519, b.ed25519) && bytesEqual(a.mldsa65, b.mldsa65)
}
