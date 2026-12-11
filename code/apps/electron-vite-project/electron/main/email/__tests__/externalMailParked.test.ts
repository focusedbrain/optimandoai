/**
 * EXTERNAL_MAIL_PARKED (P1, P3, P4): while parked the app starts no mail sync, registers no mail
 * timers, reads and changes no stored account or token, opens no provider connection and sends
 * no mail. Every path fails closed. With the switch off the old start-up behaviour is unchanged.
 *
 * Drives the real registerInboxHandlers / registerEmailHandlers with a minimal DB stand-in and a
 * temporary userData folder holding an email-accounts.json and an email-role-tokens/ file.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const handlers = new Map<string, (...args: any[]) => any>()
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wrdesk-mail-park-'))

vi.mock('electron', () => {
  const noop = () => undefined
  return {
    ipcMain: {
      handle: (ch: string, fn: (...args: any[]) => any) => handlers.set(ch, fn),
      removeHandler: (ch: string) => handlers.delete(ch),
      on: noop,
      once: noop,
      removeAllListeners: noop,
      removeListener: noop,
    },
    app: {
      getPath: () => userData,
      isPackaged: true,
      on: noop,
      getVersion: () => '0.0.0-test',
      whenReady: () => Promise.resolve(),
    },
    BrowserWindow: Object.assign(function BrowserWindow() {}, { getAllWindows: () => [], getFocusedWindow: () => null }),
    safeStorage: { isEncryptionAvailable: () => false, encryptString: noop, decryptString: noop },
    dialog: { showMessageBox: async () => ({ response: 0 }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: { openExternal: async () => undefined },
    Notification: function Notification() {},
    net: { request: noop },
    webContents: { getAllWebContents: () => [] },
  }
})

import {
  EXTERNAL_MAIL_PARKED,
  EXTERNAL_MAIL_PARKED_CODE,
  setExternalMailParkedForTests,
} from '@shared/externalMail/externalMailSwitch'

const accountsFile = path.join(userData, 'email-accounts.json')
const tokenDir = path.join(userData, 'email-role-tokens')
const tokenFile = path.join(tokenDir, 'acct-1__read.json')
/** Matches ExternalMailParkedError by message (vi.resetModules gives each import its own class). */
const PARKED = /E-mail is not available in this build/
const ACCOUNTS_TEXT = JSON.stringify({ accounts: [] })
const TOKEN_TEXT = JSON.stringify({ marker: 'untouched' })

/** DB stand-in: auto-sync is "on" for one account, so the unparked start-up would resume it. */
function makeDb() {
  const stmt = (sql: string) => ({
    get: () => (/auto_sync_enabled = 1/i.test(sql) ? { 1: 1 } : undefined),
    all: () => [],
    run: () => ({ changes: 0, lastInsertRowid: 0 }),
    iterate: function* () {},
    pluck: () => stmt(sql),
    raw: () => stmt(sql),
  })
  return {
    prepare: vi.fn((sql: string) => stmt(sql)),
    exec: () => undefined,
    pragma: () => [],
    transaction: (fn: (...a: any[]) => any) => (...a: any[]) => fn(...a),
    open: true,
  }
}

const MAIL_INTERVALS_MS = [120_000, 10_000, 15_000] // IMAP auto-sync, remote drain, drain watchdog

function captureTimers() {
  const intervals: number[] = []
  const handles: ReturnType<typeof setInterval>[] = []
  const realSetInterval = globalThis.setInterval
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: any, ms?: number, ...rest: any[]) => {
    intervals.push(Number(ms))
    const h = realSetInterval(() => undefined, 1 << 30) // registered but inert
    handles.push(h)
    return h
  }) as any)
  return {
    intervals,
    clear: () => handles.forEach((h) => clearInterval(h)),
  }
}

function snapshotFiles() {
  return {
    accounts: fs.readFileSync(accountsFile, 'utf8'),
    accountsMtime: fs.statSync(accountsFile).mtimeMs,
    token: fs.readFileSync(tokenFile, 'utf8'),
    tokenMtime: fs.statSync(tokenFile).mtimeMs,
    tokenDirEntries: fs.readdirSync(tokenDir).sort(),
  }
}

/** Fresh module loads (vi.resetModules) take seconds under the full parallel run. */
const MODULE_LOAD_TIMEOUT_MS = 30_000

describe('EXTERNAL_MAIL_PARKED — main process', () => {
  let logs: string[]
  let timers: ReturnType<typeof captureTimers>

  beforeEach(() => {
    vi.resetModules()
    handlers.clear()
    fs.writeFileSync(accountsFile, ACCOUNTS_TEXT)
    fs.mkdirSync(tokenDir, { recursive: true })
    fs.writeFileSync(tokenFile, TOKEN_TEXT)
    logs = []
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        logs.push(a.map(String).join(' '))
      })
    }
    timers = captureTimers()
  })

  afterEach(() => {
    timers.clear()
    vi.restoreAllMocks()
    setExternalMailParkedForTests(false)
    // Also here, not only in the test's finally: a test that ran out of time must not leave
    // the remote-changes switch on for the next one.
    delete process.env.WRDESK_ALLOW_REMOTE_MAIL_CHANGES
  })

  it('the switch file sets EXTERNAL_MAIL_PARKED = true', () => {
    expect(EXTERNAL_MAIL_PARKED).toBe(true)
  })

  it('while parked: no mail timers, no auto-sync resume, mail IPC answers "not available", files untouched', async () => {
    setExternalMailParkedForTests(true)
    const before = snapshotFiles()
    const db = makeDb()

    const ipc = await import('../ipc')
    ipc.registerInboxHandlers(() => db as any, null, async () => '')
    ipc.registerEmailHandlers(() => db as any)
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setTimeout(r, 20))

    for (const ms of MAIL_INTERVALS_MS) expect(timers.intervals).not.toContain(ms)
    expect(logs).toEqual(
      expect.arrayContaining([
        '[MAIL_PARK] IMAP auto-sync interval skipped: external mail is parked',
        '[MAIL_PARK] orchestrator remote drain interval skipped: external mail is parked',
        '[MAIL_PARK] orchestrator remote drain watchdog and startup enqueue skipped: external mail is parked',
        '[MAIL_PARK] auto-sync resume at start-up skipped: external mail is parked',
        '[MAIL_PARK] email IPC handlers skipped: external mail is parked',
        '[MAIL_PARK] EmailGateway account load skipped: external mail is parked',
      ]),
    )
    expect(logs.some((l) => l.includes('Resumed auto-sync loop'))).toBe(false)

    expect(await handlers.get('email:listAccounts')!()).toEqual({ ok: true, data: [], parked: true })
    for (const ch of ['email:syncAccount', 'email:sendEmail', 'email:sendBeapEmail', 'email:connectImap', 'email:testConnection']) {
      expect(await handlers.get(ch)!({}, 'acct-1', {})).toMatchObject({ ok: false, code: EXTERNAL_MAIL_PARKED_CODE })
    }

    // P4: stored accounts and tokens are neither read nor changed. The gateway never loaded the
    // account file (no "Loaded N accounts" line), and both files are byte-for-byte unchanged.
    expect(logs.some((l) => l.startsWith('[EmailGateway] Loaded'))).toBe(false)
    expect(snapshotFiles()).toEqual(before)
  }, MODULE_LOAD_TIMEOUT_MS)

  it('while parked: sync, providers, tokens, OAuth, deletions and remote changes all fail closed', async () => {
    setExternalMailParkedForTests(true)
    process.env.WRDESK_ALLOW_REMOTE_MAIL_CHANGES = '1'
    try {
      const { startAutoSync, syncAccountEmails } = await import('../syncOrchestrator')
      expect(() => startAutoSync(makeDb(), 'acct-1', 1_000)).toThrow(PARKED)
      await expect(syncAccountEmails(makeDb(), { accountId: 'acct-1' } as any)).rejects.toThrow(PARKED)

      const { GmailProvider } = await import('../providers/gmail')
      const { OutlookProvider } = await import('../providers/outlook')
      const { ZohoProvider } = await import('../providers/zoho')
      const { ImapProvider } = await import('../providers/imap')
      for (const P of [GmailProvider, OutlookProvider, ZohoProvider, ImapProvider]) {
        const p = new P() as any
        await expect(p.connect({ id: 'acct-1' })).rejects.toThrow(PARKED)
        await expect(p.sendEmail({ to: ['x'], subject: 's', bodyText: 'b' })).rejects.toThrow(PARKED)
      }
      await expect(new GmailProvider().startOAuthFlow()).rejects.toThrow(PARKED)

      const { emailGateway } = await import('../gateway')
      await expect(emailGateway.sendEmail('acct-1', { to: ['x'], subject: 's', bodyText: 'b' } as any)).rejects.toThrow(PARKED)
      await expect(emailGateway.connectImapAccount({} as any)).rejects.toThrow(PARKED)
      expect(await emailGateway.listAccounts()).toEqual([])

      const tokens = await import('../roleScopedTokenStore')
      expect(() => tokens.loadRoleScopedTokens('acct-1', 'read')).toThrow(PARKED)
      expect(() => tokens.saveRoleScopedTokens('acct-1', 'read', {} as any)).toThrow(PARKED)

      const { oauthServerManager } = (await import('../oauth-server')) as any
      if (oauthServerManager?.startOAuthFlow) {
        await expect(oauthServerManager.startOAuthFlow('https://example.invalid', 'gmail')).rejects.toThrow(PARKED)
      }

      const db = makeDb()
      const { executePendingDeletions } = await import('../remoteDeletion')
      expect(await executePendingDeletions(db)).toEqual({ executed: 0, failed: 0 })
      expect(db.prepare).not.toHaveBeenCalled()

      const { remoteMailChangesReadyToSend } = await import('../mailSafetySwitch')
      expect(remoteMailChangesReadyToSend(makeDb())).toBe(false)

      const tokenStoreFiles = fs.readdirSync(tokenDir).sort()
      expect(tokenStoreFiles).toEqual(['acct-1__read.json'])
      expect(fs.readFileSync(tokenFile, 'utf8')).toBe(TOKEN_TEXT)
    } finally {
      delete process.env.WRDESK_ALLOW_REMOTE_MAIL_CHANGES
    }
  }, MODULE_LOAD_TIMEOUT_MS)

  it('switch off: the old start-up behaviour is unchanged (mail timers, real handlers, account load, auto-sync loop)', async () => {
    setExternalMailParkedForTests(false)
    const db = makeDb()

    const ipc = await import('../ipc')
    ipc.registerInboxHandlers(() => db as any, null, async () => '')
    ipc.registerEmailHandlers(() => db as any)
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setTimeout(r, 20))

    expect(timers.intervals).toEqual(expect.arrayContaining(MAIL_INTERVALS_MS))
    expect(logs.some((l) => l.startsWith('[MAIL_PARK]'))).toBe(false)
    expect(logs).toContain('[EmailGateway] Loaded 0 accounts')

    const list = await handlers.get('email:listAccounts')!()
    expect(list.ok).toBe(true)
    expect(list.parked).toBeUndefined()
    expect(list.persistence).toBeDefined()

    const { startAutoSync } = await import('../syncOrchestrator')
    vi.useFakeTimers()
    try {
      const loop = startAutoSync(makeDb(), 'acct-1', 60_000)
      expect(typeof loop.stop).toBe('function')
      loop.stop()
    } finally {
      vi.useRealTimers()
    }

    const { remoteMailChangesReadyToSend } = await import('../mailSafetySwitch')
    expect(remoteMailChangesReadyToSend(makeDb())).toBe(false) // mail safety switch itself still OFF by default
  }, MODULE_LOAD_TIMEOUT_MS)
})
