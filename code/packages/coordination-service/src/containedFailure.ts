/**
 * One log line for a failure that is contained on purpose (a WebSocket frame, a background
 * delivery, a diagnostic): the relay keeps running and the work is retried on the next event.
 * Logged by place and error class only, never with capsule data or secrets.
 */
import { RelayStoreUnavailableError } from './postgresRelayStore.js'

export function logContainedFailure(where: string, err: unknown): void {
  console.error('[Coordination] CONTAINED_FAILURE', {
    where,
    error: err instanceof Error ? err.name : typeof err,
    store_unavailable: err instanceof RelayStoreUnavailableError,
  })
}
