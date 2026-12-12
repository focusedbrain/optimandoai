/**
 * Coordination Service — Health endpoint
 * Returns 200 only when: storage reachable, JWKS cache valid, event loop responsive.
 * Otherwise returns 503. Does not depend on client traffic.
 */

import type { DatabaseHealth, RelayStore } from './relayStore.js'
import type { AuthAdapter } from './auth.js'
import type { WsManagerAdapter } from './wsManager.js'
import { P2P_SIGNAL_SCHEMA_VERSION } from './p2pSignal.js'
import { RELAY_WIRE_CONTRACT_VERSION } from '@repo/ingestion-core'

const startTime = Date.now()

/** Deployed build: commit and build time, stamped into the image by scripts/ops/deploy-podman.sh. */
export type RelayBuildStamp = { commit: string; built_at: string }

export function relayBuildStamp(env: NodeJS.ProcessEnv = process.env): RelayBuildStamp {
  const v = (s: string | undefined) => (typeof s === 'string' && s.trim() ? s.trim() : 'unknown')
  return { commit: v(env.WRDESK_BUILD_COMMIT), built_at: v(env.WRDESK_BUILD_TIME) }
}

/** Additive capability advertisement for Host AI WebRTC signaling (POST /beap/p2p-signal + WS). */
export type HostAiP2pSignalingCapability = {
  supported: true
  schema_version: number
  ws_path: string
  signal_path: string
}

export interface HealthResult {
  status: 'ok' | 'degraded'
  statusCode: number
  payload: {
    status: string
    connected_clients: number
    pending_capsules: number
    uptime: number
    storage_ok?: boolean
    /** The open relay database is encrypted on disk (checked on the file at every call). */
    storage_encrypted: boolean
    jwks_ok?: boolean
    event_loop_ok?: boolean
    build: RelayBuildStamp
    /** Relay wire contract version (S3.1), from @repo/ingestion-core relayWireContract. */
    wire_contract_version: number
    host_ai_p2p_signaling?: HostAiP2pSignalingCapability
    /** PostgreSQL store: database state (B6). Informational; see the status rule below. */
    database?: DatabaseHealth
  }
}

export interface HealthAdapter {
  check(): Promise<HealthResult>
}

export function createHealth(
  store: Pick<RelayStore, 'checkHealth' | 'storageEncrypted' | 'countPending'> &
    Partial<Pick<RelayStore, 'kind' | 'describeDatabase'>>,
  auth: AuthAdapter,
  wsManager: WsManagerAdapter,
): HealthAdapter {
  return {
    async check(): Promise<HealthResult> {
      const [storageOk, jwksOk] = await Promise.all([
        Promise.resolve()
          .then(() => store.checkHealth())
          .catch(() => false),
        auth.checkJwksHealth(),
      ])

      const eventLoopOk = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), 2000)
        setImmediate(() => {
          clearTimeout(t)
          resolve(true)
        })
      })

      // Derived from the opened database file, not from configuration; a relay whose storage is
      // not encrypted is not healthy (fail closed).
      let storageEncrypted = false
      try {
        storageEncrypted = await store.storageEncrypted()
      } catch {
        storageEncrypted = false
      }
      // Status rule. SQLite: a relay whose database file is not encrypted is not healthy (fail
      // closed). PostgreSQL (decision F4): the status code means only "can serve" — the database
      // answers on the primary, JWKS and the event loop are fine. Volume encryption, archive age
      // and backup age are body fields (and alerts of the provisioning tool), never the status.
      const healthy =
        store.kind === 'postgres'
          ? storageOk && jwksOk && eventLoopOk
          : storageOk && storageEncrypted && jwksOk && eventLoopOk
      const statusCode = healthy ? 200 : 503
      const status = healthy ? 'ok' : 'degraded'

      let pendingCapsules = 0
      try {
        pendingCapsules = await store.countPending()
      } catch {
        // storage failed
      }

      let database: DatabaseHealth | undefined
      if (store.describeDatabase) {
        try {
          database = await store.describeDatabase()
        } catch {
          database = undefined
        }
      }

      return {
        status,
        statusCode,
        payload: {
          status,
          connected_clients: wsManager.getConnectedCount(),
          pending_capsules: pendingCapsules,
          uptime: Math.round((Date.now() - startTime) / 1000),
          storage_ok: storageOk,
          storage_encrypted: storageEncrypted,
          jwks_ok: jwksOk,
          event_loop_ok: eventLoopOk,
          build: relayBuildStamp(),
          wire_contract_version: RELAY_WIRE_CONTRACT_VERSION,
          host_ai_p2p_signaling: {
            supported: true,
            schema_version: P2P_SIGNAL_SCHEMA_VERSION,
            ws_path: '/beap/ws',
            signal_path: '/beap/p2p-signal',
          },
          ...(database ? { database } : {}),
        },
      }
    },
  }
}
