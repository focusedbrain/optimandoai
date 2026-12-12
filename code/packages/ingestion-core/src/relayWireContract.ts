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

/**
 * The version this relay build serves.
 *   1: the contract pinned when versioning was added.
 *   2: decision D-A. A user id sent as an e-mail address is stored as its keyed fingerprint and
 *      reached only through a verified address; new refusals 400 invalid_email_route,
 *      403 email_route_mismatch and 403 email_not_verified on /beap/register-handshake.
 *   3: decision D-B. The /beap/ws login token is accepted only in the Authorization header; a
 *      token in the URL (?token=, ?access_token=) closes the socket with 4400 token_in_url_refused.
 *   4: delete on acknowledgement. A beap_ingest_ack whose capsule route is gone (the capsule was
 *      acknowledged and its forwarding stub removed) is answered with a beap_ingest_ack_refused
 *      frame, reason ingest_ack_route_gone. Clients that do not know the frame ignore it.
 */
export const RELAY_WIRE_CONTRACT_VERSION = 4

/**
 * The versions this client build can talk to. The client sends its token in the Authorization
 * header, which every version accepts, sends nothing that version 1 refused, and reads the new
 * refusals of version 2 as a failed registration.
 */
export const RELAY_WIRE_CONTRACT_VERSIONS_SUPPORTED: readonly number[] = [1, 2, 3, 4]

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
