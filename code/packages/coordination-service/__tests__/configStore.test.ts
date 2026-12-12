/**
 * PostgreSQL is the relay's only store (decision D1). loadConfig refuses to start without a
 * PostgreSQL configuration, and refuses any setting of the removed SQLite store instead of
 * ignoring it. No database is needed: these stop before connecting.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { TEST_ROUTING_KEY } from './routingKeysForTests.js'

const NAMES = ['COORD_STORE', 'COORD_DB_PATH', 'COORD_DB_KEY_FILE', 'COORD_PG_PASSWORD_FILE', 'COORD_ROUTING_KEY_FILE', 'COORD_PG_SSLMODE']

describe('relay configuration: PostgreSQL only', () => {
  const saved: Record<string, string | undefined> = {}
  let dir: string

  beforeEach(() => {
    for (const n of NAMES) saved[n] = process.env[n]
    for (const n of NAMES) delete process.env[n]
    dir = mkdtempSync(join(tmpdir(), 'coord-config-'))
    const rk = join(dir, 'routing-keys.json')
    writeFileSync(rk, JSON.stringify({ active: 1, keys: { '1': TEST_ROUTING_KEY.toString('base64') } }), { mode: 0o600 })
    process.env.COORD_ROUTING_KEY_FILE = rk
    const pw = join(dir, 'pg.pw')
    writeFileSync(pw, 'test-password-only\n', { mode: 0o600 })
    process.env.COORD_PG_PASSWORD_FILE = pw
    process.env.COORD_PG_SSLMODE = 'disable'
  })

  afterEach(() => {
    for (const n of NAMES) {
      if (saved[n] === undefined) delete process.env[n]
      else process.env[n] = saved[n]
    }
  })

  it('loads a PostgreSQL configuration when no store is named', () => {
    const cfg = loadConfig()
    expect(cfg.pg.database).toBe('relay')
    expect(cfg.pg.user).toBe('relay_app')
    expect(JSON.stringify(cfg)).not.toContain('test-password-only')
  })

  it('accepts COORD_STORE=postgres', () => {
    process.env.COORD_STORE = 'postgres'
    expect(loadConfig().pg).toBeTruthy()
  })

  it('refuses to start without the database password file', () => {
    delete process.env.COORD_PG_PASSWORD_FILE
    expect(() => loadConfig()).toThrow(/COORD_PG_PASSWORD_FILE/)
  })

  it('refuses COORD_STORE=sqlite: the SQLite store was removed', () => {
    process.env.COORD_STORE = 'sqlite'
    expect(() => loadConfig()).toThrow(/PostgreSQL only.*SQLite store was removed/)
  })

  it('refuses a setting of the removed SQLite store rather than ignoring it', () => {
    for (const name of ['COORD_DB_PATH', 'COORD_DB_KEY_FILE']) {
      process.env[name] = join(dir, 'x')
      expect(() => loadConfig()).toThrow(new RegExp(`${name} is set: it belongs to the removed SQLite store`))
      delete process.env[name]
    }
  })
})
