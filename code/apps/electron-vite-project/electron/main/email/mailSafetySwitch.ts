/**
 * Mail safety switch: one setting, OFF by default, that must be ON before the app sends any
 * remote move, label change, folder creation or delete to a mail account.
 *
 * With the switch OFF, the app still computes these actions (lifecycle tick, auto-sort mirror,
 * folder consolidation, deletion queue) and keeps them in their queues, but only logs what it
 * would send. Nothing is sent to the provider. Queued rows stay pending: turning the switch ON
 * later sends what is still queued.
 *
 * Setting (first match wins):
 *   1. env WRDESK_ALLOW_REMOTE_MAIL_CHANGES = 1/true/on/yes (ON) or 0/false/off/no (OFF)
 *   2. `allowRemoteMailChanges` in `mail-safety.json` under Electron userData
 *      (path overridable with WRDESK_MAIL_SAFETY_FILE)
 *   3. OFF
 *
 * Read fresh on every check, so it can be changed without a restart. No UI yet.
 *
 * Not covered (user-initiated, per message): mark read/unread, flag/unflag, sending mail.
 */

import fs from 'fs'
import path from 'path'
import { app } from 'electron'

export const MAIL_SAFETY_ENV = 'WRDESK_ALLOW_REMOTE_MAIL_CHANGES'
export const MAIL_SAFETY_FILE_ENV = 'WRDESK_MAIL_SAFETY_FILE'
export const MAIL_SAFETY_FILE_NAME = 'mail-safety.json'
export const MAIL_SAFETY_CONFIG_KEY = 'allowRemoteMailChanges'

/** Error / skip reason used when an action is held back by the switch. */
export const MAIL_SAFETY_SWITCH_OFF = 'mail_safety_switch_off' as const
export const MAIL_SAFETY_SWITCH_OFF_MESSAGE =
  'Remote mail changes are disabled (mail safety switch is off). Nothing was changed on the mail server.'

export class RemoteMailChangesDisabledError extends Error {
  readonly code = MAIL_SAFETY_SWITCH_OFF
  constructor(site: string) {
    super(`${MAIL_SAFETY_SWITCH_OFF_MESSAGE} [${site}]`)
    this.name = 'RemoteMailChangesDisabledError'
  }
}

function parseSwitch(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase()
  if (s === '1' || s === 'true' || s === 'on' || s === 'yes') return true
  if (s === '0' || s === 'false' || s === 'off' || s === 'no') return false
  return null
}

export function getMailSafetyFilePath(env: Record<string, string | undefined> = process.env): string | null {
  const explicit = env[MAIL_SAFETY_FILE_ENV]?.trim()
  if (explicit) return explicit
  try {
    const dir = app?.getPath ? app.getPath('userData') : null
    return dir ? path.join(dir, MAIL_SAFETY_FILE_NAME) : null
  } catch {
    return null
  }
}

function readPersisted(filePath: string | null): boolean | null {
  if (!filePath) return null
  try {
    if (!fs.existsSync(filePath)) return null
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>
    return parseSwitch(raw?.[MAIL_SAFETY_CONFIG_KEY])
  } catch {
    return null
  }
}

/** True only when the user has turned remote mail changes ON. Default: false. */
export function isRemoteMailChangesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const fromEnv = parseSwitch(env[MAIL_SAFETY_ENV])
  if (fromEnv !== null) return fromEnv
  return readPersisted(getMailSafetyFilePath(env)) === true
}

/** Persist the switch (for a future settings UI / IPC). Keeps other keys in the file. */
export function setRemoteMailChangesEnabled(enabled: boolean, filePath: string | null = getMailSafetyFilePath()): void {
  if (!filePath) throw new Error('mail safety: no settings path (Electron userData unavailable)')
  let current: Record<string, unknown> = {}
  try {
    if (fs.existsSync(filePath)) current = JSON.parse(fs.readFileSync(filePath, 'utf8')) ?? {}
  } catch {
    current = {}
  }
  current[MAIL_SAFETY_CONFIG_KEY] = enabled
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(current, null, 2), 'utf8')
}

const loggedHeld = new Set<string>()
const LOGGED_HELD_CAP = 5000

/**
 * Log an action that was computed but not sent because the switch is off.
 * Logged once per `key` per process to keep periodic drains quiet.
 */
export function logHeldRemoteMailChange(site: string, key: string, details: Record<string, unknown>): void {
  const k = `${site}:${key}`
  if (loggedHeld.has(k)) return
  if (loggedHeld.size >= LOGGED_HELD_CAP) loggedHeld.clear()
  loggedHeld.add(k)
  console.log(`[MAIL_SAFETY] held (not sent) site=${site} ${JSON.stringify(details)}`)
}

/** Test helper. */
export function resetMailSafetyLogDedupe(): void {
  loggedHeld.clear()
}
