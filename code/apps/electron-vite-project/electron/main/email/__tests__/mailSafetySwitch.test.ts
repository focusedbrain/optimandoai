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
    forceReconnect: vi.fn(async () => undefined),
    clearOrchestratorTransientAccountError: vi.fn(),
    updateAccount: vi.fn(async () => undefined),
  },
}))
vi.mock('../gateway', () => ({ emailGateway: gatewayMock }))

vi.mock('../ingestionOwnership', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ingestionOwnership')>()
  return { ...actual, thisNodeMayPerformRemoteProviderMutations: () => true }
})

import {
  MAIL_SAFETY_CONFIG_KEY,
  MAIL_SAFETY_DROPPED_REASON,
  MAIL_SAFETY_ENABLED_AT_KEY,
  MAIL_SAFETY_ENV,
  MAIL_SAFETY_FILE_ENV,
  getRemoteMailChangesEnabledSince,
  isRemoteMailChangesEnabled,
  resetMailSafetyLogDedupe,
  setRemoteMailChangesEnabled,
} from '../mailSafetySwitch'

let Database: typeof import('better-sqlite3').default | null = null
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const D = require('better-sqlite3') as typeof import('better-sqlite3').default
  new D(':memory:').close()
  Database = D
} catch {
  Database = null
}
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

  it('setter keeps other keys in the file and records enabledAt only while on', () => {
    const file = process.env[MAIL_SAFETY_FILE_ENV]!
    fs.writeFileSync(file, JSON.stringify({ other: 42 }))
    setRemoteMailChangesEnabled(true)
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(raw.other).toBe(42)
    expect(raw[MAIL_SAFETY_CONFIG_KEY]).toBe(true)
    expect(typeof raw[MAIL_SAFETY_ENABLED_AT_KEY]).toBe('string')
    setRemoteMailChangesEnabled(false)
    expect(isRemoteMailChangesEnabled()).toBe(false)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))[MAIL_SAFETY_ENABLED_AT_KEY]).toBeUndefined()
  })

  it('enabledAt: recorded on first sight of ON (env or hand-edited file), cleared on sight of OFF', () => {
    const file = process.env[MAIL_SAFETY_FILE_ENV]!
    expect(getRemoteMailChangesEnabledSince()).toBeNull()
    process.env[MAIL_SAFETY_ENV] = '1'
    const t1 = getRemoteMailChangesEnabledSince(process.env, () => new Date('2026-12-06T10:00:00.000Z'))
    expect(t1).toBe('2026-12-06T10:00:00.000Z')
    // Stable while it stays on.
    expect(getRemoteMailChangesEnabledSince(process.env, () => new Date('2026-12-06T11:00:00.000Z'))).toBe(t1)
    process.env[MAIL_SAFETY_ENV] = '0'
    expect(getRemoteMailChangesEnabledSince()).toBeNull()
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))[MAIL_SAFETY_ENABLED_AT_KEY]).toBeUndefined()
    process.env[MAIL_SAFETY_ENV] = '1'
    expect(getRemoteMailChangesEnabledSince(process.env, () => new Date('2026-12-06T12:00:00.000Z'))).toBe(
      '2026-12-06T12:00:00.000Z',
    )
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

describe.skipIf(!Database)('turning the switch on drops everything held while it was off (real SQLite)', () => {
  function createDb() {
    const db = new Database!(':memory:')
    db.exec(`
      CREATE TABLE inbox_messages (
        id TEXT PRIMARY KEY, email_message_id TEXT, imap_remote_mailbox TEXT, imap_rfc_message_id TEXT,
        remote_orchestrator_last_error TEXT, remote_deleted INTEGER DEFAULT 0, remote_deleted_at TEXT
      );
      CREATE TABLE deletion_queue (
        id TEXT PRIMARY KEY, message_id TEXT NOT NULL, account_id TEXT NOT NULL, email_message_id TEXT NOT NULL,
        provider_type TEXT NOT NULL, queued_at TEXT NOT NULL, grace_period_ends TEXT NOT NULL,
        executed INTEGER DEFAULT 0, executed_at TEXT, execution_error TEXT, cancelled INTEGER DEFAULT 0
      );
      CREATE TABLE remote_orchestrator_mutation_queue (
        id TEXT PRIMARY KEY, message_id TEXT NOT NULL, account_id TEXT NOT NULL, email_message_id TEXT NOT NULL,
        provider_type TEXT NOT NULL, operation TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','processing','completed','failed')),
        attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        imap_remote_mailbox TEXT, imap_rfc_message_id TEXT,
        UNIQUE(message_id, operation)
      );
    `)
    return db
  }

  function addMessage(db: any, id: string) {
    db.prepare('INSERT INTO inbox_messages (id, email_message_id) VALUES (?, ?)').run(id, 'e-' + id)
  }
  function addDeletion(db: any, id: string, queuedAt: string) {
    addMessage(db, 'msg-' + id)
    db.prepare(
      `INSERT INTO deletion_queue (id, message_id, account_id, email_message_id, provider_type, queued_at, grace_period_ends)
       VALUES (?, ?, 'acc', ?, 'gmail', ?, ?)`,
    ).run(id, 'msg-' + id, 'e-msg-' + id, queuedAt, queuedAt)
  }
  function addOrchestratorRow(db: any, id: string, operation: string, at: string) {
    addMessage(db, 'msg-' + id)
    db.prepare(
      `INSERT INTO remote_orchestrator_mutation_queue
        (id, message_id, account_id, email_message_id, provider_type, operation, status, attempts, created_at, updated_at)
       VALUES (?, ?, 'acc', ?, 'gmail', ?, 'pending', 0, ?, ?)`,
    ).run(id, 'msg-' + id, 'e-msg-' + id, operation, at, at)
  }

  it('held moves, label changes and deletions are dropped and logged per kind; only later changes are sent', async () => {
    const db = createDb()
    const longAgo = '2026-01-01T00:00:00.000Z'

    // 1. Switch OFF: changes are computed and queued, nothing is sent.
    addOrchestratorRow(db, 'o1', 'archive', longAgo)
    addOrchestratorRow(db, 'o2', 'archive', longAgo)
    addOrchestratorRow(db, 'o3', 'pending_delete', longAgo)
    addDeletion(db, 'd1', longAgo)
    addDeletion(db, 'd2', longAgo)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect((await executePendingDeletions(db)).held).toBe(2)
      expect((await processOrchestratorRemoteQueueBatch(db)).heldBySafetySwitch).toBe(3)
      expect(gatewayMock.deleteMessage).not.toHaveBeenCalled()
      expect(gatewayMock.applyOrchestratorRemoteOperation).not.toHaveBeenCalled()

      // 2. Switch ON. Then the app computes one new move and one new deletion.
      setRemoteMailChangesEnabled(true)
      await new Promise((r) => setTimeout(r, 5))
      const after = new Date().toISOString() // computed after the switch went on, already due
      addOrchestratorRow(db, 'o-new', 'pending_review', after)
      addDeletion(db, 'd-new', after)

      // 3. Next tick: the backlog is dropped, only the new changes are sent.
      const del = await executePendingDeletions(db)
      const batch = await processOrchestratorRemoteQueueBatch(db)

      expect(gatewayMock.deleteMessage).toHaveBeenCalledTimes(1)
      expect(gatewayMock.deleteMessage).toHaveBeenCalledWith('acc', 'e-msg-d-new', expect.any(Object))
      expect(del.executed).toBe(1)
      expect(gatewayMock.applyOrchestratorRemoteOperation).toHaveBeenCalledTimes(1)
      expect(gatewayMock.applyOrchestratorRemoteOperation).toHaveBeenCalledWith(
        'acc',
        'e-msg-o-new',
        'pending_review',
        expect.any(Object),
      )
      expect(batch.processed).toBe(1)

      const dropped = db
        .prepare(`SELECT id, status, last_error FROM remote_orchestrator_mutation_queue WHERE id IN ('o1','o2','o3') ORDER BY id`)
        .all() as Array<{ status: string; last_error: string }>
      expect(dropped.every((r) => r.status === 'completed' && r.last_error === MAIL_SAFETY_DROPPED_REASON)).toBe(true)
      const droppedDel = db
        .prepare(`SELECT cancelled, executed, execution_error FROM deletion_queue WHERE id IN ('d1','d2')`)
        .all() as Array<{ cancelled: number; executed: number; execution_error: string }>
      expect(droppedDel.every((r) => r.cancelled === 1 && r.executed === 0 && r.execution_error === MAIL_SAFETY_DROPPED_REASON)).toBe(true)

      // Count per kind is logged.
      const dropLines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('dropped'))
      expect(dropLines.some((l) => l.includes('delete=2'))).toBe(true)
      expect(dropLines.some((l) => l.includes('archive=2') && l.includes('pending_delete=1'))).toBe(true)

      // 4. Later ticks do not resurrect the dropped changes.
      gatewayMock.deleteMessage.mockClear()
      gatewayMock.applyOrchestratorRemoteOperation.mockClear()
      await executePendingDeletions(db)
      await processOrchestratorRemoteQueueBatch(db)
      expect(gatewayMock.deleteMessage).not.toHaveBeenCalled()
      expect(gatewayMock.applyOrchestratorRemoteOperation).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
      db.close()
    }
  })
})
