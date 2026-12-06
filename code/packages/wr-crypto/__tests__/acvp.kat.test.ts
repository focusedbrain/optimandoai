/**
 * NIST ACVP known-answer tests for ML-KEM-768 (FIPS 203) and ML-DSA-65 (FIPS 204).
 * Vectors: __tests__/kat/acvp (see SOURCES.md for URL, date and SHA-256 of every file).
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import {
  hexDecode,
  hexEncode,
  mldsa65Keypair,
  mldsa65Sign,
  mldsa65Verify,
  mlkem768Decapsulate,
  mlkem768Encapsulate,
  mlkem768Keypair,
} from '../src/index'

const dir = path.join(__dirname, 'kat', 'acvp')
const sources = fs.readFileSync(path.join(dir, 'SOURCES.md'), 'utf8')

function load(name: string): any {
  const raw = fs.readFileSync(path.join(dir, name))
  const digest = crypto.createHash('sha256').update(raw).digest('hex')
  const row = sources.split('\n').find((l) => l.includes(`\`${name}\``))
  if (!row || !row.includes(`\`${digest}\``)) {
    throw new Error(`${name}: SHA-256 ${digest} does not match SOURCES.md`)
  }
  return JSON.parse(raw.toString('utf8'))
}

const h = (s: string) => hexDecode(s)
const H = (b: Uint8Array) => hexEncode(b).toUpperCase()

describe('ACVP ML-KEM-768', () => {
  const keyGen = load('ML-KEM-768-keyGen.json')
  const encDec = load('ML-KEM-768-encapDecap.json')

  it('keyGen: (d, z) → (ek, dk)', () => {
    let n = 0
    for (const g of keyGen.testGroups) {
      for (const t of g.tests) {
        const { publicKey, secretKey } = mlkem768Keypair(h(t.d + t.z))
        expect(H(publicKey)).toBe(t.ek)
        expect(H(secretKey)).toBe(t.dk)
        n++
      }
    }
    expect(n).toBe(25)
  })

  it('encapsulation: (ek, m) → (c, k)', () => {
    const g = encDec.testGroups.find((x: any) => x.function === 'encapsulation')
    for (const t of g.tests) {
      const r = mlkem768Encapsulate(h(t.ek), h(t.m))
      expect(H(r.ciphertext)).toBe(t.c)
      expect(H(r.sharedSecret)).toBe(t.k)
    }
    expect(g.tests.length).toBe(25)
  })

  it('decapsulation (incl. implicit rejection): (dk, c) → k', () => {
    const g = encDec.testGroups.find((x: any) => x.function === 'decapsulation')
    for (const t of g.tests) {
      expect(H(mlkem768Decapsulate(h(t.dk), h(t.c)))).toBe(t.k)
    }
    expect(g.tests.length).toBe(10)
  })

  it('encapsulation key check (FIPS 203 §7.2 modulus check)', () => {
    const g = encDec.testGroups.find((x: any) => x.function === 'encapsulationKeyCheck')
    for (const t of g.tests) {
      let ok = true
      try {
        mlkem768Encapsulate(h(t.ek))
      } catch {
        ok = false
      }
      expect(ok).toBe(t.testPassed)
    }
  })

  it('decapsulation key check (FIPS 203 §7.3 hash check)', () => {
    const g = encDec.testGroups.find((x: any) => x.function === 'decapsulationKeyCheck')
    const someCiphertext = new Uint8Array(1088)
    for (const t of g.tests) {
      let ok = true
      try {
        mlkem768Decapsulate(h(t.dk), someCiphertext)
      } catch {
        ok = false
      }
      expect(ok).toBe(t.testPassed)
    }
  })
})

describe('ACVP ML-DSA-65', () => {
  const keyGen = load('ML-DSA-65-keyGen.json')
  const sigGen = load('ML-DSA-65-sigGen.json')
  const sigVer = load('ML-DSA-65-sigVer.json')

  it('keyGen: ξ → (pk, sk)', () => {
    for (const g of keyGen.testGroups) {
      for (const t of g.tests) {
        const { publicKey, secretKey } = mldsa65Keypair(h(t.seed))
        expect(H(publicKey)).toBe(t.pk)
        expect(H(secretKey)).toBe(t.sk)
      }
    }
  })

  it('sigGen, pure external interface with context (deterministic and hedged)', () => {
    let n = 0
    for (const g of sigGen.testGroups.filter((x: any) => x.signatureInterface === 'external')) {
      for (const t of g.tests) {
        const rnd = g.deterministic ? new Uint8Array(32) : h(t.rnd)
        const sig = mldsa65Sign(h(t.sk), h(t.message), h(t.context), rnd)
        expect(H(sig)).toBe(t.signature)
        n++
      }
    }
    expect(n).toBe(30)
  })

  it('sigGen, internal interface (M′ given directly)', () => {
    for (const g of sigGen.testGroups.filter((x: any) => x.signatureInterface === 'internal')) {
      for (const t of g.tests) {
        const opts = g.deterministic ? { extraEntropy: false as const } : { extraEntropy: h(t.rnd) }
        const sig = ml_dsa65.internal.sign(h(t.message), h(t.sk), opts)
        expect(H(sig)).toBe(t.signature)
      }
    }
  })

  it('sigVer, pure external interface with context', () => {
    for (const g of sigVer.testGroups.filter((x: any) => x.signatureInterface === 'external')) {
      for (const t of g.tests) {
        expect(mldsa65Verify(h(t.pk), h(t.message), h(t.signature), h(t.context))).toBe(t.testPassed)
      }
    }
  })

  it('sigVer, internal interface', () => {
    for (const g of sigVer.testGroups.filter((x: any) => x.signatureInterface === 'internal')) {
      for (const t of g.tests) {
        let ok: boolean
        try {
          ok = ml_dsa65.internal.verify(h(t.signature), h(t.message), h(t.pk))
        } catch {
          ok = false
        }
        expect(ok).toBe(t.testPassed)
      }
    }
  })

  it('the KEM object exposes the FIPS 203 sizes', () => {
    expect(ml_kem768.lengths.publicKey).toBe(1184)
    expect(ml_kem768.lengths.cipherText).toBe(1088)
  })
})
