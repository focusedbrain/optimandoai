/**
 * Coordination Service — removal of relay data by its retention rules.
 * Expired capsules, stubs of acknowledged capsules one hour after the ACK (the capsule itself goes at
 * the ACK), invitations closed for CLOSED_INVITATION_KEEP_SECONDS (their ids are then recorded as
 * closed), and the store's other rules (quota months, removal log, orphaned health reports, closed
 * ids after CLOSED_HANDSHAKE_KEEP_SECONDS). Handshake registrations are not removed by inactivity
 * (Q7); an open invitation is not removed either, it closes (handshakeRegistry.ts).
 */

import type { RelayStore } from './relayStore.js'
import type { CoordinationConfig } from './config.js'

export interface CleanupResult {
  expired: number
  acknowledged: number
  closedInvitations: number
  retention: number
}

export interface CleanupAdapter {
  run(): Promise<CleanupResult>
  startInterval(): ReturnType<typeof setInterval>
}

export function createCleanup(
  store: Pick<RelayStore, 'cleanupExpired' | 'cleanupAcknowledged' | 'cleanupClosedInvitations' | 'cleanupRetention'>,
  _config: CoordinationConfig,
): CleanupAdapter {
  const intervalMs = 60 * 60 * 1000 // 1 hour

  return {
    async run(): Promise<CleanupResult> {
      const expired = await store.cleanupExpired()
      const acknowledged = await store.cleanupAcknowledged()
      const closedInvitations = await store.cleanupClosedInvitations()
      const retention = await store.cleanupRetention()
      return { expired, acknowledged, closedInvitations, retention }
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
