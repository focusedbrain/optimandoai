/**
 * Start the relay once its database can serve. A database failure never ends the relay process:
 * while the database is not reachable, still starting, or a replica not yet promoted (a
 * retryable RelayStoreUnavailableError), the start is tried again after a growing pause (1, 2, 4,
 * 8, 16, then every 30 s), each attempt logged with its reason. A wrong configuration (superuser
 * role, TLS not as configured, schema) is not a database failure: it is thrown, and the relay does
 * not start (B5).
 */
import type { CoordinationConfig } from './config.js'
import { RelayStoreUnavailableError } from './postgresRelayStore.js'
import { createServer } from './server.js'

export const START_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]

export interface StartOptions {
  log?: (line: string) => void
  delaysMs?: readonly number[]
  create?: typeof createServer
}

export async function createServerWhenDatabaseReady(
  config: CoordinationConfig,
  opts: StartOptions = {},
): Promise<Awaited<ReturnType<typeof createServer>>> {
  const log = opts.log ?? ((line: string) => console.error(line))
  const delays = opts.delaysMs ?? START_RETRY_DELAYS_MS
  const create = opts.create ?? createServer
  for (let attempt = 1; ; attempt++) {
    try {
      const created = await create(config)
      if (attempt > 1) log(`[Coordination] database ready after ${attempt} attempts`)
      return created
    } catch (err) {
      if (!(err instanceof RelayStoreUnavailableError && err.retryable)) throw err
      const wait = delays[Math.min(attempt - 1, delays.length - 1)]
      log(`[Coordination] database not ready (attempt ${attempt}): ${err.message}; next attempt in ${wait / 1000} s`)
      await new Promise((r) => setTimeout(r, wait))
    }
  }
}
