/**
 * Resolve a peer's 6-digit internal pairing code to its orchestrator instance id
 * (== relay device id) via the coordination service.
 *
 * Why this exists: internal initiates that traverse the coordination relay must
 * carry a `receiver_device_id` on the wire and register an `acceptor_device_id`
 * so the relay's same-principal initiate guard
 * (`coordination-service/src/server.ts` initiate block) can resolve a route.
 * The renderer only knows the peer by its 6-digit pairing code, so the main
 * process resolves the code → peer `instance_id` here, scoped to the caller's
 * own account (the server never leaks instance ids across accounts).
 *
 * Fail-closed: every failure returns a typed reason; the internal initiate refuses
 * to build a capsule when the code does not resolve (see `handshake.initiate`).
 * The pairing code is a routing token only (PC-1). This function performs no DB
 * writes and is side-effect free.
 */

import { getP2PConfig } from '../p2p/p2pConfig'

const SIX_DIGITS = /^\d{6}$/

export interface ResolvedPairingPeer {
  instance_id: string
  device_name?: string
}

export type PairingCodeResolveFailureReason =
  /** No device with that code is registered in this account (404, or a malformed code). */
  | 'not_found'
  /** No sign-in token, or the coordination service refused it (401 / 403). */
  | 'unauthenticated'
  /** The coordination service could not be reached (network, timeout, 5xx). */
  | 'offline'
  /** Coordination is off or has no URL on this device (or the ledger is not open). */
  | 'coordination_not_configured'
  /** The service answered, but not with a usable instance id (other status, bad JSON). */
  | 'bad_response'

export type PairingCodeResolveResult =
  | { ok: true; peer: ResolvedPairingPeer }
  | { ok: false; reason: PairingCodeResolveFailureReason; detail: string; status?: number }

export async function resolvePairingCodeViaCoordination(
  db: any,
  pairingCode: string,
  getOidcToken: () => Promise<string | null>,
): Promise<PairingCodeResolveResult> {
  const code = typeof pairingCode === 'string' ? pairingCode.trim() : ''
  if (!SIX_DIGITS.test(code)) {
    return { ok: false, reason: 'not_found', detail: 'the pairing code is not 6 digits' }
  }
  if (!db) {
    return { ok: false, reason: 'coordination_not_configured', detail: 'the handshake database is not open' }
  }

  const config = getP2PConfig(db)
  if (!config.use_coordination) {
    return { ok: false, reason: 'coordination_not_configured', detail: 'coordination is turned off' }
  }
  const coordUrl = config.coordination_url?.trim()
  if (!coordUrl) {
    return { ok: false, reason: 'coordination_not_configured', detail: 'no coordination URL is set' }
  }

  let token: string | null
  try {
    token = await getOidcToken()
  } catch (e) {
    return { ok: false, reason: 'unauthenticated', detail: `no sign-in token (${e instanceof Error ? e.message : String(e)})` }
  }
  if (!token?.trim()) {
    return { ok: false, reason: 'unauthenticated', detail: 'no sign-in token' }
  }

  const base = coordUrl.replace(/\/$/, '')
  const url = `${base}/api/coordination/resolve-pairing-code?code=${encodeURIComponent(code)}`

  let res: Response
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    })
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    console.warn('[PAIRING-RESOLVE] request failed', { reason: 'offline', error: detail })
    return { ok: false, reason: 'offline', detail }
  }

  if (!res.ok) {
    const status = res.status
    const reason: PairingCodeResolveFailureReason =
      status === 404
        ? 'not_found'
        : status === 401 || status === 403
          ? 'unauthenticated'
          : status >= 500
            ? 'offline'
            : 'bad_response'
    console.warn('[PAIRING-RESOLVE] non-200', { status, reason })
    return { ok: false, reason, status, detail: `HTTP ${status}` }
  }

  let body: { instance_id?: unknown; device_name?: unknown }
  try {
    body = (await res.json()) as { instance_id?: unknown; device_name?: unknown }
  } catch {
    return { ok: false, reason: 'bad_response', status: res.status, detail: 'the answer was not JSON' }
  }
  const instanceId = typeof body?.instance_id === 'string' ? body.instance_id.trim() : ''
  if (!instanceId) {
    return { ok: false, reason: 'bad_response', status: res.status, detail: 'the answer had no instance id' }
  }
  return {
    ok: true,
    peer: {
      instance_id: instanceId,
      device_name: typeof body.device_name === 'string' ? body.device_name : undefined,
    },
  }
}

/**
 * The message shown to the user when an internal initiate's pairing code does
 * not resolve. Names the cause and the next step; the .beap download stays an
 * explicit choice, never a silent fallback.
 */
export function pairingCodeResolveFailureMessage(
  displayCode: string,
  failure: { reason: PairingCodeResolveFailureReason; detail: string },
): string {
  switch (failure.reason) {
    case 'not_found':
      return (
        `No device with pairing code ${displayCode} is registered in this account. ` +
        `Check the code in Settings → Orchestrator mode on the other device, and check that the other device is signed in and online.`
      )
    case 'unauthenticated':
      return (
        `The pairing code ${displayCode} could not be looked up because this device is not signed in to the coordination service (${failure.detail}). ` +
        `Sign in again, then send the handshake again.`
      )
    case 'offline':
      return (
        `The pairing code ${displayCode} could not be looked up because the coordination service could not be reached (${failure.detail}). ` +
        `Check this device's internet connection, then try again.`
      )
    case 'coordination_not_configured':
      return (
        `The pairing code ${displayCode} cannot be looked up because the coordination relay is not set up on this device (${failure.detail}). ` +
        `Turn on coordination in Settings, or choose "Email as attachment" to download the .beap file and open it on the other device.`
      )
    case 'bad_response':
      return (
        `The coordination service gave an unexpected answer when looking up pairing code ${displayCode} (${failure.detail}). ` +
        `Try again; if it keeps failing, choose "Email as attachment" to download the .beap file instead.`
      )
  }
}
