/**
 * Byte helpers shared by every wr-crypto format.
 *
 * Encoding rule for all new wire formats: binary values in JSON are base64url WITHOUT padding.
 * Decoding is strict: wrong alphabet, padding, or a non-canonical final character is rejected, so
 * one byte string has exactly one textual form (no malleability through the encoding).
 */

export class WrCryptoError extends Error {
  readonly code: string
  constructor(code: string, message?: string) {
    super(message ? `${code}: ${message}` : code)
    this.code = code
    this.name = 'WrCryptoError'
  }
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const B64URL_INDEX: Record<string, number> = Object.fromEntries([...B64URL].map((c, i) => [c, i]))

export function b64uEncode(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += B64URL[(n >> 18) & 63] + B64URL[(n >> 12) & 63] + B64URL[(n >> 6) & 63] + B64URL[n & 63]
  }
  const rest = bytes.length - i
  if (rest === 1) {
    const n = bytes[i] << 16
    out += B64URL[(n >> 18) & 63] + B64URL[(n >> 12) & 63]
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    out += B64URL[(n >> 18) & 63] + B64URL[(n >> 12) & 63] + B64URL[(n >> 6) & 63]
  }
  return out
}

/** Strict base64url (no padding) decoder. Throws WrCryptoError('ENCODING') on any deviation. */
export function b64uDecode(text: unknown, expectedLength?: number): Uint8Array {
  if (typeof text !== 'string') throw new WrCryptoError('ENCODING', 'base64url value must be a string')
  if (text.length % 4 === 1) throw new WrCryptoError('ENCODING', 'invalid base64url length')
  const out = new Uint8Array(Math.floor((text.length * 3) / 4))
  let o = 0
  let i = 0
  const val = (c: string): number => {
    const v = B64URL_INDEX[c]
    if (v === undefined) throw new WrCryptoError('ENCODING', 'invalid base64url character')
    return v
  }
  for (; i + 3 < text.length; i += 4) {
    const n = (val(text[i]) << 18) | (val(text[i + 1]) << 12) | (val(text[i + 2]) << 6) | val(text[i + 3])
    out[o++] = (n >> 16) & 255
    out[o++] = (n >> 8) & 255
    out[o++] = n & 255
  }
  const rest = text.length - i
  if (rest === 2) {
    const a = val(text[i])
    const b = val(text[i + 1])
    if (b & 15) throw new WrCryptoError('ENCODING', 'non-canonical base64url')
    out[o++] = ((a << 18) | (b << 12)) >> 16
  } else if (rest === 3) {
    const a = val(text[i])
    const b = val(text[i + 1])
    const c = val(text[i + 2])
    if (c & 3) throw new WrCryptoError('ENCODING', 'non-canonical base64url')
    const n = (a << 18) | (b << 12) | (c << 6)
    out[o++] = (n >> 16) & 255
    out[o++] = (n >> 8) & 255
  }
  const result = out.subarray(0, o)
  if (expectedLength !== undefined && result.length !== expectedLength) {
    throw new WrCryptoError('LENGTH', `expected ${expectedLength} bytes, got ${result.length}`)
  }
  return result
}

export function hexEncode(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += b.toString(16).padStart(2, '0')
  return s
}

export function hexDecode(hex: string): Uint8Array {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new WrCryptoError('ENCODING', 'invalid hex')
  }
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16)
  return out
}

const encoder = new TextEncoder()
export function utf8(text: string): Uint8Array {
  return encoder.encode(text)
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let len = 0
  for (const p of parts) len += p.length
  const out = new Uint8Array(len)
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

/** 4-byte big-endian length prefix followed by the bytes (used in transcript hashes). */
export function lengthPrefixed(bytes: Uint8Array): Uint8Array {
  if (bytes.length > 0xffffffff) throw new WrCryptoError('LENGTH', 'value too long')
  const out = new Uint8Array(4 + bytes.length)
  new DataView(out.buffer).setUint32(0, bytes.length, false)
  out.set(bytes, 4)
  return out
}

/** Length-constant comparison for equal-length inputs. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

export function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0
  for (const b of bytes) acc |= b
  return acc === 0
}

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n)
  globalThis.crypto.getRandomValues(out)
  return out
}
