/**
 * Coordination Service — Configuration
 * Load from environment variables.
 */

import type { WsLimits } from './wsConnections.js'
import { loadPgConnectionConfig, RelayDatabaseConfigError, type PgConnectionConfig } from './pgConfig.js'
import { loadRoutingKeys, RoutingKeyError, type RoutingKeys } from './emailRoute.js'

/** Settings of the removed SQLite store. A relay given one refuses to start (no silent fallback). */
const REMOVED_SQLITE_SETTINGS = ['COORD_DB_PATH', 'COORD_DB_KEY_FILE'] as const

export interface CoordinationConfig {
  /** PostgreSQL connection: the relay's only store (decision D1). */
  pg: PgConnectionConfig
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
  /**
   * Routing keys for e-mail fingerprints (decision D-A), read from COORD_ROUTING_KEY_FILE. Required:
   * the relay does not start without them. Not enumerable on the loaded config (never serialized).
   */
  routing_keys: RoutingKeys
  capsule_retention_days: number
  ws_heartbeat_interval: number
  max_connections: number
  /** Replaces single WebSocket limits (WS_LIMITS); not read from the environment. */
  ws_limits?: Partial<WsLimits>
  /** Session TTL in seconds — handshakes older than this are purged. */
  session_ttl_seconds: number
}

export function loadConfig(): CoordinationConfig {
  const port = parseInt(process.env.COORD_PORT ?? '51249', 10)
  const host = process.env.COORD_HOST ?? '0.0.0.0'
  const oidcIssuer = process.env.COORD_OIDC_ISSUER ?? 'https://auth.optirando.com/realms/wrdesk'
  const oidcJwksUrl = process.env.COORD_OIDC_JWKS_URL ?? `${oidcIssuer}/protocol/openid-connect/certs`
  const oidcAudience = process.env.COORD_OIDC_AUDIENCE?.trim() || null
  const retention = parseInt(process.env.COORD_CAPSULE_RETENTION_DAYS ?? '7', 10)
  const heartbeat = parseInt(process.env.COORD_WS_HEARTBEAT_INTERVAL ?? '30000', 10)
  const maxConn = parseInt(process.env.COORD_MAX_CONNECTIONS ?? '10000', 10)
  const sessionTtl = parseInt(process.env.COORD_SESSION_TTL_SECONDS ?? '86400', 10) // 24h default
  // Handshake registrations are not removed by inactivity (Q7): the old setting is no longer read.
  if (process.env.COORD_HANDSHAKE_TTL_SECONDS !== undefined) {
    console.warn(
      '[Coordination] COORD_HANDSHAKE_TTL_SECONDS is set but no longer read: handshake registrations are not removed by inactivity',
    )
  }

  // PostgreSQL is the only store. A setting of the removed SQLite store means a deployment made for
  // it: refuse to start rather than run on a store it did not expect.
  const storeSel = process.env.COORD_STORE?.trim().toLowerCase()
  if (storeSel !== undefined && storeSel !== '' && storeSel !== 'postgres') {
    throw new RelayDatabaseConfigError(
      `COORD_STORE=${storeSel} is not supported: the relay runs on PostgreSQL only (COORD_PG_*); the SQLite store was removed`,
    )
  }
  for (const name of REMOVED_SQLITE_SETTINGS) {
    if (process.env[name] !== undefined) {
      throw new RelayDatabaseConfigError(
        `${name} is set: it belongs to the removed SQLite store; the relay runs on PostgreSQL only (COORD_PG_*)`,
      )
    }
  }
  // Fail closed: no password file, a readable-by-others file, or no TLS to a remote database.
  const pg = loadPgConnectionConfig(process.env)
  // Fail closed: no routing key file, readable by others, or malformed -> the relay does not start.
  const keyFile = process.env.COORD_ROUTING_KEY_FILE?.trim()
  if (!keyFile) throw new RoutingKeyError('COORD_ROUTING_KEY_FILE is not set: the relay needs its routing key file')
  const routingKeys = loadRoutingKeys(keyFile)
  const replicas = parseInt(process.env.COORD_PG_REPLICAS_EXPECTED ?? '0', 10)

  const config = {
    pg,
    pg_replicas_expected: Number.isFinite(replicas) && replicas > 0 ? replicas : 0,
    backup_repository_configured: (process.env.COORD_BACKUP_REPOSITORY_CONFIGURED ?? '').trim() === '1',
    port,
    host,
    tls_cert_path: process.env.COORD_TLS_CERT_PATH ?? null,
    tls_key_path: process.env.COORD_TLS_KEY_PATH ?? null,
    oidc_issuer: oidcIssuer,
    oidc_jwks_url: oidcJwksUrl,
    oidc_audience: oidcAudience,
    capsule_retention_days: retention,
    ws_heartbeat_interval: heartbeat,
    max_connections: maxConn,
    session_ttl_seconds: sessionTtl,
  } as Omit<CoordinationConfig, 'routing_keys'> as CoordinationConfig
  Object.defineProperty(config, 'routing_keys', { value: routingKeys, enumerable: false, writable: false })
  return config
}
