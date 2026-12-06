/**
 * Mail safety switch: OFF by default; with it off, remote moves / label changes / folder creation /
 * deletes are computed and logged but never sent to the provider.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../sealed-storage/index', () => ({
  prepareSealedOperationalUpdate: (db: { prepare: (sql: string) => unknown }, sql: string) => db.prepare(sql),
}))

const { gatewayMock } = vi.hoisted(() => ({
  gatewayMock: {
    deleteMessage: vi.fn(async () => undefined),
    applyOrchestratorRemoteOperation: vi.fn(async () => ({ ok: true })),
    ensureConnectedForOrchestratorOperation: vi.fn(async () => ({ ok: true })),
    ensureImapLifecycleFoldersForDrain: vi.fn(async () => ({ ok: true, entries: [] })),
    getProviderSync: vi.fn(() => 'gmail'),
    getAccountConfig: vi.fn(),
    listAccounts: vi.fn(async () => []),
  },
}))
vi.mock('../gateway', () => ({ emailGateway: gatewayMock }))

vi.mock('../ingestionOwnership', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ingestionOwnership')>()
  return { ...actual, thisNodeMayPerformRemoteProviderMutations: () => true }
})

import {
  MAIL_SAFETY_CONFIG_KEY,
  MAIL_SAFETY_ENV,
  MAIL_SAFETY_FILE_ENV,
  isRemoteMailChangesEnabled,
  resetMailSafetyLogDedupe,
  setRemoteMailChangesEnabled,
} from '../mailSafetySwitch'
import { executePendingDeletions } from '../remoteDeletion'
import {
  drainOrchestratorRemoteQueueBounded,
  processOrchestratorRemoteQueueBatch,
} from '../inboxOrchestratorRemoteQueue'
import { ImapProvider } from '../providers/imap'

let dir: string
const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const k of [MAIL_SAFETY_ENV, MAIL_SAFETY_FILE_ENV]) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrdesk-mailsafety-'))
  // Point the settings file at an empty temp folder so a developer's real userData never leaks in.
  process.env[MAIL_SAFETY_FILE_ENV] = path.join(dir, 'mail-safety.json')
  resetMailSafetyLogDedupe()
  for (const fn of Object.values(gatewayMock)) fn.mockClear()
})

afterEach(() => {
  for (const k of [MAIL_SAFETY_ENV, MAIL_SAFETY_FILE_ENV]) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

const switchOn = () => {
  process.env[MAIL_SAFETY_ENV] = '1'
}

describe('setting', () => {
  it('is OFF by default', () => {
    expect(isRemoteMailChangesEnabled()).toBe(false)
  })

  it('environment turns it on and off', () => {
    process.env[MAIL_SAFETY_ENV] = 'true'
    expect(isRemoteMailChangesEnabled()).toBe(true)
    process.env[MAIL_SAFETY_ENV] = '0'
    expect(isRemoteMailChangesEnabled()).toBe(false)
  })

  it('settings file turns it on; environment OFF wins over file ON', () => {
    setRemoteMailChangesEnabled(true)
    expect(isRemoteMailChangesEnabled()).toBe(true)
    process.env[MAIL_SAFETY_ENV] = 'off'
    expect(isRemoteMailChangesEnabled()).toBe(false)
  })

  it('setter keeps other keys in the file', () => {
    const file = process.env[MAIL_SAFETY_FILE_ENV]!
    fs.writeFileSync(file, JSON.stringify({ other: 42 }))
    setRemoteMailChangesEnabled(true)
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(raw).toEqual({ other: 42, [MAIL_SAFETY_CONFIG_KEY]: true })
    setRemoteMailChangesEnabled(false)
    expect(isRemoteMailChangesEnabled()).toBe(false)
  })

  it('unknown values and a corrupt file mean OFF', () => {
    process.env[MAIL_SAFETY_ENV] = 'maybe'
    fs.writeFileSync(process.env[MAIL_SAFETY_FILE_ENV]!, '{ not json')
    expect(isRemoteMailChangesEnabled()).toBe(false)
    fs.writeFileSync(process.env[MAIL_SAFETY_FILE_ENV]!, JSON.stringify({ [MAIL_SAFETY_CONFIG_KEY]: 'yes please' }))
    expect(isRemoteMailChangesEnabled()).toBe(false)
  })
})

/** Minimal fake for better-sqlite3: records every statement that is run. */
function fakeDb(handlers: { all?: (sql: string) => unknown[]; get?: (sql: string) => unknown }) {
  const runs: Array<{ sql: string; args: unknown[] }> = []
  return {
    runs,
    prepare(sql: string) {
      return {
        all: (..._a: unknown[]) => handlers.all?.(sql) ?? [],
        get: (..._a: unknown[]) => handlers.get?.(sql),
        run: (...args: unknown[]) => {
          runs.push({ sql, args })
          return { changes: 0 }
        },
      }
    },
  }
}

describe('deletion queue (lifecycle tick final delete)', () => {
  const dueRows = [
    { id: 'dq1', message_id: 'm1', account_id: 'acc', email_message_id: 'e1' },
    { id: 'dq2', message_id: 'm2', account_id: 'acc', email_message_id: 'e2' },
  ]

  it('switch OFF: nothing is sent, rows stay queued, held count reported', async () => {
    const db = fakeDb({ all: () => dueRows })
    const r = await executePendingDeletions(db)
    expect(gatewayMock.deleteMessage).not.toHaveBeenCalled()
    expect(r).toEqual({ executed: 0, failed: 0, held: 2 })
    expect(db.runs).toEqual([])
  })

  it('switch ON: deletions are sent', async () => {
    switchOn()
    const db = fakeDb({ all: () => dueRows })
    const r = await executePendingDeletions(db)
    expect(gatewayMock.deleteMessage).toHaveBeenCalledTimes(2)
    expect(r.executed).toBe(2)
  })
})

describe('orchestrator remote queue (lifecycle moves, auto-sort mirror)', () => {
  const pendingRows = [
    { id: 'q1', message_id: 'm1', account_id: 'acc', email_message_id: 'e1', operation: 'archive', provider_type: 'gmail' },
    { id: 'q2', message_id: 'm2', account_id: 'acc', email_message_id: 'e2', operation: 'pending_delete', provider_type: 'gmail' },
  ]

  it('switch OFF: batch sends nothing and leaves rows untouched', async () => {
    const db = fakeDb({ all: () => pendingRows, get: () => ({ c: 2 }) })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const r = await processOrchestratorRemoteQueueBatch(db)
    const lines = log.mock.calls.map((c) => String(c[0]))
    log.mockRestore()
    expect(gatewayMock.applyOrchestratorRemoteOperation).not.toHaveBeenCalled()
    expect(gatewayMock.ensureConnectedForOrchestratorOperation).not.toHaveBeenCalled()
    expect(db.runs).toEqual([])
    expect(r.processed).toBe(0)
    expect(r.pendingRemaining).toBe(0)
    expect(r.heldBySafetySwitch).toBe(2)
    expect(lines.filter((l) => l.startsWith('[MAIL_SAFETY] held')).length).toBe(2)
  })

  it('switch OFF: held rows are logged once, not on every tick', async () => {
    const db = fakeDb({ all: () => pendingRows, get: () => ({ c: 2 }) })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await processOrchestratorRemoteQueueBatch(db)
    await processOrchestratorRemoteQueueBatch(db)
    const held = log.mock.calls.filter((c) => String(c[0]).startsWith('[MAIL_SAFETY] held')).length
    log.mockRestore()
    expect(held).toBe(2)
  })

  it('switch OFF: bounded drain returns at once without sending', async () => {
    const db = fakeDb({ all: () => pendingRows, get: () => ({ c: 2 }) })
    const t0 = Date.now()
    const r = await drainOrchestratorRemoteQueueBounded(db, { maxMs: 5_000 })
    expect(Date.now() - t0).toBeLessThan(1_000)
    expect(gatewayMock.applyOrchestratorRemoteOperation).not.toHaveBeenCalled()
    expect(r.processedTotal).toBe(0)
    expect(r.pendingRemaining).toBe(2)
    expect(db.runs).toEqual([])
  })
})

describe('IMAP provider', () => {
  function stubbedImap() {
    const p = new ImapProvider() as any
    p.client = {}
    p.config = { id: 'acc', provider: 'imap', email: 'u@example.test' }
    p.listFolders = vi.fn(async () => [])
    p.imapResolveMailboxPath = vi.fn(async (x: string) => x)
    p.imapFindFoldersMatchingLegacyLabel = vi.fn(async (_f: unknown, label: string) =>
      label === 'WRDesk-Archive' ? [{ path: 'WRDesk-Archive' }] : [],
    )
    p.imapOpenBox = vi.fn(async () => undefined)
    p.imapSearchAllUidsInCurrentMailbox = vi.fn(async () => [11, 12, 13])
    p.imapEnsureMailbox = vi.fn(async () => undefined)
    p.imapTryMoveUidWithFallback = vi.fn(async () => undefined)
    return p
  }

  it('consolidation with switch OFF: read-only count, no folder creation, no moves', async () => {
    const p = stubbedImap()
    await p.consolidateLifecycleFolders()
    expect(p.imapEnsureMailbox).not.toHaveBeenCalled()
    expect(p.imapTryMoveUidWithFallback).not.toHaveBeenCalled()
    expect(p.imapOpenBox).toHaveBeenCalledWith('WRDesk-Archive', true)
  })

  it('consolidation with switch ON: folders ensured and messages moved', async () => {
    switchOn()
    const p = stubbedImap()
    await p.consolidateLifecycleFolders()
    expect(p.imapEnsureMailbox).toHaveBeenCalled()
    expect(p.imapTryMoveUidWithFallback).toHaveBeenCalledTimes(3)
  })

  it('explicit dryRun stays a dry run even with the switch ON', async () => {
    switchOn()
    const p = stubbedImap()
    await p.consolidateLifecycleFolders({ dryRun: true })
    expect(p.imapEnsureMailbox).not.toHaveBeenCalled()
    expect(p.imapTryMoveUidWithFallback).not.toHaveBeenCalled()
  })

  it('lifecycle folder validation with switch OFF reports missing folders without creating them', async () => {
    const p = stubbedImap()
    const r = await p.validateLifecycleRemoteBoxes()
    expect(p.imapEnsureMailbox).not.toHaveBeenCalled()
    expect(r.ok).toBe(false)
    expect(r.entries.every((e: { exists: boolean }) => e.exists === false)).toBe(true)
  })
})
