/**
 * Coordination Service — removal of relay data by its retention rules.
 * Expired capsules, capsules one hour after their ACK, handshake registrations not
 * used for handshake_ttl_seconds, e-mail routes not matched within EMAIL_ROUTE_UNMATCHED_TTL_SECONDS
 * (decision D-A), and the store's other rules (quota months, removal log, orphaned health reports).
 */

import type { RelayStore } from './relayStore.js'
import type { CoordinationConfig } from './config.js'
import { EMAIL_ROUTE_UNMATCHED_TTL_SECONDS } from './emailRoute.js'

export interface CleanupResult {
  expired: number
  acknowledged: number
  staleHandshakes: number
  unmatchedEmailRoutes: number
  retention: number
}

export interface CleanupAdapter {
  run(): Promise<CleanupResult>
  startInterval(): ReturnType<typeof setInterval>
}

export function createCleanup(
  store: Pick<RelayStore, 'cleanupExpired' | 'cleanupAcknowledged' | 'cleanupStaleHandshakes' | 'cleanupUnmatchedEmailRoutes' | 'cleanupRetention'>,
  config: CoordinationConfig,
): CleanupAdapter {
  const intervalMs = 60 * 60 * 1000 // 1 hour

  return {
    async run(): Promise<CleanupResult> {
      const expired = await store.cleanupExpired()
      const acknowledged = await store.cleanupAcknowledged()
      const staleHandshakes = await store.cleanupStaleHandshakes(config.handshake_ttl_seconds)
      const unmatchedEmailRoutes = await store.cleanupUnmatchedEmailRoutes(EMAIL_ROUTE_UNMATCHED_TTL_SECONDS)
      const retention = await store.cleanupRetention()
      return { expired, acknowledged, staleHandshakes, unmatchedEmailRoutes, retention }
    },

    startInterval(): ReturnType<typeof setInterval> {
      const tick = () => {
        this.run().catch((err: unknown) => {
          console.error('[Coordination] cleanup failed:', err instanceof Error ? err.message : String(err))
        })
      }
      tick()
      return setInterval(tick, intervalMs)
    },
  }
}
