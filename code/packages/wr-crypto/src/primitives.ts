/**
 * Thin, fixed wrappers around the primitives. Nothing outside wr-crypto imports @noble/* for
 * these algorithms; every format goes through these functions so parameters (strict Ed25519,
 * pure ML-DSA with a context string, ML-KEM-768 from seeds, AES-256-GCM with 96-bit nonces) are
 * set in exactly one place.
 *
 * Secret keys are handled as SEEDS (FIPS 203/204 seed format): Ed25519 32 B, ML-DSA-65 32 B,
 * X25519 32 B, ML-KEM-768 64 B (d ‖ z). Expanded keys are derived on use.
 */
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js'
import { extract as hkdfExtractImpl, expand as hkdfExpandImpl } from '@noble/hashes/hkdf.js'
import { WrCryptoError, isAllZero } from './bytes.js'

export const SIZES = Object.freeze({
  ed25519PublicKey: 32,
  ed25519Seed: 32,
  ed25519Signature: 64,
  mldsa65PublicKey: 1952,
  mldsa65Seed: 32,
  mldsa65Signature: 3309,
  x25519PublicKey: 32,
  x25519Seed: 32,
  mlkem768PublicKey: 1184,
  mlkem768Seed: 64,
  mlkem768Ciphertext: 1088,
  sharedSecret: 32,
  aesKey: 32,
  gcmNonce: 12,
  gcmTag: 16,
})

function requireLength(name: string, bytes: Uint8Array, len: number): void {
  if (!(bytes instanceof Uint8Array) || bytes.length !== len) {
    throw new WrCryptoError('LENGTH', `${name} must be ${len} bytes`)
  }
}

// ── hashes / KDF ────────────────────────────────────────────────────────────

export function sha256(data: Uint8Array): Uint8Array {
  return nobleSha256(data)
}

export function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Uint8Array {
  return hkdfExtractImpl(nobleSha256, ikm, salt)
}

export function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  return hkdfExpandImpl(nobleSha256, prk, info, length)
}

// ── Ed25519 (RFC 8032, strict verification) ─────────────────────────────────

export function ed25519PublicKey(seed: Uint8Array): Uint8Array {
  requireLength('Ed25519 seed', seed, SIZES.ed25519Seed)
  return ed25519.getPublicKey(seed)
}

export function ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array {
  requireLength('Ed25519 seed', seed, SIZES.ed25519Seed)
  return ed25519.sign(message, seed)
}

/**
 * Strict verification: canonical encodings only (no ZIP-215 leniency), and public keys of small
 * order are rejected (they would let a signature verify for many messages).
 */
export function ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== SIZES.ed25519PublicKey || signature.length !== SIZES.ed25519Signature) return false
  try {
    const point = ed25519.Point.fromBytes(publicKey, false)
    if (point.isSmallOrder()) return false
    return ed25519.verify(signature, message, publicKey, { zip215: false })
  } catch {
    return false
  }
}

// ── ML-DSA-65 (FIPS 204, pure, external interface with context) ─────────────

export function mldsa65Keypair(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
  requireLength('ML-DSA-65 seed', seed, SIZES.mldsa65Seed)
  return ml_dsa65.keygen(seed)
}

/**
 * Hedged (randomised) signing by default. `rnd` may be passed only by known-answer tests
 * (32 zero bytes gives the FIPS 204 deterministic variant).
 */
export function mldsa65Sign(secretKey: Uint8Array, message: Uint8Array, context: Uint8Array, rnd?: Uint8Array): Uint8Array {
  if (context.length > 255) throw new WrCryptoError('LENGTH', 'ML-DSA context longer than 255 bytes')
  const opts: { context: Uint8Array; extraEntropy?: Uint8Array | false } = { context }
  if (rnd !== undefined) {
    requireLength('ML-DSA rnd', rnd, 32)
    opts.extraEntropy = isAllZero(rnd) ? false : rnd
  }
  return ml_dsa65.sign(message, secretKey, opts)
}

export function mldsa65Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array, context: Uint8Array): boolean {
  if (publicKey.length !== SIZES.mldsa65PublicKey || signature.length !== SIZES.mldsa65Signature) return false
  try {
    return ml_dsa65.verify(signature, message, publicKey, { context })
  } catch {
    return false
  }
}

// ── X25519 (RFC 7748) ───────────────────────────────────────────────────────

export function x25519PublicKey(seed: Uint8Array): Uint8Array {
  requireLength('X25519 seed', seed, SIZES.x25519Seed)
  return x25519.getPublicKey(seed)
}

/** X25519 with the all-zero output rejected (low-order peer point). */
export function x25519SharedSecret(seed: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  requireLength('X25519 seed', seed, SIZES.x25519Seed)
  requireLength('X25519 public key', peerPublicKey, SIZES.x25519PublicKey)
  let shared: Uint8Array
  try {
    shared = x25519.getSharedSecret(seed, peerPublicKey)
  } catch {
    throw new WrCryptoError('KEY', 'X25519 rejected the peer key')
  }
  if (isAllZero(shared)) throw new WrCryptoError('KEY', 'X25519 shared secret is all zero')
  return shared
}

// ── ML-KEM-768 (FIPS 203) ───────────────────────────────────────────────────

export function mlkem768Keypair(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
  requireLength('ML-KEM-768 seed', seed, SIZES.mlkem768Seed)
  return ml_kem768.keygen(seed)
}

/** `m` (32 B) may be passed only by known-answer tests. */
export function mlkem768Encapsulate(publicKey: Uint8Array, m?: Uint8Array): { ciphertext: Uint8Array; sharedSecret: Uint8Array } {
  requireLength('ML-KEM-768 public key', publicKey, SIZES.mlkem768PublicKey)
  let r: { cipherText: Uint8Array; sharedSecret: Uint8Array }
  try {
    r = m === undefined ? ml_kem768.encapsulate(publicKey) : ml_kem768.encapsulate(publicKey, m)
  } catch {
    throw new WrCryptoError('KEY', 'ML-KEM-768 public key rejected')
  }
  return { ciphertext: r.cipherText, sharedSecret: r.sharedSecret }
}

export function mlkem768Decapsulate(secretKey: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  requireLength('ML-KEM-768 ciphertext', ciphertext, SIZES.mlkem768Ciphertext)
  try {
    return ml_kem768.decapsulate(ciphertext, secretKey)
  } catch {
    throw new WrCryptoError('KEY', 'ML-KEM-768 decapsulation failed')
  }
}

// ── AES-256-GCM (WebCrypto; available in Node ≥ 19, Electron, browsers) ─────

/** WebCrypto wants ArrayBuffer-backed views; copy so SharedArrayBuffer-typed inputs are accepted. */
function buf(u: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(u)
}

async function aesKey(key: Uint8Array, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  requireLength('AES-256 key', key, SIZES.aesKey)
  return globalThis.crypto.subtle.importKey('raw', buf(key), { name: 'AES-GCM' }, false, [usage])
}

/** Returns ciphertext ‖ 16-byte tag. */
export async function aesGcmEncrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  requireLength('GCM nonce', nonce, SIZES.gcmNonce)
  const k = await aesKey(key, 'encrypt')
  const ct = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv: buf(nonce), additionalData: buf(aad), tagLength: 128 }, k, buf(plaintext))
  return new Uint8Array(ct)
}

export async function aesGcmDecrypt(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  requireLength('GCM nonce', nonce, SIZES.gcmNonce)
  if (ciphertext.length < SIZES.gcmTag) throw new WrCryptoError('DECRYPT', 'ciphertext shorter than the tag')
  const k = await aesKey(key, 'decrypt')
  try {
    const pt = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf(nonce), additionalData: buf(aad), tagLength: 128 }, k, buf(ciphertext))
    return new Uint8Array(pt)
  } catch {
    throw new WrCryptoError('DECRYPT', 'authentication failed')
  }
}
