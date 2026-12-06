/**
 * Entry for scripts/check-bundles.mjs. Bundled by Vite exactly like the desktop main bundle and
 * the extension resolve `@repo/wr-crypto`; the bundle then checks itself against the frozen
 * golden vectors. Any other noble version or a broken bundle fails here.
 */
import {
  KEM_SUITE,
  SIG_SUITE,
  b64uDecode,
  decodeSignerPublicKeys,
  generateKemSeeds,
  hexDecode,
  hexEncode,
  kemDecapsulate,
  kemPublicKeys,
  openItem,
  sealItem,
  utf8,
  verifyObject,
} from '@repo/wr-crypto'
import kemVector from '../__tests__/vectors/wr-kem-v1.json'
import sigVector from '../__tests__/vectors/wr-sig-v1.json'

export async function runProbe(): Promise<string> {
  // WR-SIG/1: the frozen hybrid signature verifies (Ed25519 + ML-DSA-65).
  verifyObject(
    sigVector.type,
    sigVector.version,
    { ...sigVector.body, sig: sigVector.sig },
    decodeSignerPublicKeys(sigVector.public_keys),
    sigVector.kid,
  )
  // WR-KEM/1: the frozen block yields the frozen keys (X25519 + ML-KEM-768 decapsulation).
  const seeds = { x25519: hexDecode(kemVector.recipient.x25519_seed), mlkem768: hexDecode(kemVector.recipient.mlkem768_seed_d_z) }
  const schedule = kemDecapsulate(kemVector.block, seeds, kemVector.context)
  for (const [label, hex] of Object.entries(kemVector.keys)) {
    if (hexEncode(schedule.key(label)) !== hex) throw new Error('WR-KEM/1 key mismatch for ' + label)
  }
  if (b64uDecode(kemVector.block.ct).length !== 1088) throw new Error('ct length')
  // Fresh round trip (randomness + WebCrypto AES-GCM available in this runtime).
  const r = generateKemSeeds()
  const sealed = await sealItem(kemPublicKeys(r), 'probe', 'item', { v: 1 }, utf8('ok'))
  const { plaintext } = await openItem(JSON.parse(JSON.stringify(sealed)), r, 'probe', 'item')
  if (new TextDecoder().decode(plaintext) !== 'ok') throw new Error('round trip')
  return `${SIG_SUITE} + ${KEM_SUITE}: OK`
}
