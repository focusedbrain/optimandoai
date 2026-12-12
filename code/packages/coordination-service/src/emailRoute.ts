/**
 * E-mail routing without e-mail addresses (decision D-A).
 *
 * Where the relay routes by e-mail (a party of a handshake between two companies whose account id
 * is not known yet), it stores a keyed fingerprint instead of the address:
 *   efp<key version>:<HMAC-SHA-256(routing key, "wrdesk-relay/email-route/v1\0" + normalized)>
 * Both sides compute it with the same function: the sender's registration of the other party, and
 * the recipient's own login (from an address the identity provider reports as verified). The
 * address itself is never stored and never logged; it lives only in the request being handled.
 *
 * Routing keys come from one file (COORD_ROUTING_KEY_FILE), outside the database and its backups:
 *   { "active": 2, "keys": { "1": "<base64 of 32 bytes>", "2": "..." } }
 * New fingerprints use the active version; a lookup uses the fingerprint under every version in the
 * file. Because the relay never holds the address, a fingerprint cannot be re-keyed: an old version
 * stays in the file while a handshake row still names a side by a fingerprint under it. Such a row is
 * an invitation: open for INVITATION_OPEN_SECONDS (the initiator can renew it), then closed, and
 * removed CLOSED_INVITATION_KEEP_SECONDS after it closed (handshakeRegistry.ts). Removing a version
 * earlier closes those invitations for good: the invited account can no longer take its side.
 */

import { createHmac } from 'node:crypto'
import fs from 'node:fs'

export const EMAIL_ROUTE_PREFIX = 'efp'
const DOMAIN = 'wrdesk-relay/email-route/v1\0'

export class RoutingKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RoutingKeyError'
  }
}

export type RoutingKeys = {
  readonly active: number
  /** Versions present in the key file, highest first. */
  readonly versions: readonly number[]
  fingerprint(normalized: string): string
  /** The fingerprint under every version, for lookups (active first). */
  candidates(normalized: string): string[]
}

export type EmailNormalization =
  | { ok: true; value: string }
  | { ok: false; reason: 'not_a_string' | 'empty' | 'not_an_address' | 'control_character' }

/**
 * The one normalization of an address for routing: Unicode NFC, surrounding whitespace removed,
 * lower case (locale independent). Exactly one '@' with text on both sides; no control characters.
 */
export function normalizeEmailForRouting(raw: unknown): EmailNormalization {
  if (typeof raw !== 'string') return { ok: false, reason: 'not_a_string' }
  const value = raw.normalize('NFC').trim().toLowerCase()
  if (!value) return { ok: false, reason: 'empty' }
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, reason: 'control_character' }
  const at = value.indexOf('@')
  if (at <= 0 || at !== value.lastIndexOf('@') || at === value.length - 1 || /\s/.test(value)) {
    return { ok: false, reason: 'not_an_address' }
  }
  return { ok: true, value }
}

/** Whether a stored routing value is an e-mail fingerprint (not an account id). */
export function isEmailRoute(value: unknown): value is string {
  return typeof value === 'string' && /^efp\d+:[0-9a-f]{64}$/.test(value)
}

/** Whether a value sent as a user id is an e-mail address (and must become a fingerprint). */
export function looksLikeEmailAddress(value: unknown): boolean {
  return typeof value === 'string' && value.includes('@')
}

/** A user id fit for logs: an account id as is, an address never (only its kind). */
export function routeForLog(value: string | null | undefined): string | null {
  if (value == null) return null
  if (isEmailRoute(value)) return `${value.slice(0, value.indexOf(':') + 9)}…`
  return looksLikeEmailAddress(value) ? '[email address]' : value
}

export function makeRoutingKeys(active: number, keys: ReadonlyMap<number, Buffer>): RoutingKeys {
  if (!keys.has(active)) throw new RoutingKeyError(`routing key file: active version ${active} is not in the file`)
  for (const [v, k] of keys) {
    if (!Number.isInteger(v) || v < 1) throw new RoutingKeyError('routing key file: versions are positive integers')
    if (k.length !== 32) throw new RoutingKeyError(`routing key file: version ${v} is not 32 bytes`)
  }
  const versions = [...keys.keys()].sort((a, b) => b - a)
  const fp = (v: number, normalized: string) =>
    `${EMAIL_ROUTE_PREFIX}${v}:${createHmac('sha256', keys.get(v)!).update(DOMAIN + normalized, 'utf8').digest('hex')}`
  const out: RoutingKeys = {
    active,
    versions,
    fingerprint: (normalized) => fp(active, normalized),
    candidates: (normalized) => [fp(active, normalized), ...versions.filter((v) => v !== active).map((v) => fp(v, normalized))],
  }
  return out
}

/** Read the routing key file. Owner-only on POSIX; nothing of its content appears in an error. */
export function loadRoutingKeys(file: string, platform: NodeJS.Platform = process.platform): RoutingKeys {
  let st: fs.Stats
  try {
    st = fs.statSync(file)
  } catch {
    throw new RoutingKeyError(`routing key file ${file} cannot be read`)
  }
  if (!st.isFile()) throw new RoutingKeyError(`routing key file ${file} is not a file`)
  if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new RoutingKeyError(`routing key file ${file} must be readable by its owner only (mode 0600 or 0400)`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new RoutingKeyError(`routing key file ${file} is not valid JSON`)
  }
  const p = parsed as { active?: unknown; keys?: unknown }
  if (!Number.isInteger(p.active) || typeof p.keys !== 'object' || p.keys === null) {
    throw new RoutingKeyError(`routing key file ${file} needs "active" (a version) and "keys" (version → base64 key)`)
  }
  const keys = new Map<number, Buffer>()
  for (const [v, b64] of Object.entries(p.keys as Record<string, unknown>)) {
    if (typeof b64 !== 'string') throw new RoutingKeyError(`routing key file ${file}: version ${v} is not a string`)
    keys.set(Number(v), Buffer.from(b64, 'base64'))
  }
  return makeRoutingKeys(p.active as number, keys)
}
