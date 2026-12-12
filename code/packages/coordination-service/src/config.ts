/**
 * Coordination Service — Configuration
 * Load from environment variables.
 */

import { readDbKeyFile } from './storageCrypto.js'
import { loadPgConnectionConfig, RelayDatabaseConfigError, type PgConnectionConfig } from './pgConfig.js'

/**
 * The relay's store. Chosen explicitly (COORD_STORE); there is no fallback from one to the other.
 * SQLite remains selectable only until it is removed (next step of the PostgreSQL move).
 */
export type RelayStoreSelection = 'sqlite' | 'postgres'

export interface CoordinationConfig {
  /** Default 'sqlite' while both exist. */
  store?: RelayStoreSelection
  /** PostgreSQL connection (store 'postgres'). */
  pg?: PgConnectionConfig
  /** Replicas the database cluster is configured with (inventory); for /health. */
  pg_replicas_expected?: number
  /** A backup repository is configured (inventory); for /health. */
  backup_repository_configured?: boolean
  port: number
  host: string
  tls_cert_path: string | null
  tls_key_path: string | null
  oidc_issuer: string
  oidc_jwks_url: string
  oidc_audience: string | null
  db_path: string
  /**
   * 32-byte key of the encrypted relay database, read from COORD_DB_KEY_FILE. Required with the
   * SQLite store: the relay never opens its database without it. Not enumerable on the loaded
   * config (never serialized).
   */
  db_key: Uint8Array
  capsule_retention_days: number
  ws_heartbeat_interval: number
  max_connections: number
  /** Session TTL in seconds — handshakes older than this are purged. */
  session_ttl_seconds: number
  /** Handshake registry TTL in seconds — stale handshake entries cleaned after this. */
  handshake_ttl_seconds: number
}

export function loadConfig(): CoordinationConfig {
  const port = parseInt(process.env.COORD_PORT ?? '51249', 10)
  const host = process.env.COORD_HOST ?? '0.0.0.0'
  const oidcIssuer = process.env.COORD_OIDC_ISSUER ?? 'https://auth.optirando.com/realms/wrdesk'
  const oidcJwksUrl = process.env.COORD_OIDC_JWKS_URL ?? `${oidcIssuer}/protocol/openid-connect/certs`
  const oidcAudience = process.env.COORD_OIDC_AUDIENCE?.trim() || null
  const dbPath = process.env.COORD_DB_PATH ?? './data/coordination.db'
  const retention = parseInt(process.env.COORD_CAPSULE_RETENTION_DAYS ?? '7', 10)
  const heartbeat = parseInt(process.env.COORD_WS_HEARTBEAT_INTERVAL ?? '30000', 10)
  const maxConn = parseInt(process.env.COORD_MAX_CONNECTIONS ?? '10000', 10)
  const sessionTtl = parseInt(process.env.COORD_SESSION_TTL_SECONDS ?? '86400', 10) // 24h default
  const handshakeTtl = parseInt(process.env.COORD_HANDSHAKE_TTL_SECONDS ?? '604800', 10) // 7d default

  const storeSel = (process.env.COORD_STORE ?? 'sqlite').trim().toLowerCase()
  if (storeSel !== 'sqlite' && storeSel !== 'postgres') {
    throw new RelayDatabaseConfigError(`COORD_STORE must be sqlite or postgres, not ${storeSel}`)
  }
  // Fail closed: no key file, unreadable, or not 32 bytes -> the relay does not start.
  const dbKey = storeSel === 'sqlite' ? readDbKeyFile(process.env.COORD_DB_KEY_FILE) : new Uint8Array(0)
  // Fail closed: no password file, a readable-by-others file, or no TLS to a remote database.
  const pg = storeSel === 'postgres' ? loadPgConnectionConfig(process.env) : undefined
  const replicas = parseInt(process.env.COORD_PG_REPLICAS_EXPECTED ?? '0', 10)

  const config = {
    store: storeSel,
    ...(pg ? { pg } : {}),
    pg_replicas_expected: Number.isFinite(replicas) && replicas > 0 ? replicas : 0,
    backup_repository_configured: (process.env.COORD_BACKUP_REPOSITORY_CONFIGURED ?? '').trim() === '1',
    port,
    host,
    tls_cert_path: process.env.COORD_TLS_CERT_PATH ?? null,
    tls_key_path: process.env.COORD_TLS_KEY_PATH ?? null,
    oidc_issuer: oidcIssuer,
    oidc_jwks_url: oidcJwksUrl,
    oidc_audience: oidcAudience,
    db_path: dbPath,
    capsule_retention_days: retention,
    ws_heartbeat_interval: heartbeat,
    max_connections: maxConn,
    session_ttl_seconds: sessionTtl,
    handshake_ttl_seconds: handshakeTtl,
  } as Omit<CoordinationConfig, 'db_key'> as CoordinationConfig
  Object.defineProperty(config, 'db_key', { value: dbKey, enumerable: false, writable: false })
  return config
}
