/**
 * EXTERNAL_MAIL_PARKED: the one switch for external mail (Gmail, Outlook, Zoho, IMAP/SMTP).
 *
 * The value lives in `external-mail-switch.json` beside this file. That file is the only place it
 * is set; build scripts (scripts/prepare-google-oauth-resource.cjs), the Electron main process,
 * the preload, the renderer and the extension all read it from there.
 *
 * While parked (default true):
 *   - the build bundles no Google OAuth client and does not require one;
 *   - the app starts no mail sync, opens no connection to a mail provider, refreshes no mail token
 *     and sends no mail. Every such path fails closed with {@link EXTERNAL_MAIL_PARKED_CODE};
 *   - stored accounts (email-accounts.json) and tokens (email-role-tokens/) are not read, changed
 *     or deleted;
 *   - the UI hides the entry points for connecting or using a mail account.
 *
 * Mail code is not deleted. Setting the JSON value to false restores the previous behaviour.
 */

import externalMailSwitch from './external-mail-switch.json'

/** Value from external-mail-switch.json. Anything other than an explicit `false` counts as parked. */
export const EXTERNAL_MAIL_PARKED: boolean = (externalMailSwitch as { EXTERNAL_MAIL_PARKED?: unknown }).EXTERNAL_MAIL_PARKED !== false

/** Error code / skip reason for every external-mail path held back by the switch. */
export const EXTERNAL_MAIL_PARKED_CODE = 'external_mail_parked' as const

/** User-facing text wherever a mail entry point would have been. */
export const EXTERNAL_MAIL_PARKED_MESSAGE = 'E-mail is not available in this build'

/**
 * Test override. Kept on globalThis so it survives `vi.resetModules()`, and honoured only while
 * Vitest runs (process.env.VITEST); a production build always uses the JSON value.
 */
const TEST_OVERRIDE_KEY = Symbol.for('wrdesk.externalMailParked.testOverride')

function underVitest(): boolean {
  return typeof process !== 'undefined' && !!process.env?.VITEST
}

function readTestOverride(): boolean | null {
  if (!underVitest()) return null
  const v = (globalThis as Record<symbol, unknown>)[TEST_OVERRIDE_KEY]
  return typeof v === 'boolean' ? v : null
}

/** True while external mail is parked. */
export function isExternalMailParked(): boolean {
  return readTestOverride() ?? EXTERNAL_MAIL_PARKED
}

/** Tests only: force the switch on or off; `null` restores the value from the JSON file. */
export function setExternalMailParkedForTests(value: boolean | null): void {
  if (!underVitest()) throw new Error('setExternalMailParkedForTests is for tests only')
  ;(globalThis as Record<symbol, unknown>)[TEST_OVERRIDE_KEY] = value
}

export class ExternalMailParkedError extends Error {
  readonly code = EXTERNAL_MAIL_PARKED_CODE
  constructor(site: string) {
    super(`${EXTERNAL_MAIL_PARKED_MESSAGE} [${site}]`)
    this.name = 'ExternalMailParkedError'
  }
}

/** Standard failure result for paths that return `{ ok/success, error }` instead of throwing. */
export function externalMailParkedResult(): { success: false; ok: false; error: string; code: typeof EXTERNAL_MAIL_PARKED_CODE } {
  return { success: false, ok: false, error: EXTERNAL_MAIL_PARKED_MESSAGE, code: EXTERNAL_MAIL_PARKED_CODE }
}
