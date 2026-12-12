/**
 * PostgreSQL connection settings (B4): password only from a secret file, TLS with full
 * verification whenever the database is not on this host, bounded pool. No database needed.
 */
import { describe, test, expect, beforeAll } from 'vitest'
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isLocalDatabaseHost, loadPgConnectionConfig, readSecretFile } from '../src/pgConfig.js'

let dir: string
let pwFile: string
const SECRET = 's3cret-value-that-must-not-leak'
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-pgcfg-'))
  pwFile = join(dir, 'pw')
  writeFileSync(pwFile, SECRET + '\n', { mode: 0o600 })
})

const env = (extra: Record<string, string>) => ({ COORD_PG_PASSWORD_FILE: pwFile, ...extra }) as NodeJS.ProcessEnv

describe('PostgreSQL connection settings', () => {
  test('loopback and local sockets count as this host; anything else does not', () => {
    for (const h of ['127.0.0.1', '127.0.0.53', '::1', 'localhost', '/var/run/postgresql']) expect(isLocalDatabaseHost(h), h).toBe(true)
    for (const h of ['10.0.0.5', 'db.example.com', '::ffff:10.0.0.1', '0.0.0.0']) expect(isLocalDatabaseHost(h), h).toBe(false)
  })

  test('a database on another host without verify-full is refused', () => {
    expect(() => loadPgConnectionConfig(env({ COORD_PG_HOST: '10.0.0.5', COORD_PG_SSLMODE: 'disable' }))).toThrow(/not on this host: TLS/)
  })

  test('verify-full needs the CA file', () => {
    expect(() => loadPgConnectionConfig(env({ COORD_PG_HOST: '10.0.0.5' }))).toThrow(/needs the CA file/)
    const cfg = loadPgConnectionConfig(env({ COORD_PG_HOST: '10.0.0.5', COORD_PG_SSL_ROOT_CERT_FILE: '/etc/ca.pem' }))
    expect(cfg.sslmode).toBe('verify-full')
  })

  test('the default is verify-full; plain TCP is allowed only on this host', () => {
    const cfg = loadPgConnectionConfig(env({ COORD_PG_HOST: '127.0.0.1', COORD_PG_SSLMODE: 'disable' }))
    expect(cfg.sslmode).toBe('disable')
    expect(() => loadPgConnectionConfig(env({ COORD_PG_HOST: '127.0.0.1' }))).toThrow(/needs the CA file/)
  })

  test('only sslmode verify-full or disable', () => {
    expect(() => loadPgConnectionConfig(env({ COORD_PG_SSLMODE: 'require' }))).toThrow(/verify-full or disable/)
  })

  test('the password is read from the file only: a password or URL in the environment is refused', () => {
    for (const k of ['COORD_PG_PASSWORD', 'COORD_PG_URL', 'COORD_PG_CONNECTION_STRING']) {
      expect(() => loadPgConnectionConfig(env({ [k]: 'x', COORD_PG_SSLMODE: 'disable' })), k).toThrow(/PASSWORD_FILE only/)
    }
    expect(() => loadPgConnectionConfig({ COORD_PG_SSLMODE: 'disable' } as NodeJS.ProcessEnv)).toThrow(/no secret file/)
  })

  test('the password is not enumerable and never appears in the serialized settings', () => {
    const cfg = loadPgConnectionConfig(env({ COORD_PG_SSLMODE: 'disable' }))
    expect(cfg.password).toBe(SECRET)
    expect(Object.keys(cfg)).not.toContain('password')
    expect(JSON.stringify(cfg)).not.toContain(SECRET)
  })

  test('the pool size is bounded', () => {
    expect(() => loadPgConnectionConfig(env({ COORD_PG_SSLMODE: 'disable', COORD_PG_POOL_MAX: '500' }))).toThrow(/from 1 to 50/)
    expect(loadPgConnectionConfig(env({ COORD_PG_SSLMODE: 'disable' })).pool_max).toBe(10)
  })

  test.skipIf(process.platform === 'win32')('a secret file readable by group or others is refused', () => {
    const loose = join(dir, 'loose')
    writeFileSync(loose, SECRET)
    chmodSync(loose, 0o644)
    let err: Error | undefined
    try {
      readSecretFile(loose, 'COORD_PG_PASSWORD_FILE')
    } catch (e: any) {
      err = e
    }
    expect(err?.message).toMatch(/readable by its owner only/)
    expect(err?.message).not.toContain(SECRET)
  })

  test('an empty or multi-line secret file is refused without showing its content', () => {
    const empty = join(dir, 'empty')
    writeFileSync(empty, '\n', { mode: 0o600 })
    expect(() => readSecretFile(empty, 'X')).toThrow(/empty/)
    const multi = join(dir, 'multi')
    writeFileSync(multi, `${SECRET}\nsecond\n`, { mode: 0o600 })
    let err: Error | undefined
    try {
      readSecretFile(multi, 'X')
    } catch (e: any) {
      err = e
    }
    expect(err?.message).toMatch(/one line/)
    expect(err?.message).not.toContain(SECRET)
  })
})
