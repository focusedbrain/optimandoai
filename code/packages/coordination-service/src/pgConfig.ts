/**
 * Coordination Service — PostgreSQL connection settings.
 *
 * - One connection target (host and port) from configuration.
 * - The password comes from a secret file that only its owner can read, never from an
 *   environment variable and never into a log. The value is not enumerable on the loaded
 *   settings, so it is never serialized with them.
 * - TLS with full verification (CA and host name) is required whenever the database is not on
 *   this host (a loopback address or a local socket directory).
 * - The pool size and the timeouts are bounded.
 */

import { readFileSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import type { ClientConfig, PoolConfig } from 'pg'

export type PgSslMode = 'disable' | 'verify-full'

export interface PgConnectionConfig {
  host: string
  port: number
  database: string
  user: string
  /** Not enumerable: never serialized, never logged. */
  readonly password: string
  sslmode: PgSslMode
  /** CA bundle that signs the server certificate (required with verify-full). */
  ssl_root_cert_file: string | null
  /** Host name the server certificate must carry, when it differs from host. */
  ssl_servername: string | null
  pool_max: number
  connect_timeout_ms: number
  statement_timeout_ms: number
}

export class RelayDatabaseConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RelayDatabaseConfigError'
  }
}

export const POOL_MAX_LIMIT = 50

/** True for an address on this host: loopback IPs, "localhost", or a local socket directory. */
export function isLocalDatabaseHost(host: string): boolean {
  const h = host.trim().toLowerCase()
  if (h.startsWith('/')) return true
  if (h === 'localhost') return true
  if (isIP(h) === 4) return h.startsWith('127.')
  if (isIP(h) === 6) return h === '::1'
  return false
}

/**
 * Read a secret from a file. On POSIX systems the file must not be readable or writable by group
 * or others. Trailing line breaks are removed. The value never appears in an error message.
 */
export function readSecretFile(path: string | undefined | null, what: string): string {
  const p = typeof path === 'string' ? path.trim() : ''
  if (!p) throw new RelayDatabaseConfigError(`${what}: no secret file configured`)
  let st
  try {
    st = statSync(p)
  } catch (e: any) {
    throw new RelayDatabaseConfigError(`${what}: secret file cannot be read (${e?.code ?? 'error'}): ${p}`)
  }
  if (!st.isFile()) throw new RelayDatabaseConfigError(`${what}: secret file is not a regular file: ${p}`)
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new RelayDatabaseConfigError(
      `${what}: secret file must be readable by its owner only (mode ${(st.mode & 0o777).toString(8)}): ${p}`,
    )
  }
  let text: string
  try {
    text = readFileSync(p, 'utf8')
  } catch (e: any) {
    throw new RelayDatabaseConfigError(`${what}: secret file cannot be read (${e?.code ?? 'error'}): ${p}`)
  }
  const value = text.replace(/[\r\n]+$/, '')
  if (!value) throw new RelayDatabaseConfigError(`${what}: secret file is empty: ${p}`)
  if (value.includes('\u0000') || /[\r\n]/.test(value)) {
    throw new RelayDatabaseConfigError(`${what}: secret file must hold one line: ${p}`)
  }
  return value
}

function intSetting(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw.trim())
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new RelayDatabaseConfigError(`${name} must be an integer from ${min} to ${max}`)
  }
  return n
}

/** Build settings and check the TLS rule. Throws RelayDatabaseConfigError on any violation. */
export function makePgConnectionConfig(fields: Omit<PgConnectionConfig, 'password'>, password: string): PgConnectionConfig {
  const cfg = { ...fields } as PgConnectionConfig
  Object.defineProperty(cfg, 'password', { value: password, enumerable: false, writable: false })
  assertPgConnectionConfig(cfg)
  return cfg
}

export function assertPgConnectionConfig(cfg: PgConnectionConfig): void {
  if (!cfg.host.trim()) throw new RelayDatabaseConfigError('database host is not set')
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) throw new RelayDatabaseConfigError('database port is invalid')
  if (!cfg.database.trim()) throw new RelayDatabaseConfigError('database name is not set')
  if (!cfg.user.trim()) throw new RelayDatabaseConfigError('database user is not set')
  if (cfg.sslmode !== 'disable' && cfg.sslmode !== 'verify-full') {
    throw new RelayDatabaseConfigError(`database sslmode must be verify-full or disable, not ${String(cfg.sslmode)}`)
  }
  if (!isLocalDatabaseHost(cfg.host) && cfg.sslmode !== 'verify-full') {
    throw new RelayDatabaseConfigError(
      `the database at ${cfg.host} is not on this host: TLS with sslmode verify-full is required`,
    )
  }
  if (cfg.sslmode === 'verify-full' && !cfg.ssl_root_cert_file) {
    throw new RelayDatabaseConfigError('sslmode verify-full needs the CA file (COORD_PG_SSL_ROOT_CERT_FILE)')
  }
  if (!Number.isInteger(cfg.pool_max) || cfg.pool_max < 1 || cfg.pool_max > POOL_MAX_LIMIT) {
    throw new RelayDatabaseConfigError(`database pool size must be from 1 to ${POOL_MAX_LIMIT}`)
  }
}

/**
 * Settings from the environment, with a prefix (COORD_PG_ for the relay). The password is read
 * from <prefix>PASSWORD_FILE.
 */
export function loadPgConnectionConfig(
  env: NodeJS.ProcessEnv = process.env,
  opts: { prefix?: string; defaultUser?: string } = {},
): PgConnectionConfig {
  const P = opts.prefix ?? 'COORD_PG_'
  const s = (name: string): string | null => {
    const v = env[P + name]
    return typeof v === 'string' && v.trim() ? v.trim() : null
  }
  for (const forbidden of ['PASSWORD', 'URL', 'CONNECTION_STRING']) {
    if (env[P + forbidden] !== undefined) {
      throw new RelayDatabaseConfigError(
        `${P}${forbidden} is not accepted: the database password is read from ${P}PASSWORD_FILE only`,
      )
    }
  }
  const password = readSecretFile(s('PASSWORD_FILE'), `${P}PASSWORD_FILE`)
  const sslmode = (s('SSLMODE') ?? 'verify-full') as PgSslMode
  return makePgConnectionConfig(
    {
      host: s('HOST') ?? '127.0.0.1',
      port: intSetting(env, P + 'PORT', 5432, 1, 65535),
      database: s('DATABASE') ?? 'relay',
      user: s('USER') ?? opts.defaultUser ?? 'relay_app',
      sslmode,
      ssl_root_cert_file: s('SSL_ROOT_CERT_FILE'),
      ssl_servername: s('SSL_SERVERNAME'),
      pool_max: intSetting(env, P + 'POOL_MAX', 10, 1, POOL_MAX_LIMIT),
      connect_timeout_ms: intSetting(env, P + 'CONNECT_TIMEOUT_MS', 5_000, 500, 60_000),
      statement_timeout_ms: intSetting(env, P + 'STATEMENT_TIMEOUT_MS', 15_000, 1_000, 300_000),
    },
    password,
  )
}

/** Options for a pg Client or Pool. TLS verifies the CA and the host name. */
export function pgClientOptions(cfg: PgConnectionConfig, applicationName: string): ClientConfig & PoolConfig {
  let ssl: ClientConfig['ssl'] = false
  if (cfg.sslmode === 'verify-full') {
    let ca: string
    try {
      ca = readFileSync(cfg.ssl_root_cert_file as string, 'utf8')
    } catch (e: any) {
      throw new RelayDatabaseConfigError(`CA file cannot be read (${e?.code ?? 'error'}): ${cfg.ssl_root_cert_file}`)
    }
    ssl = {
      ca,
      rejectUnauthorized: true,
      ...(cfg.ssl_servername ? { servername: cfg.ssl_servername } : {}),
    }
  }
  return {
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    ssl,
    application_name: applicationName,
    connectionTimeoutMillis: cfg.connect_timeout_ms,
    statement_timeout: cfg.statement_timeout_ms,
    idle_in_transaction_session_timeout: cfg.statement_timeout_ms,
    keepAlive: true,
    max: cfg.pool_max,
    idleTimeoutMillis: 30_000,
  }
}

/** A description of the target that is safe to log (no password). */
export function describePgTarget(cfg: PgConnectionConfig): string {
  return `${cfg.user}@${cfg.host}:${cfg.port}/${cfg.database} (sslmode ${cfg.sslmode})`
}
