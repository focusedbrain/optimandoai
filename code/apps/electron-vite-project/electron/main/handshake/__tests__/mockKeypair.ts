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
