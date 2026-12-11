/**
 * Mail safety switch: one setting, OFF by default, that must be ON before the app sends any
 * remote move, label change, folder creation or delete to a mail account.
 *
 * With the switch OFF, the app still computes these actions (lifecycle tick, auto-sort mirror,
 * folder consolidation, deletion queue) and keeps them in their queues, but only logs what it
 * would send. Nothing is sent to the provider.
 *
 * Turning the switch ON does NOT release that backlog: every change computed while the switch was
 * off (queue rows last written before `enabledAt`) is dropped and the count per kind is logged.
 * Only changes computed after the switch was turned on are sent. See {@link remoteMailChangesReadyToSend}.
 * `enabledAt` is stored next to the setting; the setter records the exact moment, otherwise the
 * first check that sees the switch ON records it (so a hand-edited file or env errs on the side
 * of dropping more, never sending more).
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

import { isExternalMailParked } from './externalMailPark'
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

export const MAIL_SAFETY_ENABLED_AT_KEY = 'enabledAt'

function readSettingsFile(filePath: string | null): Record<string, unknown> | null {
  if (!filePath) return null
  try {
    if (!fs.existsSync(filePath)) return null
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function writeSettingsFile(filePath: string, data: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8')
}

function readPersisted(filePath: string | null): boolean | null {
  return parseSwitch(readSettingsFile(filePath)?.[MAIL_SAFETY_CONFIG_KEY])
}

/** True only when the user has turned remote mail changes ON. Default: false. */
export function isRemoteMailChangesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const fromEnv = parseSwitch(env[MAIL_SAFETY_ENV])
  if (fromEnv !== null) return fromEnv
  return readPersisted(getMailSafetyFilePath(env)) === true
}

/**
 * Persist the switch (for a future settings UI / IPC). Keeps other keys in the file.
 * Turning it on records `enabledAt` = now (kept if it was already on); turning it off clears it.
 */
export function setRemoteMailChangesEnabled(enabled: boolean, filePath: string | null = getMailSafetyFilePath()): void {
  if (!filePath) throw new Error('mail safety: no settings path (Electron userData unavailable)')
  const current = readSettingsFile(filePath) ?? {}
  const wasOn = parseSwitch(current[MAIL_SAFETY_CONFIG_KEY]) === true
  current[MAIL_SAFETY_CONFIG_KEY] = enabled
  if (enabled) {
    if (!wasOn || typeof current[MAIL_SAFETY_ENABLED_AT_KEY] !== 'string') {
      current[MAIL_SAFETY_ENABLED_AT_KEY] = new Date().toISOString()
    }
  } else {
    delete current[MAIL_SAFETY_ENABLED_AT_KEY]
  }
  writeSettingsFile(filePath, current)
  memoryEnabledAt = enabled ? (current[MAIL_SAFETY_ENABLED_AT_KEY] as string) : null
}

/** Used only when there is no settings file path (no Electron userData). */
let memoryEnabledAt: string | null = null

/**
 * Observe the switch and return the moment it was turned on (ISO), or null while it is off.
 * Seeing it OFF clears a stored `enabledAt`; seeing it ON without one records "now".
 */
export function getRemoteMailChangesEnabledSince(
  env: Record<string, string | undefined> = process.env,
  now: () => Date = () => new Date(),
): string | null {
  const filePath = getMailSafetyFilePath(env)
  const file = readSettingsFile(filePath)
  const stored = typeof file?.[MAIL_SAFETY_ENABLED_AT_KEY] === 'string' ? (file![MAIL_SAFETY_ENABLED_AT_KEY] as string) : null

  if (!isRemoteMailChangesEnabled(env)) {
    memoryEnabledAt = null
    if (stored && filePath && file) {
      delete file[MAIL_SAFETY_ENABLED_AT_KEY]
      try {
        writeSettingsFile(filePath, file)
      } catch {
        /* best effort */
      }
    }
    return null
  }

  if (stored) return stored
  if (!filePath && memoryEnabledAt) return memoryEnabledAt
  const at = now().toISOString()
  if (filePath) {
    try {
      writeSettingsFile(filePath, { ...(file ?? {}), [MAIL_SAFETY_ENABLED_AT_KEY]: at })
    } catch {
      memoryEnabledAt = at
    }
  } else {
    memoryEnabledAt = at
  }
  console.log(`[MAIL_SAFETY] switch observed ON; changes computed before ${at} will be dropped, not sent`)
  return at
}

export const MAIL_SAFETY_DROPPED_REASON = 'Dropped: computed while the mail safety switch was off'

export interface DroppedHeldRemoteMailChanges {
  /** Orchestrator queue rows (moves / label changes) by operation. */
  byOperation: Record<string, number>
  /** Final deletions from deletion_queue. */
  deletions: number
  total: number
}

/**
 * Drop every queued remote change that was last computed before `enabledAt`:
 * - remote_orchestrator_mutation_queue: pending rows with updated_at < enabledAt → status 'completed'
 *   with {@link MAIL_SAFETY_DROPPED_REASON} (a completed row also stops the "unmirrored" re-enqueue).
 * - deletion_queue: open rows with queued_at < enabledAt → cancelled = 1 (the message stays deleted
 *   locally; nothing is deleted on the server).
 * Logs the count per kind. Idempotent.
 */
export function dropHeldRemoteMailChanges(db: any, enabledAtIso: string, nowIso: string = new Date().toISOString()): DroppedHeldRemoteMailChanges {
  const out: DroppedHeldRemoteMailChanges = { byOperation: {}, deletions: 0, total: 0 }
  if (!db) return out
  try {
    const ops = db
      .prepare(
        `SELECT operation, COUNT(*) AS c FROM remote_orchestrator_mutation_queue
         WHERE status = 'pending' AND updated_at < ? GROUP BY operation`,
      )
      .all(enabledAtIso) as Array<{ operation: string; c: number }>
    if (ops.length > 0) {
      db.prepare(
        `UPDATE remote_orchestrator_mutation_queue
         SET status = 'completed', last_error = ?, updated_at = ?
         WHERE status = 'pending' AND updated_at < ?`,
      ).run(MAIL_SAFETY_DROPPED_REASON, nowIso, enabledAtIso)
      for (const o of ops) {
        out.byOperation[o.operation] = (out.byOperation[o.operation] ?? 0) + o.c
        out.total += o.c
      }
    }
  } catch (e: any) {
    console.warn('[MAIL_SAFETY] could not drop held orchestrator rows:', e?.message ?? e)
  }
  try {
    const del = db
      .prepare(`SELECT COUNT(*) AS c FROM deletion_queue WHERE executed = 0 AND cancelled = 0 AND queued_at < ?`)
      .get(enabledAtIso) as { c: number } | undefined
    const n = del?.c ?? 0
    if (n > 0) {
      db.prepare(
        `UPDATE deletion_queue SET cancelled = 1, execution_error = ?
         WHERE executed = 0 AND cancelled = 0 AND queued_at < ?`,
      ).run(MAIL_SAFETY_DROPPED_REASON, enabledAtIso)
      out.deletions = n
      out.total += n
    }
  } catch (e: any) {
    console.warn('[MAIL_SAFETY] could not drop held deletions:', e?.message ?? e)
  }
  if (out.total > 0) {
    const parts = Object.entries(out.byOperation).map(([op, c]) => `${op}=${c}`)
    if (out.deletions > 0) parts.push(`delete=${out.deletions}`)
    console.log(`[MAIL_SAFETY] switch is on: dropped ${out.total} change(s) held while it was off (not sent): ${parts.join(', ')}`)
  }
  return out
}

/**
 * Call at the start of every path that sends queued remote changes.
 * Switch OFF → false (send nothing). Switch ON → drops the held backlog first, then true.
 */
export function remoteMailChangesReadyToSend(db: any): boolean {
  // EXTERNAL_MAIL_PARKED: nothing reaches a mail server, whatever this switch says.
  if (isExternalMailParked()) return false
  const since = getRemoteMailChangesEnabledSince()
  if (!since) return false
  dropHeldRemoteMailChanges(db, since)
  return true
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
