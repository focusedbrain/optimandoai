/**
 * Item F — the post-accept relay flow never ends silently.
 *
 * Before: when the relay refused the accept-side registration, the accept capsule
 * was never queued (the initiator never learned of the acceptance) and the only
 * trace was a console line. Now the accept is still queued (the outbound queue
 * re-registers on a stale-registry 403 and retries), context_sync waits with
 * context_sync_pending, and the handshake carries a step_issue naming the cause.
 * A throw inside the flow is caught and recorded the same way.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'

const registerMock = vi.hoisted(() => vi.fn())

vi.mock('../../p2p/relaySync', () => ({
  registerHandshakeWithRelay: (...args: unknown[]) => registerMock(...args),
}))

/** Handshake ids of rows inserted into outbound_capsule_queue on this db (the real enqueue runs). */
function captureQueueInserts(db: { prepare: (sql: string) => any }): { ids: string[]; reset: () => void } {
  const ids: string[] = []
  const orig = db.prepare.bind(db)
  db.prepare = (sql: string) => {
    const stmt = orig(sql)
    if (/INSERT INTO outbound_capsule_queue/.test(sql) && stmt && typeof stmt.run === 'function') {
      const run = stmt.run.bind(stmt)
      stmt.run = (...args: unknown[]) => {
        ids.push(String(args[0]))
        return run(...args)
      }
    }
    return stmt
  }
  return { ids, reset: () => { ids.length = 0 } }
}

import { buildTestSession } from '../sessionFactory'
import { createHandshakeTestDb } from './handshakeTestDb'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import {
  installInMemoryConnectOffers,
  uninstallInMemoryConnectOffers,
  submitCapsuleThroughConsentGate,
} from './connectOfferConsentTestKit'
import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider } from '../ipc'
import { setEmailSendFn, _resetEmailSendFn } from '../emailTransport'
import { HandshakeState } from '../types'
import { getHandshakeStepIssue, _resetHandshakeStepIssuesForTests } from '../handshakeStepIssues'
import { getP2PConfig } from '../../p2p/p2pConfig'

const alice = () => buildTestSession({ wrdesk_user_id: 'alice-001', email: 'alice@company.com', sub: 'alice-001' })
const bob = () => buildTestSession({ wrdesk_user_id: 'bob-001', email: 'bob@partner.com', sub: 'bob-001' })

const flush = () => new Promise((r) => setTimeout(r, 50))

describe('post-accept relay flow — no silent ending', () => {
  let aliceDb: ReturnType<typeof createHandshakeTestDb>
  let bobDb: ReturnType<typeof createHandshakeTestDb>
  const sent: string[] = []
  let bobQueue: { ids: string[]; reset: () => void }

  beforeEach(() => {
    installInMemoryConnectOffers()
    _resetHandshakeStepIssuesForTests()
    registerMock.mockReset()
    registerMock.mockResolvedValue({ success: true })
    aliceDb = createHandshakeTestDb()
    migrateIngestionTables(aliceDb)
    bobDb = createHandshakeTestDb()
    migrateIngestionTables(bobDb)
    bobQueue = captureQueueInserts(bobDb as never)
    sent.length = 0
    _resetSSOSessionProvider()
    _resetEmailSendFn()
    setEmailSendFn(vi.fn().mockImplementation(async (_a: unknown, payload: { bodyText: string }) => {
      sent.push(payload.bodyText)
      return { success: true, messageId: `m-${sent.length}` }
    }))
  })
  afterEach(() => {
    uninstallInMemoryConnectOffers()
    _resetEmailSendFn()
  })

  async function acceptedOnBob(): Promise<string> {
    // The post-accept relay flow runs only with coordination on.
    expect(getP2PConfig(bobDb as never).use_coordination).toBe(true)
    setSSOSessionProvider(() => alice())
    const init = (await handleHandshakeRPC(
      'handshake.initiate',
      { receiverUserId: 'bob-001', receiverEmail: 'bob@partner.com', fromAccountId: 'acct-alice-1' },
      aliceDb,
    )) as { success: boolean; handshake_id: string }
    expect(init.success).toBe(true)
    await flush()
    const sub = await submitCapsuleThroughConsentGate(sent[0], bobDb, bob(), { channelId: 'email:test' })
    expect(sub.success).toBe(true)
    bobQueue.reset()
    registerMock.mockReset()
    registerMock.mockResolvedValue({ success: true })
    return init.handshake_id
  }

  test('registration refused: accept still queued, context_sync pending, step_issue names the cause', async () => {
    const id = await acceptedOnBob()
    registerMock.mockResolvedValue({ success: false, error: 'HTTP 400 missing acceptor device id' })
    setSSOSessionProvider(() => bob())
    const acc = (await handleHandshakeRPC(
      'handshake.accept',
      { handshake_id: id, sharing_mode: 'reciprocal', fromAccountId: 'acct-bob-1' },
      bobDb,
    )) as { success: boolean }
    expect(acc.success).toBe(true)
    expect(bobDb.getHandshake(id)?.state).toBe(HandshakeState.ACCEPTED)
    await flush()

    expect(registerMock).toHaveBeenCalledTimes(1)
    // The accept capsule was queued for the initiator (before: dropped).
    expect(bobQueue.ids.filter((x) => x === id).length).toBe(1)
    // context_sync waits visibly.
    expect(Boolean(bobDb.getHandshake(id)?.context_sync_pending)).toBe(true)
    // The row says why.
    const issue = getHandshakeStepIssue(id)
    expect(issue?.step).toBe('accept_relay_registration')
    expect(issue?.message).toContain('HTTP 400 missing acceptor device id')
    expect(issue?.message).toContain('Your acceptance is queued')
  })

  test('a throw inside the flow is caught and recorded as post_accept', async () => {
    const id = await acceptedOnBob()
    registerMock.mockRejectedValue(new Error('relay socket closed'))
    setSSOSessionProvider(() => bob())
    const acc = (await handleHandshakeRPC(
      'handshake.accept',
      { handshake_id: id, sharing_mode: 'reciprocal', fromAccountId: 'acct-bob-1' },
      bobDb,
    )) as { success: boolean }
    expect(acc.success).toBe(true)
    await flush()
    const issue = getHandshakeStepIssue(id)
    expect(issue?.step).toBe('post_accept')
    expect(issue?.message).toContain('relay socket closed')
  })

  test('registration ok: accept queued, no step_issue', async () => {
    const id = await acceptedOnBob()
    registerMock.mockResolvedValue({ success: true })
    setSSOSessionProvider(() => bob())
    await handleHandshakeRPC('handshake.accept', { handshake_id: id, sharing_mode: 'reciprocal', fromAccountId: 'acct-bob-1' }, bobDb)
    await flush()
    expect(bobQueue.ids.filter((x) => x === id).length).toBeGreaterThanOrEqual(1)
    expect(getHandshakeStepIssue(id)).toBeNull()
  })
})
