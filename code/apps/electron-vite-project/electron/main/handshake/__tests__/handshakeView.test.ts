/**
 * Step 6 — handshake records leave main only as HandshakeView (no private keys, no P2P tokens,
 * no hybrid seeds): handshake.get / handshake.list / handshake.queryStatus and the HTTP routes
 * GET /api/handshake/status/:id and /api/handshake/list.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'

import { insertHandshakeRecord, migrateHandshakeTables } from '../db'
import { HANDSHAKE_SECRET_FIELDS, toHandshakeView, type HandshakeView } from '../handshakeView'
import { createHandshakeHybridKeys } from '../hybridKeyStore'
import { _resetSSOSessionProvider, handleHandshakeRPC, registerHandshakeRoutes, setSSOSessionProvider } from '../ipc'
import type { HandshakeRecord } from '../types'
import { buildActiveHandshakeRecord, buildSSOSession } from './helpers'

// Test values only. Each must never appear in anything that leaves main.
const MARKERS = {
  local_private_key: 'TESTMARKER-ed25519-private',
  local_x25519_private_key_b64: 'TESTMARKER-x25519-private',
  local_mlkem768_secret_key_b64: 'TESTMARKER-mlkem-secret',
  local_p2p_auth_token: 'TESTMARKER-local-p2p-token',
  counterparty_p2p_token: 'TESTMARKER-peer-p2p-token',
} as const

function assertNoSecrets(value: unknown): void {
  const text = JSON.stringify(value)
  for (const marker of Object.values(MARKERS)) expect(text).not.toContain(marker)
  for (const field of HANDSHAKE_SECRET_FIELDS) expect(text).not.toContain(`"${field}"`)
  expect(text).not.toMatch(/sig_seeds|kem_seeds/)
}

describe('HandshakeView', () => {
  let db: any

  beforeEach(() => {
    db = new Database(':memory:')
    migrateHandshakeTables(db)
    insertHandshakeRecord(db, buildActiveHandshakeRecord({ handshake_id: 'hs-view', ...MARKERS }))
    createHandshakeHybridKeys(db, 'hs-view')
    setSSOSessionProvider(() => buildSSOSession())
  })

  afterEach(() => {
    _resetSSOSessionProvider()
  })

  it('toHandshakeView drops exactly the secret members', () => {
    const record = buildActiveHandshakeRecord({ handshake_id: 'hs-x', ...MARKERS })
    const view = toHandshakeView(record)
    assertNoSecrets(view)
    expect(view.handshake_id).toBe('hs-x')
    expect(Object.keys(view).length).toBe(Object.keys(record).length - HANDSHAKE_SECRET_FIELDS.length)
    expect(toHandshakeView(null)).toBeNull()
  })

  it('a HandshakeRecord is not assignable to HandshakeView (compile-time guard)', () => {
    const record: HandshakeRecord = buildActiveHandshakeRecord({ ...MARKERS })
    // @ts-expect-error secret members are typed `never` on HandshakeView
    const leaked: HandshakeView = record
    expect(leaked).toBeDefined()
  })

  it('handshake.get, handshake.list and handshake.queryStatus return views', async () => {
    const got = await handleHandshakeRPC('handshake.get', { handshake_id: 'hs-view' }, db)
    expect(got.record?.handshake_id).toBe('hs-view')
    assertNoSecrets(got)

    const listed = await handleHandshakeRPC('handshake.list', {}, db)
    expect(listed.records.map((r: any) => r.handshake_id)).toContain('hs-view')
    assertNoSecrets(listed)

    const status = await handleHandshakeRPC('handshake.queryStatus', { handshakeId: 'hs-view' }, db)
    expect(status.record?.handshake_id).toBe('hs-view')
    assertNoSecrets(status)
  })

  it('GET /api/handshake/status/:id and /api/handshake/list return views', () => {
    const routes = new Map<string, (req: any, res: any) => void>()
    registerHandshakeRoutes({ get: (p: string, h: any) => routes.set(p, h), post: () => {} }, () => db)
    const call = (route: string, req: any) => {
      let body: unknown
      routes.get(route)!(req, { json: (b: unknown) => (body = b), status: () => ({ json: (b: unknown) => (body = b) }) })
      return body as any
    }
    const status = call('/api/handshake/status/:id', { params: { id: 'hs-view' } })
    expect(status.record.handshake_id).toBe('hs-view')
    assertNoSecrets(status)
    const list = call('/api/handshake/list', { query: {} })
    expect(list.records.map((r: any) => r.handshake_id)).toContain('hs-view')
    assertNoSecrets(list)
  })
})
