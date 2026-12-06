/**
 * Pending relay settings from the dev session tooling (scripts/session/configure-coordination-
 * worker.cjs, used by `pnpm session:start` / `session:configure-remote`).
 *
 * The ledger is encrypted with a safeStorage-wrapped key that a script outside the app cannot
 * unwrap, so the tooling no longer writes the database. It writes `p2p-config.pending.json`
 * (relay URLs only, no secrets) next to the ledger, and the app applies it once when the ledger
 * opens, then deletes the file.
 */
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { upsertP2PConfig } from './p2pConfig'

export const PENDING_P2P_CONFIG_FILE = 'p2p-config.pending.json'

function validUrl(value: unknown, protocols: string[]): string | null {
  if (typeof value !== 'string' || value.length > 512) return null
  try {
    const u = new URL(value)
    return protocols.includes(u.protocol) ? value : null
  } catch {
    return null
  }
}

/** Apply and delete the pending file in `dir`, if any. Returns true when settings were applied. */
export function applyPendingP2pConfig(db: any, dir: string, log: (msg: string) => void = console.log): boolean {
  const path = join(dir, PENDING_P2P_CONFIG_FILE)
  if (!existsSync(path)) return false
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    const coordination_url = validUrl(raw?.coordination_url, ['http:', 'https:'])
    const coordination_ws_url = validUrl(raw?.coordination_ws_url, ['ws:', 'wss:'])
    if (!coordination_url || !coordination_ws_url) {
      log('[P2P] Pending relay settings ignored: invalid URLs')
      return false
    }
    upsertP2PConfig(db, {
      relay_mode: 'local',
      coordination_url,
      coordination_ws_url,
      coordination_enabled: true,
      enabled: false,
      port: 0,
      local_p2p_endpoint: null,
    } as any)
    log(`[P2P] Applied pending relay settings: ${coordination_url} ${coordination_ws_url}`)
    return true
  } catch (e: any) {
    log(`[P2P] Pending relay settings not applied: ${e?.message ?? e}`)
    return false
  } finally {
    try {
      unlinkSync(path)
    } catch {
      /* ignore */
    }
  }
}
