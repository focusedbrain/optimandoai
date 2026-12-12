/**
 * The wire contract version of the coordination relay this app is connected to (S3.2, S3.4).
 *
 * The relay states its version in the first frame of every WebSocket session (`relay_hello`) and in
 * GET /health. A relay that states none predates versioning and serves version 1. When the version is
 * one this build does not support, relay actions are refused with one message that names both
 * versions (relayWireContractMismatchMessage), in the place where the action was started: the
 * handshake delivery result, the outbound queue error, the Host AI target list, the relay status chip.
 * It is never reported as a signature error, a round-trip error or "no host".
 */

import {
  RELAY_WIRE_CONTRACT_MISMATCH,
  RELAY_WIRE_CONTRACT_VERSIONS_SUPPORTED,
  relayWireContractMismatchMessage,
  relayWireContractSupported,
} from '@repo/ingestion-core'

declare const __WR_RUNTIME_GIT_COMMIT__: string | undefined

type Seen = {
  /** null: the relay stated no version (unversioned relay, serves version 1). */
  version: number | null
  commit: string | null
  via: 'ws_hello' | 'health'
  at: string
}

let seen: Seen | null = null

function appCommit(): string {
  try {
    return typeof __WR_RUNTIME_GIT_COMMIT__ !== 'undefined' && String(__WR_RUNTIME_GIT_COMMIT__).trim()
      ? String(__WR_RUNTIME_GIT_COMMIT__).trim()
      : 'dev'
  } catch {
    return 'dev'
  }
}

/** Record what a relay stated. Returns whether this build supports it. */
export function recordRelayWireContract(version: unknown, commit: unknown, via: Seen['via']): boolean {
  const v = typeof version === 'number' && Number.isInteger(version) ? version : null
  const c = typeof commit === 'string' && commit.trim() ? commit.trim().slice(0, 64) : null
  const supported = relayWireContractSupported(v === null ? undefined : v)
  const changed = !seen || seen.version !== v || (c !== null && seen.commit !== c)
  seen = { version: v, commit: c ?? (seen?.commit ?? null), via, at: new Date().toISOString() }
  if (changed) {
    const line =
      `[RELAY-WIRE] relay wire_contract_version=${v ?? 'unversioned'} commit=${seen.commit ?? 'unknown'} via=${via} ` +
      `app_supports=${RELAY_WIRE_CONTRACT_VERSIONS_SUPPORTED.join(',')} app_commit=${appCommit()} supported=${supported}`
    if (supported) console.log(line)
    else console.warn(`${line} — ${relayWireContractMismatchMessage(v)}`)
  }
  return supported
}

/** A new relay session started: forget what the previous one stated until it states again. */
export function noteRelaySessionStarted(): void {
  seen = null
}

/** The refusal for relay actions, or null when the relay's version is supported or not known yet. */
export function relayWireContractRefusal(): { code: typeof RELAY_WIRE_CONTRACT_MISMATCH; message: string } | null {
  if (!seen) return null
  if (relayWireContractSupported(seen.version === null ? undefined : seen.version)) return null
  return { code: RELAY_WIRE_CONTRACT_MISMATCH, message: relayWireContractMismatchMessage(seen.version) }
}

/** For diagnostics: the relay's commit and version next to this app's (S3.4). */
export function relayWireContractDiagnostics(): {
  app_commit: string
  app_wire_contract_versions: number[]
  relay_commit: string | null
  relay_wire_contract_version: number | 'unversioned' | null
  relay_wire_contract_seen_via: Seen['via'] | null
  relay_wire_contract_mismatch: string | null
} {
  return {
    app_commit: appCommit(),
    app_wire_contract_versions: [...RELAY_WIRE_CONTRACT_VERSIONS_SUPPORTED],
    relay_commit: seen?.commit ?? null,
    relay_wire_contract_version: seen ? (seen.version ?? 'unversioned') : null,
    relay_wire_contract_seen_via: seen?.via ?? null,
    relay_wire_contract_mismatch: relayWireContractRefusal()?.message ?? null,
  }
}

export function resetRelayWireContractForTests(): void {
  seen = null
}
