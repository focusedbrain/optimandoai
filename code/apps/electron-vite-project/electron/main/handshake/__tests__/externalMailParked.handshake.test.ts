/**
 * EXTERNAL_MAIL_PARKED (P6): handshakes by file keep working while external mail is parked.
 * The e-mail copy is skipped with one log line carrying metadata only; nothing is sent.
 *
 * The e-mail send function is wired exactly as electron/main.ts wires it while parked
 * (`parkedEmailSend`). No handshake code is mocked.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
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
import type { SSOSession } from '../types'
import { parkedEmailSend } from '../../email/externalMailPark'
import { setExternalMailParkedForTests } from '@shared/externalMail/externalMailSwitch'

function aliceSession(): SSOSession {
  return buildTestSession({ wrdesk_user_id: 'alice-001', email: 'alice@company.com', sub: 'alice-001' })
}

function bobSession(): SSOSession {
  return buildTestSession({ wrdesk_user_id: 'bob-001', email: 'bob@partner.com', sub: 'bob-001' })
}

function parkLines(spy: ReturnType<typeof vi.spyOn>): string[] {
  return spy.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.startsWith('[MAIL_PARK] e-mail copy skipped'))
}

describe('EXTERNAL_MAIL_PARKED — handshake by file (P6)', () => {
  let aliceDb: ReturnType<typeof createHandshakeTestDb>
  let bobDb: ReturnType<typeof createHandshakeTestDb>
  let logSpy: ReturnType<typeof vi.spyOn>
  const sendSpy = vi.fn(parkedEmailSend)

  beforeEach(() => {
    installInMemoryConnectOffers()
    setExternalMailParkedForTests(true)
    aliceDb = createHandshakeTestDb()
    migrateIngestionTables(aliceDb)
    bobDb = createHandshakeTestDb()
    migrateIngestionTables(bobDb)
    _resetSSOSessionProvider()
    _resetEmailSendFn()
    sendSpy.mockClear()
    setEmailSendFn(sendSpy as any)
    logSpy = vi.spyOn(console, 'log')
  })

  afterEach(() => {
    uninstallInMemoryConnectOffers()
    setExternalMailParkedForTests(false)
    _resetEmailSendFn()
    logSpy.mockRestore()
  })

  test('initiate by file → upload → accept completes; the accept e-mail copy is skipped and logged', async () => {
    const alice = aliceSession()
    const bob = bobSession()

    setSSOSessionProvider(() => alice)
    const build = await handleHandshakeRPC(
      'handshake.buildForDownload',
      { receiverUserId: 'bob-001', receiverEmail: 'bob@partner.com' },
      aliceDb,
    )
    expect(build.success).toBe(true)

    const upload = await submitCapsuleThroughConsentGate(build.capsule_json, bobDb, bob, { channelId: 'test' })
    expect(upload.success).toBe(true)

    const core = JSON.parse(build.capsule_json).core
    setSSOSessionProvider(() => bob)
    const accept = await handleHandshakeRPC(
      'handshake.accept',
      { handshake_id: core.handshake_id, sharing_mode: 'reciprocal', fromAccountId: 'acct-bob-1' },
      bobDb,
    )
    expect(accept.success).toBe(true)
    expect(accept.email_sent).toBe(false)
    expect(bobDb.getHandshake(core.handshake_id).state).toBe(HandshakeState.ACCEPTED)

    const lines = parkLines(logSpy)
    expect(lines).toEqual(['[MAIL_PARK] e-mail copy skipped: external mail is parked kind=handshake capsule_type=accept'])
    // Metadata only: no address, account or handshake id in the line.
    expect(lines[0]).not.toMatch(/@|acct-|hs-/)
  })

  test('initiate with a mail account named completes locally; the e-mail copy is skipped', async () => {
    setSSOSessionProvider(() => aliceSession())
    const result = await handleHandshakeRPC(
      'handshake.initiate',
      { receiverUserId: 'bob-001', receiverEmail: 'bob@partner.com', fromAccountId: 'acct-alice-1' },
      aliceDb,
    )
    expect(result.success).toBe(true)
    expect(result.email_sent).toBe(false)
    expect(aliceDb.getHandshake(result.handshake_id).state).toBe(HandshakeState.PENDING_ACCEPT)
    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect(parkLines(logSpy)).toEqual(['[MAIL_PARK] e-mail copy skipped: external mail is parked kind=handshake capsule_type=initiate'])
  })
})
