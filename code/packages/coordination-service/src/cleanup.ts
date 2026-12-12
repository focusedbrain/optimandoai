/**
 * Coordination Service — removal of relay data by its retention rules.
 * Expired capsules, stubs of acknowledged capsules one hour after the ACK (the capsule itself goes at
 * the ACK), e-mail routes not matched within EMAIL_ROUTE_UNMATCHED_TTL_SECONDS (decision D-A), and the
 * store's other rules (quota months, removal log, orphaned health reports). Handshake registrations
 * are not removed by inactivity (Q7).
 */

import type { RelayStore } from './relayStore.js'
import type { CoordinationConfig } from './config.js'
import { EMAIL_ROUTE_UNMATCHED_TTL_SECONDS } from './emailRoute.js'

export interface CleanupResult {
  expired: number
  acknowledged: number
  unmatchedEmailRoutes: number
  retention: number
}

export interface CleanupAdapter {
  run(): Promise<CleanupResult>
  startInterval(): ReturnType<typeof setInterval>
}

export function createCleanup(
  store: Pick<RelayStore, 'cleanupExpired' | 'cleanupAcknowledged' | 'cleanupUnmatchedEmailRoutes' | 'cleanupRetention'>,
  _config: CoordinationConfig,
): CleanupAdapter {
  const intervalMs = 60 * 60 * 1000 // 1 hour

  return {
    async run(): Promise<CleanupResult> {
      const expired = await store.cleanupExpired()
      const acknowledged = await store.cleanupAcknowledged()
      const unmatchedEmailRoutes = await store.cleanupUnmatchedEmailRoutes(EMAIL_ROUTE_UNMATCHED_TTL_SECONDS)
      const retention = await store.cleanupRetention()
      return { expired, acknowledged, unmatchedEmailRoutes, retention }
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
