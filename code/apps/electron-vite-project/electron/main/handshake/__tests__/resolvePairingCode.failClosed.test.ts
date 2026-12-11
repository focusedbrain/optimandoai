/**
 * Item C — pairing-code resolution returns a typed reason, and an internal
 * initiate whose code does not resolve fails closed: success:false with a message
 * per reason, and no capsule built, no handshake row, no queue entry, no relay
 * registration. Also item B on the main side: a failed relay registration is
 * reported as relay_delivery=coordination_unavailable with relay_error.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import os from 'node:os'
import Database from 'better-sqlite3'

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
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111'
const PEER_ID = '22222222-2222-4222-8222-222222222222'
vi.mock('../../orchestrator/orchestratorModeStore', () => ({
  getInstanceId: vi.fn(() => INSTANCE_ID),
  getPairingCode: vi.fn(() => '999888'),
}))
vi.mock('../../p2p/relaySync', () => ({
  registerHandshakeWithRelay: (...args: unknown[]) => registerHandshakeMock(...args),
}))

import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider, setOidcTokenProvider } from '../ipc'
import { buildTestSession } from '../sessionFactory'
import { migrateHandshakeTables } from '../db'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { upsertP2PConfig, getP2PConfig } from '../../p2p/p2pConfig'
import { clearOutboundAutoDrainTimer, setOutboundQueueAuthRefresh } from '../outboundQueue'
import {
  resolvePairingCodeViaCoordination,
  pairingCodeResolveFailureMessage,
  type PairingCodeResolveFailureReason,
} from '../resolvePairingCode'

let sqliteAvailable = false
try {
  new Database(':memory:').close()
  sqliteAvailable = true
} catch {
  /* skipped below */
}

const COORD_URL = 'https://coord.example.test'
const TOKEN = 'test-oidc-token'

function createDb(useCoordination = true): any {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrateHandshakeTables(db)
  migrateIngestionTables(db)
  upsertP2PConfig(db, { relay_mode: 'local', coordination_enabled: useCoordination, coordination_url: COORD_URL })
  expect(getP2PConfig(db).use_coordination).toBe(useCoordination)
  return db
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe.skipIf(!sqliteAvailable)('resolvePairingCodeViaCoordination — typed reasons', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch')
  })
  afterEach(() => vi.restoreAllMocks())

  test('resolves a registered code', async () => {
    fetchSpy.mockResolvedValue(json({ instance_id: PEER_ID, device_name: 'Sandbox' }))
    const r = await resolvePairingCodeViaCoordination(createDb(), '123456', async () => TOKEN)
    expect(r).toEqual({ ok: true, peer: { instance_id: PEER_ID, device_name: 'Sandbox' } })
    expect(String(fetchSpy.mock.calls[0][0])).toBe(`${COORD_URL}/api/coordination/resolve-pairing-code?code=123456`)
  })

  const cases: Array<[string, PairingCodeResolveFailureReason, () => Promise<unknown>]> = [
    ['404', 'not_found', async () => { fetchSpy.mockResolvedValue(json({ error: 'not_found' }, 404)); return resolvePairingCodeViaCoordination(createDb(), '123456', async () => TOKEN) }],
    ['malformed code', 'not_found', async () => resolvePairingCodeViaCoordination(createDb(), '12345', async () => TOKEN)],
    ['no token', 'unauthenticated', async () => resolvePairingCodeViaCoordination(createDb(), '123456', async () => null)],
    ['token provider throws', 'unauthenticated', async () => resolvePairingCodeViaCoordination(createDb(), '123456', async () => { throw new Error('signed out') })],
    ['401', 'unauthenticated', async () => { fetchSpy.mockResolvedValue(json({}, 401)); return resolvePairingCodeViaCoordination(createDb(), '123456', async () => TOKEN) }],
    ['403', 'unauthenticated', async () => { fetchSpy.mockResolvedValue(json({}, 403)); return resolvePairingCodeViaCoordination(createDb(), '123456', async () => TOKEN) }],
    ['network error', 'offline', async () => { fetchSpy.mockRejectedValue(new TypeError('fetch failed')); return resolvePairingCodeViaCoordination(createDb(), '123456', async () => TOKEN) }],
    ['503', 'offline', async () => { fetchSpy.mockResolvedValue(json({}, 503)); return resolvePairingCodeViaCoordination(createDb(), '123456', async () => TOKEN) }],
    ['coordination off', 'coordination_not_configured', async () => resolvePairingCodeViaCoordination(createDb(false), '123456', async () => TOKEN)],
    ['no db', 'coordination_not_configured', async () => resolvePairingCodeViaCoordination(null, '123456', async () => TOKEN)],
    ['400', 'bad_response', async () => { fetchSpy.mockResolvedValue(json({}, 400)); return resolvePairingCodeViaCoordination(createDb(), '123456', async () => TOKEN) }],
    ['not JSON', 'bad_response', async () => { fetchSpy.mockResolvedValue(new Response('<html>', { status: 200 })); return resolvePairingCodeViaCoordination(createDb(), '123456', async () => TOKEN) }],
    ['no instance id', 'bad_response', async () => { fetchSpy.mockResolvedValue(json({ device_name: 'x' })); return resolvePairingCodeViaCoordination(createDb(), '123456', async () => TOKEN) }],
  ]
  for (const [name, reason, run] of cases) {
    test(`${name} → ${reason}`, async () => {
      const r = (await run()) as { ok: boolean; reason?: string; detail?: string }
      expect(r.ok).toBe(false)
      expect(r.reason).toBe(reason)
      expect(typeof r.detail).toBe('string')
    })
  }

  test('every reason has a message naming the code and a next step', () => {
    const reasons: PairingCodeResolveFailureReason[] = ['not_found', 'unauthenticated', 'offline', 'coordination_not_configured', 'bad_response']
    const texts = reasons.map((reason) => pairingCodeResolveFailureMessage('123-456', { reason, detail: 'd' }))
    for (const t of texts) expect(t).toContain('123-456')
    expect(texts[0]).toContain('No device with pairing code 123-456 is registered in this account')
    expect(texts[0]).toContain('signed in and online')
    expect(new Set(texts).size).toBe(reasons.length)
  })
})

describe.skipIf(!sqliteAvailable)('handshake.initiate internal — fails closed when the code does not resolve', () => {
  let db: any
  let fetchSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    db = createDb()
    fetchSpy = vi.spyOn(globalThis, 'fetch')
    registerHandshakeMock.mockReset()
    registerHandshakeMock.mockResolvedValue({ success: true })
    _resetSSOSessionProvider()
    setOidcTokenProvider(async () => TOKEN)
    setSSOSessionProvider(() => buildTestSession({ wrdesk_user_id: 'user-int', email: 'user-int@test.com', sub: 'user-int' }))
  })
  afterEach(() => {
    clearOutboundAutoDrainTimer()
    setOutboundQueueAuthRefresh(undefined)
    vi.restoreAllMocks()
  })

  const initiate = (d = db) =>
    handleHandshakeRPC(
      'handshake.initiate',
      {
        receiverUserId: 'user-int',
        receiverEmail: 'user-int@test.com',
        fromAccountId: '',
        profile_id: 'internal_device',
        device_role: 'host',
        device_name: 'HostBox',
        counterparty_pairing_code: '123456',
      } as any,
      d,
      async () => TOKEN,
    ) as Promise<any>

  const count = (d: any, table: string) => (d.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n

  const failures: Array<[PairingCodeResolveFailureReason, () => void, string]> = [
    ['not_found', () => fetchSpy.mockResolvedValue(json({ error: 'not_found' }, 404)), 'No device with pairing code 123-456 is registered in this account'],
    ['unauthenticated', () => fetchSpy.mockResolvedValue(json({}, 401)), 'not signed in'],
    ['offline', () => fetchSpy.mockRejectedValue(new TypeError('fetch failed')), 'could not be reached'],
    ['bad_response', () => fetchSpy.mockResolvedValue(json({}, 400)), 'unexpected answer'],
  ]
  for (const [reason, arrange, text] of failures) {
    test(`${reason}: success:false, message, nothing built or enqueued`, async () => {
      arrange()
      const r = await initiate()
      expect(r.success).toBe(false)
      expect(r.code).toBe('PAIRING_CODE_UNRESOLVED')
      expect(r.reason).toBe(reason)
      expect(r.error).toContain(text)
      expect(r.handshake_id).toBeUndefined()
      expect(count(db, 'handshakes')).toBe(0)
      expect(count(db, 'outbound_capsule_queue')).toBe(0)
      expect(registerHandshakeMock).not.toHaveBeenCalled()
      // The only network call was the lookup; no capsule was posted.
      expect(fetchSpy.mock.calls.every((c) => String(c[0]).includes('/api/coordination/resolve-pairing-code'))).toBe(true)
    })
  }

  test('coordination_not_configured: success:false, nothing built, no network call', async () => {
    const off = createDb(false)
    const r = await initiate(off)
    expect(r.success).toBe(false)
    expect(r.reason).toBe('coordination_not_configured')
    expect(r.error).toContain('Email as attachment')
    expect(count(off, 'handshakes')).toBe(0)
    expect(count(off, 'outbound_capsule_queue')).toBe(0)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('resolved code: relay registration failure is reported as coordination_unavailable with relay_error', async () => {
    fetchSpy.mockResolvedValue(json({ instance_id: PEER_ID }))
    registerHandshakeMock.mockResolvedValue({ success: false, error: 'HTTP 400' })
    const r = await initiate()
    expect(r.success).toBe(true)
    expect(count(db, 'handshakes')).toBe(1)
    expect(registerHandshakeMock).toHaveBeenCalledTimes(1)
    expect(registerHandshakeMock.mock.calls[0].at(-1)).toMatchObject({ acceptor_device_id: PEER_ID, same_principal: true })
    expect(r.relay_delivery).toBe('coordination_unavailable')
    expect(r.relay_error).toContain('HTTP 400')
    // Nothing was pushed: no capsule POST.
    expect(fetchSpy.mock.calls.some((c) => String(c[0]).endsWith('/beap/capsule'))).toBe(false)
  })
})
