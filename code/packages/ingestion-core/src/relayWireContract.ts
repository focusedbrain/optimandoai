/**
 * Wire contract of the BEAP coordination relay: the one place that names its version.
 *
 * The relay reports RELAY_WIRE_CONTRACT_VERSION in GET /health (`wire_contract_version`) and in the
 * first frame of every /beap/ws session (`relay_hello`). The version changes only when a route, a
 * field, an error code or a limit that a client sees changes. The contract is pinned by the suite in
 * packages/coordination-service/__tests__/contract; relayWireContract.lock.json records which files
 * define it, and packages/ingestion-core/__tests__/relayWireContract.lock.test.ts fails when one of them changes without a decision
 * (see scripts/relay-wire-contract.cjs).
 *
 * Clients (the desktop app, and the extension through it) accept the versions in
 * RELAY_WIRE_CONTRACT_VERSIONS_SUPPORTED. On any other version they refuse relay actions with
 * relayWireContractMismatchMessage(): one message that names both versions and says that the relay
 * has to be updated. It is never reported as a signature error, a round-trip error or "no host".
 */

/** The version this relay build serves. */
export const RELAY_WIRE_CONTRACT_VERSION = 1

/** The versions this client build can talk to. */
export const RELAY_WIRE_CONTRACT_VERSIONS_SUPPORTED: readonly number[] = [1]

/** Type of the first frame of every relay WebSocket session. */
export const RELAY_HELLO_FRAME_TYPE = 'relay_hello'

/** Error code a client uses when it refuses a relay action because of the wire contract. */
export const RELAY_WIRE_CONTRACT_MISMATCH = 'relay_wire_contract_mismatch'

export type RelayHelloFrame = {
  type: typeof RELAY_HELLO_FRAME_TYPE
  wire_contract_version: number
  /** Build commit of the relay ('unknown' when the build is not stamped). */
  commit: string
}

export function relayHelloFrame(commit: string): RelayHelloFrame {
  return { type: RELAY_HELLO_FRAME_TYPE, wire_contract_version: RELAY_WIRE_CONTRACT_VERSION, commit }
}

/**
 * Whether a client supports the version a relay reported. A relay that reports no version predates
 * versioning; it serves version 1 (the contract the suite pinned before versioning was added).
 */
export function relayWireContractSupported(
  reported: unknown,
  supported: readonly number[] = RELAY_WIRE_CONTRACT_VERSIONS_SUPPORTED,
): boolean {
  if (reported === undefined || reported === null) return supported.includes(1)
  return typeof reported === 'number' && Number.isInteger(reported) && supported.includes(reported)
}

/** The one message shown wherever a relay action was refused because of the wire contract. */
export function relayWireContractMismatchMessage(
  relayVersion: unknown,
  supported: readonly number[] = RELAY_WIRE_CONTRACT_VERSIONS_SUPPORTED,
): string {
  const relay = typeof relayVersion === 'number' ? String(relayVersion) : 'unknown'
  const app = supported.join(', ')
  const relayIsNewer = typeof relayVersion === 'number' && supported.length > 0 && relayVersion > Math.max(...supported)
  return (
    `The coordination relay speaks wire contract version ${relay}; this app supports version ${app}. ` +
    (relayIsNewer
      ? 'This app has to be updated before handshakes, messages and Host AI work over this relay.'
      : 'The relay has to be updated before handshakes, messages and Host AI work over it.')
  )
}
