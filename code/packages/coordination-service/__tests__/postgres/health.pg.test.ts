/**
 * PostgreSQL: /health (B6, decision F4). The status code means only "can serve"; database state,
 * volume encryption, archive and backup are body fields. Runs against the test PostgreSQL only.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createServer } from '../../src/server.js'
import type { CoordinationConfig } from '../../src/config.js'
import { expectedSchemaVersion } from '../../src/pgMigrations.js'
import { createTestDatabase, pgTestAvailable, withClient, type TestDatabase } from './pgTestDb'
import { routingKeysForTests } from '../routingKeysForTests.js'

// Test tokens and no JWKS fetch (as in the contract harness).
process.env.COORD_TEST_MODE = '1'

async function getHealth(port: number): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/health', agent: false }, (res) => {
        let data = ''
        res.on('data', (d) => (data += d))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }))
      })
      .on('error', reject)
  })
}

describe.skipIf(!pgTestAvailable())('PostgreSQL /health', () => {
  let db: TestDatabase
  let relay: Awaited<ReturnType<typeof createServer>>
  let port = 0
  beforeAll(async () => {
    db = await createTestDatabase()
    const config = {
      store: 'postgres',
      pg: db.app,
      pg_replicas_expected: 0,
      backup_repository_configured: false,
      port: 0,
      host: '127.0.0.1',
      tls_cert_path: null,
      tls_key_path: null,
      oidc_issuer: 'https://auth.contract.invalid/realms/wrdesk',
      oidc_jwks_url: 'http://127.0.0.1:9/certs',
      oidc_audience: null,
      capsule_retention_days: 7,
      ws_heartbeat_interval: 60_000,
      max_connections: 100,
      session_ttl_seconds: 86_400,
      handshake_ttl_seconds: 604_800,
      routing_keys: routingKeysForTests(),
    } as unknown as CoordinationConfig
    relay = await createServer(config)
    await new Promise<void>((r) => relay.server.listen(0, '127.0.0.1', () => r()))
    port = (relay.server.address() as AddressInfo).port
  }, 60_000)
  afterAll(async () => {
    await new Promise<void>((r) => relay?.server.close(() => r()))
    await relay?.relay.store.close().catch(() => undefined)
    await db?.drop()
  })

  test('200 with the database state; nothing recorded yet: volume not known encrypted, no backup repository', async () => {
    const h = await getHealth(port)
    expect(h.status).toBe(200)
    expect(h.body.status).toBe('ok')
    expect(h.body.storage_ok).toBe(true)
    expect(h.body.storage_encrypted).toBe(false)
    expect(h.body.database).toEqual({
      reachable: true,
      role: 'primary',
      schema_version: expectedSchemaVersion(),
      schema_expected: expectedSchemaVersion(),
      tls: false,
      replication: { configured: false, connected_replicas: 0 },
      archive: { configured: false, last_archived_age_seconds: null, failed_count: 0 },
      backup: { configured: false, last_backup_age_seconds: null, note: 'no backup repository configured' },
    })
  })

  test('recorded volume encryption and backup results show in the body; the status code stays 200 regardless of their age', async () => {
    await withClient(db.owner, (c) => c.query(`SELECT relay.record_volume_status(true)`))
    await withClient(db.role('relay_backup'), (c) => c.query(`SELECT relay.record_backup(true, now() - interval '40 days')`))
    const h = await getHealth(port)
    expect(h.status).toBe(200)
    expect(h.body.storage_encrypted).toBe(true)
    expect(h.body.database.backup.configured).toBe(true)
    expect(h.body.database.backup.note).toBeUndefined()
    expect(h.body.database.backup.last_backup_age_seconds).toBeGreaterThanOrEqual(40 * 86_400 - 5)
  })

  test('503 when the database cannot be reached', async () => {
    await relay.relay.store.close()
    const h = await getHealth(port)
    expect(h.status).toBe(503)
    expect(h.body.status).toBe('degraded')
    expect(h.body.storage_ok).toBe(false)
    expect(h.body.database.reachable).toBe(false)
  })
})
