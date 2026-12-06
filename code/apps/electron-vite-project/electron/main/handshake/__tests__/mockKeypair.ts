/**
 * Shared test helper for mock handshake record fields.
 *
 * `local_public_key` / `local_private_key` / `counterparty_public_key` are the legacy Ed25519
 * columns of the handshake record. Handshake v4 never reads or writes them (capsules are signed
 * with the per-handshake hybrid key sets in hybridKeyStore); tests that build records with the
 * old columns filled get random placeholder values here.
 */

import { randomBytes } from 'node:crypto'

const hex32 = (): string => randomBytes(32).toString('hex')

const TEST_KEYPAIR = { publicKey: hex32(), privateKey: hex32() }
const TEST_COUNTERPARTY_KEYPAIR = { publicKey: hex32(), privateKey: hex32() }

/**
 * Mock X25519 public key (32 bytes, base64) for normal `handshake.accept` IPC tests.
 * Same shape as the extension’s `senderX25519PublicKeyB64` / `key_agreement.x25519_public_key_b64`.
 */
export const MOCK_EXTENSION_X25519_PUBLIC_B64 = 'dGVzdC14MjU1MTktcHViLWtleS1iNjQ='

export function mockKeypairFields() {
  return {
    local_public_key: TEST_KEYPAIR.publicKey,
    local_private_key: TEST_KEYPAIR.privateKey,
  }
}

export function mockCounterpartyKeypairFields() {
  return {
    counterparty_public_key: TEST_COUNTERPARTY_KEYPAIR.publicKey,
  }
}

export { TEST_KEYPAIR, TEST_COUNTERPARTY_KEYPAIR }
