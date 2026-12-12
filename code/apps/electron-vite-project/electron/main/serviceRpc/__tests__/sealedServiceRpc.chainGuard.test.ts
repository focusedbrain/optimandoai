/**
 * Source guard over the sealed service-RPC chain (step 11): every relay flow seals and opens through
 * the one v3 module, and nothing on the chain reads the legacy X25519 handshake field or the device
 * X25519 key.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const mainDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function sources(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue
      out.push(...sources(p))
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
      out.push(p)
    }
  }
  return out
}

const files = sources(mainDir).map((p) => ({ rel: relative(mainDir, p).split('\\').join('/'), src: readFileSync(p, 'utf8') }))

const CHAIN = (rel: string) =>
  rel.startsWith('serviceRpc/') ||
  rel.startsWith('email/ingestionPollTrigger/') ||
  rel.startsWith('email/sandboxDelivery/') ||
  /^internalInference\/(hostAi|sandbox|pendingRequests|policy)/.test(rel)

describe('sealed service RPC chain', () => {
  it('has the chain files the guard expects', () => {
    const rels = files.filter((f) => CHAIN(f.rel)).map((f) => f.rel)
    expect(rels).toEqual(
      expect.arrayContaining([
        'serviceRpc/sealedServiceRpc.ts',
        'email/ingestionPollTrigger/sealedServiceRpcRelayDispatch.ts',
        'internalInference/hostAiSealedInferenceRelaySend.ts',
        'internalInference/hostAiSealedInferenceRelayHandler.ts',
      ]),
    )
  })

  it('never reads the legacy X25519 handshake field or the device X25519 key', () => {
    const offenders = files
      .filter((f) => CHAIN(f.rel))
      .filter((f) => /peer_x25519_public_key_b64|getDeviceX25519KeyPair|local_x25519_private_key/.test(f.src))
      .map((f) => f.rel)
    expect(offenders).toEqual([])
  })

  it('has no second sealer: the old v1/v2 entry points are gone everywhere', () => {
    const offenders = files
      .filter((f) =>
        /sealServiceRpcPayload|openServiceRpcPayload|claimSealedServiceRpcMessage|sealServiceRpcForRelay|requireAuthenticated/.test(f.src),
      )
      .map((f) => f.rel)
    expect(offenders).toEqual([])
  })

  it('opens relay capsules only in the dispatcher', () => {
    const offenders = files
      .filter((f) => f.rel !== 'serviceRpc/sealedServiceRpc.ts' && f.rel !== 'email/ingestionPollTrigger/sealedServiceRpcRelayDispatch.ts')
      .filter((f) => /\bopenServiceRpc\(/.test(f.src))
      .map((f) => f.rel)
    expect(offenders).toEqual([])
  })
})
