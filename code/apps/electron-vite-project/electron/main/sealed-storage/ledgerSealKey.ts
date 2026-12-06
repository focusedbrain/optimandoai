import { createHmac } from 'crypto'

/**
 * Fixed context string that binds the derived key to sealed inbox storage. v2: the source is
 * the ledger's random DEK (safeStorage-wrapped), no longer the guessable session token.
 */
const LEDGER_SEAL_KEY_INFO = 'ledger-seal-key-v2'

/**
 * Derive the ledger (outer) seal key from the ledger DEK.
 *
 * Pure function: same input → same output. In production the source is the ledger's random,
 * safeStorage-wrapped DEK (handshake/ledger.ts), so the seal key is as secret as the DB key and
 * independent of it (HMAC with its own info string). Tests may pass any string as the source.
 *
 * The outer provider is unbound on SSO logout (closeLedger), so stale rows are never silently
 * decrypted under another account's key.
 */
export function deriveLedgerSealKey(sourceKey: Buffer | string): Buffer {
  return createHmac('sha256', sourceKey)
    .update(LEDGER_SEAL_KEY_INFO)
    .digest()
}
