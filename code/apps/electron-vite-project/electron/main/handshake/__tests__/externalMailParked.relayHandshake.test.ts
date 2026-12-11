/**
 * EXTERNAL_MAIL_PARKED (P6): an internal handshake initiate still pushes through the coordination
 * relay while external mail is parked. The e-mail copy is skipped with one metadata-only log line.
 * Same set-up as ipc.internal.relayPush.test.ts; the e-mail send function is wired exactly as
 * electron/main.ts wires it while parked.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import os from 'node:os'
import Database from 'better-sqlite3'

// Electron `app.getPath` is referenced at module-load time by the email gateway which
// is transitively imported via `../ipc` → `emailTransport` → `messageRouter` → `gateway`.
// Without this mock the file fails to even collect (pre-existing in ipc.handshake.test.ts).
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { handle: () => undefined, on: () => undefined, removeHandler: () => undefined },
  BrowserWindow: class {
    webContents = { send: () => undefined }
    static getAllWindows() {
      return []
    }
  },
}))

const registerHandshakeMock = vi.hoisted(() => vi.fn())

// orchestratorModeStore.getInstanceId drives `getLocalDeviceIdForRelay()` which gates
// the internal-endpoint validation and seeds the initiator's relay device id.
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111'
vi.mock('../../orchestrator/orchestratorModeStore', () => ({
  getInstanceId: vi.fn(() => INSTANCE_ID),
}))

vi.mock('../../p2p/relaySync', () => ({
  registerHandshakeWithRelay: (...args: unknown[]) => registerHandshakeMock(...args),
}))

import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider, setOidcTokenProvider } from '../ipc'
import { buildTestSession } from '../sessionFactory'
import { migrateHandshakeTables } from '../db'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { upsertP2PConfig } from '../../p2p/p2pConfig'
import { clearOutboundAutoDrainTimer, setOutboundQueueAuthRefresh } from '../outboundQueue'
import { setEmailSendFn, _resetEmailSendFn } from '../emailTransport'
import { parkedEmailSend } from '../../email/externalMailPark'
import { setExternalMailParkedForTests } from '@shared/externalMail/externalMailSwitch'

let sqliteAvailable = false
try {
  const probe = new Database(':memory:')
  probe.close()
  sqliteAvailable = true
} catch {
  console.warn('[ipc.internal.relayPush] better-sqlite3 not available — tests skipped')
}

function createRealTestDb(): any {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrateHandshakeTables(db)
  migrateIngestionTables(db)
  return db
}

const PEER_ID = '22222222-2222-4222-8222-222222222222'
const COORD_URL = 'https://coord.example.test'

describe.skipIf(!sqliteAvailable)('EXTERNAL_MAIL_PARKED — handshake.initiate over the relay (P6)', () => {
  let db: any
  let fetchSpy: ReturnType<typeof vi.spyOn>
  let logSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    setExternalMailParkedForTests(true)
    _resetEmailSendFn()
    setEmailSendFn(parkedEmailSend as any)
    db = createRealTestDb()
    fetchSpy = vi.spyOn(globalThis, 'fetch')
    logSpy = vi.spyOn(console, 'log')
    registerHandshakeMock.mockReset()
    registerHandshakeMock.mockResolvedValue({ success: true })
    _resetSSOSessionProvider()
    setOidcTokenProvider(async () => 'test-oidc-token')
    setSSOSessionProvider(() =>
      buildTestSession({ wrdesk_user_id: 'user-int', email: 'user-int@test.com', sub: 'user-int' }),
    )
    upsertP2PConfig(db, { relay_mode: 'local', use_coordination: true, coordination_url: COORD_URL })
  })

  afterEach(() => {
    clearOutboundAutoDrainTimer()
    setOutboundQueueAuthRefresh(undefined)
    setExternalMailParkedForTests(false)
    _resetEmailSendFn()
    vi.restoreAllMocks()
  })

  test('relay push completes (pushed_live); only the coordination relay is contacted; e-mail copy skipped', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )

    const result = (await handleHandshakeRPC(
      'handshake.initiate',
      {
        receiverUserId: 'user-int',
        receiverEmail: 'user-int@test.com',
        fromAccountId: 'acct-alice-1',
        profile_id: 'internal_device',
        device_role: 'host',
        device_name: 'HostBox',
        counterparty_device_id: PEER_ID,
        counterparty_device_role: 'sandbox',
        counterparty_computer_name: 'SandboxBox',
        counterparty_pairing_code: '123456',
        p2pAuthToken: 'test-oidc-token',
      } as any,
      db,
      async () => 'test-oidc-token',
    )) as any

    expect(result.success).toBe(true)
    expect(result.relay_delivery).toBe('pushed_live')
    expect(result.email_sent).toBe(false)

    // Every network call went to the coordination relay; none to a mail provider.
    expect(fetchSpy).toHaveBeenCalled()
    for (const c of fetchSpy.mock.calls) expect(String(c[0]).startsWith(COORD_URL)).toBe(true)

    const sentRow = db
      .prepare(`SELECT status FROM outbound_capsule_queue WHERE handshake_id = ? LIMIT 1`)
      .get(result.handshake_id) as { status: string } | undefined
    expect(sentRow?.status).toBe('sent')

    const lines = logSpy.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.startsWith('[MAIL_PARK] e-mail copy skipped'))
    expect(lines).toEqual(['[MAIL_PARK] e-mail copy skipped: external mail is parked kind=handshake capsule_type=initiate'])
  })
})
