/**
 * WR-SIG/1: golden vectors, round trips, and negative tests (downgrade, stripping, substitution,
 * cross-type replay, non-canonical input).
 *
 * Regenerate the golden file only on a deliberate format change:
 *   WR_WRITE_VECTORS=1 node scripts/vitest-electron.cjs run packages/wr-crypto/__tests__/sig.test.ts
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SIG_SUITE,
  b64uDecode,
  b64uEncode,
  decodeSignerPublicKeys,
  encodeSignerPublicKeys,
  generateSignerSeeds,
  hexDecode,
  hexEncode,
  hybridSignBody,
  hybridVerifyBody,
  parseStrictJson,
  signObject,
  signerKid,
  signerPublicKeys,
  signingInput,
  verifyObject,
  type SignerSeeds,
} from '../src/index'

const VECTORS = path.join(__dirname, 'vectors', 'wr-sig-v1.json')

function fixedSeeds(tag: number): SignerSeeds {
  return { ed25519: new Uint8Array(32).fill(tag), mldsa65: new Uint8Array(32).fill(tag + 1) }
}

const TYPE = 'wr.test.object'
const sample = () => ({ a: 1, b: 'text ü', nested: { z: [1, 2, { y: null }], x: true } })

describe('WR-SIG/1 golden vectors (deterministic ML-DSA variant, fixed seeds)', () => {
  it('matches the frozen vector file', () => {
    const seeds = fixedSeeds(0x11)
    const pub = signerPublicKeys(seeds)
    const signed = signObject(TYPE, 1, sample(), seeds, { mldsaRnd: new Uint8Array(32) })
    const { sig, ...body } = signed
    const vector = {
      suite: SIG_SUITE,
      seeds: { ed25519: hexEncode(seeds.ed25519), mldsa65: hexEncode(seeds.mldsa65) },
      public_keys: encodeSignerPublicKeys(pub),
      kid: signerKid(pub),
      type: TYPE,
      version: 1,
      body,
      signing_input_hex: hexEncode(signingInput(TYPE, 1, body)),
      sig,
    }
    if (process.env.WR_WRITE_VECTORS === '1') {
      fs.mkdirSync(path.dirname(VECTORS), { recursive: true })
      fs.writeFileSync(VECTORS, JSON.stringify(vector, null, 1) + '\n')
    }
    const frozen = JSON.parse(fs.readFileSync(VECTORS, 'utf8'))
    expect(vector).toEqual(frozen)
    // and the frozen signature verifies
    verifyObject(TYPE, 1, { ...frozen.body, sig: frozen.sig }, decodeSignerPublicKeys(frozen.public_keys), frozen.kid)
  })

  it('signing input = "WRH1|type|v1|" ‖ canonical JSON (sorted keys, no whitespace)', () => {
    const m = new TextDecoder().decode(signingInput(TYPE, 1, { b: 2, a: [1, { d: 1, c: 'x' }] }))
    expect(m).toBe('WRH1|wr.test.object|v1|{"a":[1,{"c":"x","d":1}],"b":2}')
  })
})

describe('WR-SIG/1 round trip and properties', () => {
  const seeds = generateSignerSeeds()
  const pub = signerPublicKeys(seeds)
  const kid = signerKid(pub)

  it('verifies, also after a JSON round trip that changes key order', () => {
    const signed = signObject(TYPE, 1, sample(), seeds)
    const reverseKeys = (v: any): any =>
      Array.isArray(v)
        ? v.map(reverseKeys)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reverseKeys(v[k])]))
          : v
    const shuffled = reverseKeys(signed)
    expect(JSON.stringify(shuffled)).not.toBe(JSON.stringify(signed))
    verifyObject(TYPE, 1, signed, pub, kid)
    verifyObject(TYPE, 1, parseStrictJson(JSON.stringify(shuffled)) as any, pub, kid)
  })

  it('ML-DSA signing is hedged (two signatures of the same body differ), Ed25519 is deterministic', () => {
    const a = signObject(TYPE, 1, sample(), seeds)
    const b = signObject(TYPE, 1, sample(), seeds)
    expect(a.sig.ed25519).toBe(b.sig.ed25519)
    expect(a.sig.mldsa65).not.toBe(b.sig.mldsa65)
  })

  it('key set encoding is strict', () => {
    const json = encodeSignerPublicKeys(pub)
    expect(signerKid(decodeSignerPublicKeys(json))).toBe(kid)
    expect(() => decodeSignerPublicKeys({ ...json, extra: 'x' })).toThrow()
    expect(() => decodeSignerPublicKeys({ ed25519: json.ed25519 })).toThrow()
    expect(() => decodeSignerPublicKeys({ ...json, ed25519: json.ed25519.slice(0, -2) })).toThrow()
    expect(() => decodeSignerPublicKeys({ ...json, ed25519: json.ed25519 + '=' })).toThrow()
  })
})

describe('WR-SIG/1 negative tests', () => {
  const seeds = generateSignerSeeds()
  const pub = signerPublicKeys(seeds)
  const kid = signerKid(pub)
  const other = generateSignerSeeds()
  const otherPub = signerPublicKeys(other)
  const signed = signObject(TYPE, 1, sample(), seeds)
  const rejects = (obj: any, keys = pub, k = kid, type = TYPE, version = 1) =>
    expect(() => verifyObject(type, version, obj, keys, k)).toThrow(/SIGNATURE/)

  it('rejects a mutated body field', () => {
    rejects({ ...signed, a: 2 })
    rejects({ ...signed, nested: { ...signed.nested, x: false } })
    rejects({ ...signed, added: 1 })
  })

  it('rejects when either half is missing, zeroed, or swapped', () => {
    rejects({ ...signed, sig: { ed25519: signed.sig.ed25519 } })
    rejects({ ...signed, sig: { mldsa65: signed.sig.mldsa65 } })
    rejects({ ...signed, sig: { ...signed.sig, ed25519: b64uEncode(new Uint8Array(64)) } })
    rejects({ ...signed, sig: { ...signed.sig, mldsa65: b64uEncode(new Uint8Array(3309)) } })
    const otherSigned = signObject(TYPE, 1, sample(), other)
    rejects({ ...signed, sig: { ...signed.sig, mldsa65: otherSigned.sig.mldsa65 } })
    rejects({ ...signed, sig: { ...signed.sig, extra: 'x' } })
    rejects({ ...signed, sig: undefined })
  })

  it('rejects a changed suite identifier (downgrade)', () => {
    rejects({ ...signed, sig_suite: 'WR-SIG-ED25519-v1' })
    rejects({ ...signed, sig_suite: undefined })
  })

  it('rejects a different key, a kid mismatch, and a lookup mix-up', () => {
    rejects(signed, otherPub, signerKid(otherPub))
    rejects(signed, pub, signerKid(otherPub))
    // attacker re-signs with own key and claims its own kid: still rejected against the pinned key
    const forged = signObject(TYPE, 1, sample(), other)
    rejects(forged)
  })

  it('rejects cross-type and cross-version replay (domain separation)', () => {
    rejects(signed, pub, kid, 'wr.other.object', 1)
    rejects(signed, pub, kid, TYPE, 2)
  })

  it('rejects non-canonical values and non-canonical encodings', () => {
    rejects({ ...signed, a: 1.5 })
    const sigBytes = b64uDecode(signed.sig.ed25519)
    rejects({ ...signed, sig: { ...signed.sig, ed25519: Buffer.from(sigBytes).toString('base64') } })
  })

  it('hybridSignBody refuses a body without the right suite or kid', () => {
    expect(() => hybridSignBody(TYPE, 1, { x: 1 }, seeds)).toThrow(/FORMAT/)
    expect(() => hybridSignBody(TYPE, 1, { x: 1, sig_suite: SIG_SUITE, sig_kid: signerKid(otherPub) }, seeds)).toThrow(/FORMAT/)
  })

  it('a second signature by another key over the same body (rotation) verifies only with requireBodyKid=false', () => {
    const { sig, ...body } = signed
    // body.sig_kid names the current key; the next key signs the same body.
    expect(() => hybridSignBody(TYPE, 1, body, other)).toThrow(/FORMAT/)
    const sigNext = hybridSignBody(TYPE, 1, body, other, { requireBodyKid: false })
    hybridVerifyBody(TYPE, 1, body, sig, pub, kid)
    hybridVerifyBody(TYPE, 1, body, sigNext, otherPub, signerKid(otherPub), { requireBodyKid: false })
    expect(() => hybridVerifyBody(TYPE, 1, body, sigNext, otherPub, signerKid(otherPub))).toThrow(/SIGNATURE/)
    expect(() => hybridVerifyBody(TYPE, 1, body, sig, otherPub, signerKid(otherPub), { requireBodyKid: false })).toThrow(/SIGNATURE/)
  })
})

describe('strict JSON parser', () => {
  it('rejects duplicate keys, __proto__, floats, unsafe integers, trailing data', () => {
    expect(() => parseStrictJson('{"a":1,"a":2}')).toThrow(/duplicate/)
    expect(() => parseStrictJson('{"x":{"__proto__":{}}}')).toThrow(/__proto__/)
    expect(() => parseStrictJson('{"a":1.0}')).toThrow(/integers/)
    expect(() => parseStrictJson('{"a":1e3}')).toThrow(/integers/)
    expect(() => parseStrictJson('{"a":9007199254740993}')).toThrow(/safe/)
    expect(() => parseStrictJson('{"a":1} x')).toThrow(/trailing/)
    expect(() => parseStrictJson('[' .repeat(100) + ']'.repeat(100))).toThrow(/deep/)
  })

  it('parses ordinary JSON like JSON.parse', () => {
    const text = '{"s":"a\\"b\\u00fc","n":-12,"t":true,"f":false,"z":null,"arr":[1,[2,{}]],"o":{}}'
    expect(parseStrictJson(text)).toEqual(JSON.parse(text))
  })
})

describe('hex helpers', () => {
  it('round trip', () => {
    expect(hexEncode(hexDecode('00ff10'))).toBe('00ff10')
    expect(() => hexDecode('0g')).toThrow()
  })
})
