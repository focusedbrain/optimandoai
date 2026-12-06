/**
 * The single canonical signing input.
 *
 * The serializer itself lives in packages/ingestion-core/src/canonical.ts (one implementation;
 * the relays run that package compiled, so it must stay there). wr-crypto re-exports it so every
 * sender and receiver gets it from one import, and adds `signingInput`, the only function any
 * hybrid signature in this system signs or verifies over.
 */
import {
  canonicalJsonBytes,
  canonicalJsonString,
  domainTag,
  signingBytes,
  CanonicalizationError,
  type CanonicalJsonValue,
} from '../../ingestion-core/src/canonical'
import { WrCryptoError } from './bytes.js'

export { canonicalJsonBytes, canonicalJsonString, domainTag, CanonicalizationError }
export type { CanonicalJsonValue }

/**
 * Bytes covered by a hybrid signature:
 *   "WRH1|" type "|v" version "|"  ‖  canonical JSON of `body`
 * `body` is the complete signed object WITHOUT its `sig` member. It must not contain `sig`.
 */
export function signingInput(type: string, version: number, body: Record<string, unknown>): Uint8Array {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new WrCryptoError('FORMAT', 'signed body must be an object')
  }
  if ('sig' in body && body.sig !== undefined) {
    throw new WrCryptoError('FORMAT', 'signed body must not contain sig')
  }
  try {
    return signingBytes(type, version, body as CanonicalJsonValue)
  } catch (e) {
    if (e instanceof CanonicalizationError) throw new WrCryptoError('CANONICAL', e.message)
    throw e
  }
}
