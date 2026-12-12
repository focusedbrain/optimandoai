/**
 * Coordination Service — Self-healing session cleanup
 * Purges: expired capsules, acknowledged capsules, stale handshake state.
 */

import type { RelayStore } from './relayStore.js'
import type { CoordinationConfig } from './config.js'

export interface CleanupAdapter {
  run(): Promise<{ expired: number; acknowledged: number; staleHandshakes: number }>
  startInterval(): ReturnType<typeof setInterval>
}

export function createCleanup(
  store: Pick<RelayStore, 'cleanupExpired' | 'cleanupAcknowledged' | 'cleanupStaleHandshakes'>,
  config: CoordinationConfig,
): CleanupAdapter {
  const intervalMs = 60 * 60 * 1000 // 1 hour

  return {
    async run(): Promise<{ expired: number; acknowledged: number; staleHandshakes: number }> {
      const expired = await store.cleanupExpired()
      const acknowledged = await store.cleanupAcknowledged()
      const staleHandshakes = await store.cleanupStaleHandshakes(config.handshake_ttl_seconds)
      return { expired, acknowledged, staleHandshakes }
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
