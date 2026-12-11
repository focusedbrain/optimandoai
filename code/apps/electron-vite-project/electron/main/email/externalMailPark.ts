/**
 * Main-process guards for EXTERNAL_MAIL_PARKED (the switch lives in
 * packages/shared/src/externalMail/external-mail-switch.json).
 *
 * While parked every external-mail path fails closed: no fallback, no retry. Log lines carry the
 * call site only, never addresses, subjects, bodies or credentials.
 */

import {
  EXTERNAL_MAIL_PARKED_CODE,
  EXTERNAL_MAIL_PARKED_MESSAGE,
  ExternalMailParkedError,
  externalMailParkedResult,
  isExternalMailParked,
} from '../../../../../packages/shared/src/externalMail/externalMailSwitch'

export { EXTERNAL_MAIL_PARKED_CODE, EXTERNAL_MAIL_PARKED_MESSAGE, ExternalMailParkedError, externalMailParkedResult, isExternalMailParked }

const loggedSites = new Set<string>()

/** Logs once per call site per process: `[MAIL_PARK] <site> skipped: external mail is parked`. */
export function logExternalMailParked(site: string): void {
  if (loggedSites.has(site)) return
  loggedSites.add(site)
  console.log(`[MAIL_PARK] ${site} skipped: external mail is parked`)
}

/** Throws {@link ExternalMailParkedError} (and logs once) while external mail is parked. */
export function assertExternalMailNotParked(site: string): void {
  if (!isExternalMailParked()) return
  logExternalMailParked(site)
  throw new ExternalMailParkedError(site)
}

/** Tests only. */
export function resetExternalMailParkLogForTests(): void {
  loggedSites.clear()
}

/**
 * Stand-in for the e-mail send function of the handshake / BEAP e-mail transport while parked.
 * Sends nothing. Logs one line per skipped copy with metadata only (kind and capsule type; no
 * address, subject text, body or account).
 */
export async function parkedEmailSend(
  _accountId: string,
  payload: { subject?: string; attachments?: unknown[] },
): Promise<{ success: false; error: string }> {
  const m = /^BEAP Handshake: (\S+)/.exec(payload?.subject ?? '')
  const meta = m ? `kind=handshake capsule_type=${m[1]}` : `kind=beap-package attachments=${payload?.attachments?.length ?? 0}`
  console.log(`[MAIL_PARK] e-mail copy skipped: external mail is parked ${meta}`)
  return { success: false, error: EXTERNAL_MAIL_PARKED_MESSAGE }
}
