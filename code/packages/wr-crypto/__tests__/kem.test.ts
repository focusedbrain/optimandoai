/**
 * WR-KEM/1: golden vectors (shared with the Python mirror in ops/mail-edge), round trips and
 * negative tests (suite downgrade, stripped or swapped parts, wrong recipient, context binding,
 * header tampering).
 *
 * Regenerate the golden file only on a deliberate format change:
 *   WR_WRITE_VECTORS=1 node scripts/vitest-electron.cjs run packages/wr-crypto/__tests__/kem.test.ts
 * then copy it to ops/mail-edge/tests/vectors/wr-kem-v1.json (both copies are checked for identity).
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  KEM_SUITE,
  aeadOpen,
  aeadSeal,
  b64uDecode,
  b64uEncode,
  canonicalJsonBytes,
  concatBytes,
  decodeKemPublicKeys,
  encodeKemPublicKeys,
  generateKemSeeds,
  hexDecode,
  hexEncode,
  hkdfExtract,
  kemDecapsulate,
  kemEncapsulate,
  kemKid,
  kemPublicKeys,
  kemTranscriptHash,
  mlkem768Encapsulate,
  openItem,
  sealItem,
  sha256,
  utf8,
  x25519PublicKey,
  x25519SharedSecret,
  type KemSeeds,
} from '../src/index'

const VECTORS = path.join(__dirname, 'vectors', 'wr-kem-v1.json')
const PY_COPY = path.join(__dirname, '..', '..', '..', 'ops', 'mail-edge', 'tests', 'vectors', 'wr-kem-v1.json')

const fill = (n: number, b: number) => new Uint8Array(n).fill(b)
const fixedRecipient = (): KemSeeds => ({ x25519: fill(32, 0x21), mlkem768: fill(64, 0x22) })

async function buildVector() {
  const seeds = fixedRecipient()
  const pub = kemPublicKeys(seeds)
  const context = 'WR-KEM/1 test vector|example'
  const ephemeralSeed = fill(32, 0x31)
  const mlkemM = fill(32, 0x32)
  const { block, schedule } = kemEncapsulate(pub, context, { ephemeralSeed, mlkemM })
  // Intermediate values, recomputed independently of kemEncapsulate.
  const E = x25519PublicKey(ephemeralSeed)
  const ssX = x25519SharedSecret(ephemeralSeed, pub.x25519)
  const { ciphertext, sharedSecret: ssM } = mlkem768Encapsulate(pub.mlkem768, mlkemM)
  const th = kemTranscriptHash(context, ciphertext, E, pub)
  const prk = hkdfExtract(th, concatBytes(ssM, ssX))
  const labels = ['capsule', 'inner', 'blob|0']
  const header = { v: 1, type: 'wr.test.sealed', kem: block }
  const aad = canonicalJsonBytes(header)
  const nonce = fill(12, 0x41)
  const plaintext = utf8('WR-KEM/1 test plaintext ü')
  const box = await aeadSeal(schedule.key('capsule'), plaintext, aad, nonce)
  return {
    suite: KEM_SUITE,
    note: 'All inputs are fixed test values. Binary values are lowercase hex unless the member name ends in _b64u.',
    recipient: {
      x25519_seed: hexEncode(seeds.x25519),
      mlkem768_seed_d_z: hexEncode(seeds.mlkem768),
      x25519_public: hexEncode(pub.x25519),
      mlkem768_public_sha256: hexEncode(sha256(pub.mlkem768)),
      public_keys_b64u: encodeKemPublicKeys(pub),
      rkid: kemKid(pub),
    },
    context,
    sender: { ephemeral_x25519_seed: hexEncode(ephemeralSeed), mlkem768_m: hexEncode(mlkemM) },
    intermediate: {
      epk: hexEncode(E),
      ss_x: hexEncode(ssX),
      ss_m: hexEncode(ssM),
      ct_sha256: hexEncode(sha256(ciphertext)),
      th: hexEncode(th),
      prk: hexEncode(prk),
    },
    keys: Object.fromEntries(labels.map((l) => [l, hexEncode(schedule.key(l))])),
    block,
    aead: {
      label: 'capsule',
      header,
      aad_utf8: new TextDecoder().decode(aad),
      nonce: hexEncode(nonce),
      plaintext_utf8: 'WR-KEM/1 test plaintext ü',
      ciphertext_and_tag: hexEncode(b64uDecode(box.ct)),
    },
  }
}

describe('WR-KEM/1 golden vectors', () => {
  it('matches the frozen vector file, and the Python copy is identical', async () => {
    const vector = await buildVector()
    const text = JSON.stringify(vector, null, 1) + '\n'
    if (process.env.WR_WRITE_VECTORS === '1') {
      fs.mkdirSync(path.dirname(VECTORS), { recursive: true })
      fs.writeFileSync(VECTORS, text)
    }
    const frozenText = fs.readFileSync(VECTORS, 'utf8')
    expect(JSON.parse(frozenText)).toEqual(vector)
    expect(fs.readFileSync(PY_COPY, 'utf8')).toBe(frozenText)
  })

  it('the frozen vector decapsulates and opens with the recipient seeds', async () => {
    const v = JSON.parse(fs.readFileSync(VECTORS, 'utf8'))
    const seeds: KemSeeds = { x25519: hexDecode(v.recipient.x25519_seed), mlkem768: hexDecode(v.recipient.mlkem768_seed_d_z) }
    const schedule = kemDecapsulate(v.block, seeds, v.context)
    for (const [label, hex] of Object.entries(v.keys)) expect(hexEncode(schedule.key(label))).toBe(hex)
    const pt = await aeadOpen(
      schedule.key(v.aead.label),
      { nonce: b64uEncode(hexDecode(v.aead.nonce)), ct: b64uEncode(hexDecode(v.aead.ciphertext_and_tag)) },
      utf8(v.aead.aad_utf8),
    )
    expect(new TextDecoder().decode(pt)).toBe(v.aead.plaintext_utf8)
  })

  it('opens an item sealed by the Python mirror (wr_kem.py, randomised ML-KEM encapsulation)', async () => {
    const v = JSON.parse(fs.readFileSync(VECTORS, 'utf8'))
    const seeds: KemSeeds = { x25519: hexDecode(v.recipient.x25519_seed), mlkem768: hexDecode(v.recipient.mlkem768_seed_d_z) }
    const py = JSON.parse(fs.readFileSync(path.join(__dirname, 'vectors', 'wr-kem-v1-python-sealed.json'), 'utf8'))
    const { header, plaintext } = await openItem(py.sealed, seeds, py.context, py.label)
    expect(new TextDecoder().decode(plaintext)).toBe(py.plaintext_utf8)
    expect(header.id).toBe('py-1')
    await expect(openItem(py.sealed, seeds, py.context + 'x', py.label)).rejects.toThrow(/DECRYPT/)
  })
})

describe('WR-KEM/1 round trip', () => {
  const seeds = generateKemSeeds()
  const pub = kemPublicKeys(seeds)

  it('both sides derive the same keys; labels separate keys', () => {
    const { block, schedule } = kemEncapsulate(pub, 'ctx-a')
    const r = kemDecapsulate(block, seeds, 'ctx-a')
    expect(hexEncode(r.key('inner'))).toBe(hexEncode(schedule.key('inner')))
    expect(hexEncode(r.key('inner'))).not.toBe(hexEncode(r.key('capsule')))
  })

  it('two encapsulations to the same key differ (fresh ephemeral and fresh m)', () => {
    const a = kemEncapsulate(pub, 'ctx').block
    const b = kemEncapsulate(pub, 'ctx').block
    expect(a.epk).not.toBe(b.epk)
    expect(a.ct).not.toBe(b.ct)
  })

  it('sealItem / openItem', async () => {
    const sealed = await sealItem(pub, 'wr.item|x', 'item', { v: 1, id: 'abc' }, utf8('hello'))
    const { header, plaintext } = await openItem(JSON.parse(JSON.stringify(sealed)), seeds, 'wr.item|x', 'item')
    expect(new TextDecoder().decode(plaintext)).toBe('hello')
    expect(header.id).toBe('abc')
  })

  it('key set encoding is strict', () => {
    const json = encodeKemPublicKeys(pub)
    expect(kemKid(decodeKemPublicKeys(json))).toBe(kemKid(pub))
    expect(() => decodeKemPublicKeys({ ...json, extra: 'x' })).toThrow()
    expect(() => decodeKemPublicKeys({ x25519: json.x25519 })).toThrow()
    expect(() => decodeKemPublicKeys({ ...json, mlkem768: json.mlkem768.slice(0, -4) })).toThrow()
  })
})

describe('WR-KEM/1 negative tests', () => {
  const seeds = generateKemSeeds()
  const pub = kemPublicKeys(seeds)
  const other = generateKemSeeds()
  const otherPub = kemPublicKeys(other)
  const ctx = 'wr.neg|1'
  const { block } = kemEncapsulate(pub, ctx)
  const rejectsKem = (b: unknown, s = seeds, c = ctx) => expect(() => kemDecapsulate(b, s, c)).toThrow(/KEM/)

  it('rejects another suite, a missing part, extra members, a missing block', () => {
    rejectsKem({ ...block, suite: 'WR-KEM-X25519-v1' })
    const { ct: _ct, ...noCt } = block
    rejectsKem(noCt)
    const { epk: _epk, ...noEpk } = block
    rejectsKem(noEpk)
    rejectsKem({ ...block, extra: 1 })
    rejectsKem(undefined)
    rejectsKem([block])
  })

  it('rejects wrong lengths and non-canonical encodings', () => {
    rejectsKem({ ...block, ct: block.ct.slice(0, -4) })
    rejectsKem({ ...block, epk: block.epk + 'AA' })
    rejectsKem({ ...block, epk: Buffer.from(b64uDecode(block.epk)).toString('base64') })
  })

  it('rejects a block addressed to another key, and a substituted rkid', () => {
    rejectsKem(block, other)
    rejectsKem({ ...block, rkid: kemKid(otherPub) }, seeds)
  })

  it('rejects an all-zero (low-order) ephemeral key', () => {
    expect(() => kemDecapsulate({ ...block, epk: b64uEncode(new Uint8Array(32)) }, seeds, ctx)).toThrow()
  })

  it('a different context, a swapped epk or a swapped ct yields different keys (implicit rejection)', () => {
    const good = kemDecapsulate(block, seeds, ctx).key('k')
    const ne = (s: Uint8Array) => expect(hexEncode(s)).not.toBe(hexEncode(good))
    ne(kemDecapsulate(block, seeds, 'wr.neg|2').key('k'))
    const b2 = kemEncapsulate(pub, ctx).block
    ne(kemDecapsulate({ ...block, epk: b2.epk }, seeds, ctx).key('k'))
    ne(kemDecapsulate({ ...block, ct: b2.ct }, seeds, ctx).key('k'))
  })

  it('openItem rejects header tampering, the wrong label, the wrong context, and member changes', async () => {
    const sealed = await sealItem(pub, ctx, 'item', { v: 1, id: 'abc' }, utf8('secret'))
    const open = (s: unknown, l = 'item', c = ctx) => openItem(s, seeds, c, l)
    await expect(open({ ...sealed, header: { ...sealed.header, id: 'abd' } })).rejects.toThrow(/DECRYPT/)
    await expect(open({ ...sealed, header: { ...sealed.header, extra: 1 } })).rejects.toThrow(/DECRYPT/)
    await expect(open(sealed, 'other')).rejects.toThrow(/DECRYPT/)
    await expect(open(sealed, 'item', 'wr.neg|2')).rejects.toThrow(/DECRYPT/)
    await expect(open({ ...sealed, extra: 1 })).rejects.toThrow(/FORMAT/)
    const { kem: _k, ...noKem } = sealed.header
    await expect(open({ ...sealed, header: noKem })).rejects.toThrow(/KEM/)
    const ct = b64uDecode(sealed.ct)
    ct[0] ^= 1
    await expect(open({ ...sealed, ct: b64uEncode(ct) })).rejects.toThrow(/DECRYPT/)
    await expect(sealItem(pub, ctx, 'item', { kem: 1 } as any, utf8('x'))).rejects.toThrow(/FORMAT/)
  })

  it('rejects empty or oversized context and label', () => {
    expect(() => kemEncapsulate(pub, '')).toThrow(/FORMAT/)
    expect(() => kemEncapsulate(pub, 'x'.repeat(1025))).toThrow(/FORMAT/)
    expect(() => kemDecapsulate(block, seeds, ctx).key('')).toThrow(/FORMAT/)
  })
})
