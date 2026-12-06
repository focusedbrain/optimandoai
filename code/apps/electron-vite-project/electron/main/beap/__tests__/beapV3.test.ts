/**
 * BEAP v3 (qBEAP, pBEAP) and PoAE v2: round trips and negative tests (design 3.1, 3.2, 3.10, 7.3).
 */
import { describe, it, expect } from 'vitest'
import {
  b64uDecode,
  b64uEncode,
  generateKemSeeds,
  generateSignerSeeds,
  hybridSignBody,
  kemDecapsulate,
  kemPublicKeys,
  sha256,
  signerKid,
  signerPublicKeys,
  utf8,
  type KemSeeds,
  type SignerSeeds,
} from '@repo/wr-crypto'
import {
  BeapV3Error,
  CHUNK_BYTES,
  MAX_PLAIN_BYTES,
  buildPBeapV3,
  buildQBeapV3,
  openQBeapV3,
  verifyPBeapV3,
  type BeapSigner,
  type OpenQBeapV3Binding,
} from '../beapV3'

const HS = 'hs-test-0001'
const HASH = b64uEncode(sha256(utf8('x')))

function signerFrom(seeds: SignerSeeds): BeapSigner {
  return {
    kid: signerKid(signerPublicKeys(seeds)),
    signBody: (type, version, body) => hybridSignBody(type, version, body, seeds),
  }
}

function parties() {
  const aliceSig = generateSignerSeeds()
  const bobKem = generateKemSeeds()
  return { aliceSig, bobKem, alice: signerFrom(aliceSig) }
}

function bindingFor(aliceSig: SignerSeeds, bobKem: KemSeeds, handshakeId = HS): OpenQBeapV3Binding {
  const keys = signerPublicKeys(aliceSig)
  return {
    handshakeId,
    peerSigKid: signerKid(keys),
    peerSigKeys: keys,
    decapsulate: (block, context) => kemDecapsulate(block, bobKem, context),
  }
}

async function build(p: ReturnType<typeof parties>, extra: Partial<Parameters<typeof buildQBeapV3>[0]> = {}) {
  return buildQBeapV3({
    handshakeId: HS,
    recipientKem: kemPublicKeys(p.bobKem),
    signer: p.alice,
    content: { subject: 'Hello', body: 'secret body ü' },
    inner: { processing_events: [], retention: 'default' },
    templateHash: HASH,
    policyHash: HASH,
    ...extra,
  })
}

const clone = <T,>(v: T): any => JSON.parse(JSON.stringify(v))

async function expectCode(p: Promise<unknown>, code: BeapV3Error['code']) {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof BeapV3Error && e.code === code)
}

describe('qBEAP v3', () => {
  it('round trip: content, attachments over several chunks, inner, PoAE', async () => {
    const p = parties()
    const big = new Uint8Array(CHUNK_BYTES * 2 + 17).map((_, i) => i % 251)
    const pkg = await build(p, {
      attachments: [
        { class: 'original', mime: 'application/pdf', bytes: big },
        { class: 'rendered', mime: 'image/png', bytes: new Uint8Array(0) },
      ],
    })
    expect(pkg.header.version).toBe(3)
    expect(pkg.artefacts[0].chunks).toHaveLength(3)
    expect(pkg.poae?.type).toBe('sender')
    const wire = JSON.stringify(pkg)
    expect(wire).not.toContain('secret body')
    const opened = await openQBeapV3(wire, bindingFor(p.aliceSig, p.bobKem))
    expect(opened.content).toEqual({ subject: 'Hello', body: 'secret body ü' })
    expect(opened.inner).toEqual({ processing_events: [], retention: 'default' })
    expect(Array.from(opened.attachments[0].bytes)).toEqual(Array.from(big))
    expect(opened.attachments[1].bytes.length).toBe(0)
    expect(opened.poae?.package_id).toBe(pkg.header.package_id)
  })

  it('carries no signer key, no plaintext hash, no legacy fields', async () => {
    const pkg = clone(await build(parties()))
    expect(Object.keys(pkg).sort()).toEqual(['artefacts', 'header', 'inner', 'payload', 'poae', 'sig', 'sig_kid', 'sig_suite'])
    expect(Object.keys(pkg.payload).sort()).toEqual(['chunks', 'ct_sha256', 'plain_bytes'])
    expect(pkg.header.purpose).toBe('message')
    expect(JSON.stringify(pkg)).not.toMatch(/publicKey|senderX25519|receiver_binding|fingerprint/)
  })

  it('refuses a package for another handshake', async () => {
    const p = parties()
    const pkg = await build(p)
    await expectCode(openQBeapV3(clone(pkg), bindingFor(p.aliceSig, p.bobKem, 'hs-other')), 'BINDING')
  })

  it('refuses a package signed by a key that is not the pinned peer key', async () => {
    const p = parties()
    const mallory = signerFrom(generateSignerSeeds())
    const pkg = await build(p, { signer: mallory })
    await expectCode(openQBeapV3(clone(pkg), bindingFor(p.aliceSig, p.bobKem)), 'BINDING')
  })

  it('refuses a pinned kid with a substituted key set', async () => {
    const p = parties()
    const pkg = await build(p)
    const b = bindingFor(p.aliceSig, p.bobKem)
    const other = signerPublicKeys(generateSignerSeeds())
    await expectCode(openQBeapV3(clone(pkg), { ...b, peerSigKeys: other }), 'SIGNATURE')
  })

  it('refuses tampered header, sizes, ciphertext and inner', async () => {
    const p = parties()
    const pkg = await build(p)
    const b = bindingFor(p.aliceSig, p.bobKem)

    const t1 = clone(pkg)
    t1.header.created_at += 1
    await expectCode(openQBeapV3(t1, b), 'SIGNATURE')

    const t2 = clone(pkg)
    t2.payload.plain_bytes += 1
    await expectCode(openQBeapV3(t2, b), 'SIGNATURE')

    const t3 = clone(pkg)
    const ct = b64uDecode(t3.payload.chunks[0].ct)
    ct[0] ^= 1
    t3.payload.chunks[0].ct = b64uEncode(ct)
    await expectCode(openQBeapV3(t3, b), 'SIGNATURE')

    const t4 = clone(pkg)
    t4.inner.nonce = b64uEncode(new Uint8Array(12))
    await expectCode(openQBeapV3(t4, b), 'SIGNATURE')

    const t5 = clone(pkg)
    t5.header.purpose = 'sandbox_clone'
    await expectCode(openQBeapV3(t5, b), 'SIGNATURE')
  })

  it('refuses reordered chunks even with the hash list reordered (signature covers the list)', async () => {
    const p = parties()
    const pkg = await build(p, { attachments: [{ class: 'original', mime: 'application/octet-stream', bytes: new Uint8Array(CHUNK_BYTES + 5) }] })
    const t = clone(pkg)
    t.artefacts[0].chunks.reverse()
    await expectCode(openQBeapV3(t, bindingFor(p.aliceSig, p.bobKem)), 'SIGNATURE')
    t.artefacts[0].ct_sha256.reverse()
    await expectCode(openQBeapV3(t, bindingFor(p.aliceSig, p.bobKem)), 'SIGNATURE')
  })

  it('a correctly signed package whose chunk AAD index differs does not decrypt', async () => {
    // Re-sign a package with swapped chunks under the sender key: hashes match, AEAD must still fail.
    const p = parties()
    const pkg = clone(await build(p, { attachments: [{ class: 'original', mime: 'application/octet-stream', bytes: new Uint8Array(CHUNK_BYTES + 5) }] }))
    pkg.artefacts[0].chunks.reverse()
    pkg.artefacts[0].ct_sha256.reverse()
    const { sig: _s, ...rest } = pkg
    const { qbeapSigningBody, QBEAP_TYPE } = await import('../beapV3')
    pkg.sig = p.alice.signBody(QBEAP_TYPE, 3, qbeapSigningBody(rest))
    await expectCode(openQBeapV3(pkg, bindingFor(p.aliceSig, p.bobKem)), 'DECRYPT')
  })

  it('refuses a KEM block for another recipient and a stripped PQ half', async () => {
    const p = parties()
    const pkg = await build(p)
    await expectCode(openQBeapV3(clone(pkg), bindingFor(p.aliceSig, generateKemSeeds())), 'DECRYPT')
    const t = clone(pkg)
    delete t.header.kem.ct
    await expectCode(openQBeapV3(t, bindingFor(p.aliceSig, p.bobKem)), 'SIGNATURE')
  })

  it('refuses unknown members, old versions and duplicate keys', async () => {
    const p = parties()
    const pkg = await build(p)
    const b = bindingFor(p.aliceSig, p.bobKem)
    const t1 = clone(pkg)
    t1.metadata = {}
    await expectCode(openQBeapV3(t1, b), 'FORMAT')
    const t2 = clone(pkg)
    t2.header.version = 2
    await expectCode(openQBeapV3(t2, b), 'FORMAT')
    const wire = JSON.stringify(pkg)
    const dup = wire.replace('"header":{', '"header":{"version":3,')
    await expectCode(openQBeapV3(dup, b), 'FORMAT')
  })

  it('refuses a PoAE record that describes another package, and a stripped PoAE changes the signature', async () => {
    const p = parties()
    const a = await build(p)
    const c = await build(p)
    const b = bindingFor(p.aliceSig, p.bobKem)
    const t = clone(a)
    t.poae = clone(c).poae
    await expectCode(openQBeapV3(t, b), 'SIGNATURE')
    const s = clone(a)
    delete s.poae
    await expectCode(openQBeapV3(s, b), 'SIGNATURE')
  })

  it('enforces size limits at build time', async () => {
    const p = parties()
    await expect(build(p, { attachments: [{ class: 'original', mime: 'x/y', bytes: new Uint8Array(MAX_PLAIN_BYTES + 1) }] })).rejects.toBeInstanceOf(BeapV3Error)
  })
})

describe('pBEAP v3', () => {
  const ref = { kind: 'handshake' as const, handshake_id: HS }

  function buildP(seeds: SignerSeeds) {
    return buildPBeapV3({
      signer: signerFrom(seeds),
      signerRef: ref,
      text: 'Öffentlicher Text — non-ASCII',
      attachments: [{ mime: 'text/plain', bytes: utf8('att') }],
      templateHash: HASH,
      policyHash: HASH,
      processingEvents: [],
    })
  }

  it('round trip against the pinned key', () => {
    const seeds = generateSignerSeeds()
    const pkg = buildP(seeds)
    const keys = signerPublicKeys(seeds)
    const v = verifyPBeapV3(JSON.stringify(pkg), () => ({ kid: signerKid(keys), keys }))
    expect(v.text).toBe('Öffentlicher Text — non-ASCII')
    expect(new TextDecoder().decode(v.attachments[0].bytes)).toBe('att')
  })

  it('unresolved signer is refused (caller shows unverified); key in package is never used', () => {
    const seeds = generateSignerSeeds()
    const pkg = buildP(seeds)
    expect(() => verifyPBeapV3(pkg, () => null)).toThrow(BeapV3Error)
    const other = signerPublicKeys(generateSignerSeeds())
    expect(() => verifyPBeapV3(pkg, () => ({ kid: signerKid(other), keys: other }))).toThrow(/BINDING/)
  })

  it('refuses edited text and attachment data', () => {
    const seeds = generateSignerSeeds()
    const keys = signerPublicKeys(seeds)
    const resolve = () => ({ kid: signerKid(keys), keys })
    const t1 = clone(buildP(seeds))
    t1.payload.text += '!'
    expect(() => verifyPBeapV3(t1, resolve)).toThrow(/SIGNATURE/)
    const t2 = clone(buildP(seeds))
    t2.artefacts[0].data = b64uEncode(utf8('evil'))
    expect(() => verifyPBeapV3(t2, resolve)).toThrow(/SIGNATURE/)
    const t3 = clone(buildP(seeds))
    t3.header.signer = { kind: 'handshake', handshake_id: 'hs-other' }
    expect(() => verifyPBeapV3(t3, resolve)).toThrow(/SIGNATURE/)
  })
})
