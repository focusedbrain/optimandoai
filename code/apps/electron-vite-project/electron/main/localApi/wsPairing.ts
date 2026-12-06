/**
 * Local API (WebSocket 127.0.0.1:51247) origin allowlist and pairing.
 *
 * The per-launch HTTP secret (X-Launch-Secret) is sent only to sockets whose Origin is on the
 * allowlist. The allowlist is:
 *   - origins configured in env WRDESK_LOCAL_API_ALLOWED_ORIGINS (comma-separated, exact match), plus
 *   - origins the user has paired (persisted in `local-api-pairing.json` under userData).
 *
 * Pairing: a new browser-extension origin (`chrome-extension://<32 a-p>`) may open a socket, but it
 * receives no secret and its messages are ignored until the user approves it in a native dialog of
 * the desktop app. Web pages cannot produce an extension Origin header (the browser sets it) and
 * cannot click a native dialog, so they can neither be allowlisted nor pair.
 *
 * Everything else (http/https pages, `null`, a missing Origin) is rejected at the upgrade with 403.
 */

import fs from 'fs'
import path from 'path'

export const LOCAL_API_ALLOWED_ORIGINS_ENV = 'WRDESK_LOCAL_API_ALLOWED_ORIGINS'
export const LOCAL_API_PAIRING_FILE_ENV = 'WRDESK_LOCAL_API_PAIRING_FILE'
export const LOCAL_API_PAIRING_FILE_NAME = 'local-api-pairing.json'

/** Chromium extension origin (Chrome, Edge, Brave, …): 32 characters a–p. */
const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/

export function normalizeOrigin(origin: string | undefined | null): string | null {
  if (typeof origin !== 'string') return null
  const o = origin.trim().replace(/\/+$/, '').toLowerCase()
  return o.length > 0 ? o : null
}

export function isBrowserExtensionOrigin(origin: string | null): boolean {
  return !!origin && EXTENSION_ORIGIN_RE.test(origin)
}

export function parseConfiguredOrigins(raw: string | undefined): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map((s) => normalizeOrigin(s))
    .filter((s): s is string => !!s)
}

/** Host header must name the loopback listener (defends against DNS-rebinding style hosts). */
export function isLoopbackHostHeader(host: string | undefined, port: number): boolean {
  if (typeof host !== 'string') return false
  const h = host.trim().toLowerCase()
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`
}

export interface PairingStore {
  load(): string[]
  save(origins: string[]): void
}

export function createFilePairingStore(filePath: string | null): PairingStore {
  return {
    load() {
      if (!filePath) return []
      try {
        if (!fs.existsSync(filePath)) return []
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { pairedOrigins?: unknown }
        return Array.isArray(raw?.pairedOrigins)
          ? raw.pairedOrigins.map((o) => normalizeOrigin(String(o))).filter((o): o is string => isBrowserExtensionOrigin(o))
          : []
      } catch {
        return []
      }
    },
    save(origins) {
      if (!filePath) return
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, JSON.stringify({ pairedOrigins: origins }, null, 2), 'utf8')
    },
  }
}

export type OriginDecision = 'allowed' | 'needs_pairing' | 'rejected'

export interface LocalApiPairingDeps {
  store: PairingStore
  configuredOrigins: string[]
  /** Ask the user (native dialog). Resolves true only on an explicit "Allow". */
  prompt: (origin: string) => Promise<boolean>
  log?: (msg: string) => void
}

export class LocalApiPairing {
  private paired: Set<string>
  private readonly configured: Set<string>
  private readonly deniedThisRun = new Set<string>()
  private readonly pending = new Map<string, Promise<boolean>>()

  constructor(private readonly deps: LocalApiPairingDeps) {
    this.configured = new Set(deps.configuredOrigins.map((o) => normalizeOrigin(o)).filter((o): o is string => !!o))
    this.paired = new Set(deps.store.load())
  }

  classify(originRaw: string | undefined | null): OriginDecision {
    const origin = normalizeOrigin(originRaw)
    if (!origin) return 'rejected'
    if (this.configured.has(origin) || this.paired.has(origin)) return 'allowed'
    if (!isBrowserExtensionOrigin(origin)) return 'rejected'
    if (this.deniedThisRun.has(origin)) return 'rejected'
    return 'needs_pairing'
  }

  isAllowed(originRaw: string | undefined | null): boolean {
    return this.classify(originRaw) === 'allowed'
  }

  /**
   * Ask the user once per origin (concurrent sockets share one prompt). Approval is persisted;
   * denial is remembered until the app restarts.
   */
  requestPairing(originRaw: string | undefined | null): Promise<boolean> {
    const origin = normalizeOrigin(originRaw)
    const decision = this.classify(origin)
    if (decision === 'allowed') return Promise.resolve(true)
    if (decision === 'rejected' || !origin) return Promise.resolve(false)
    const existing = this.pending.get(origin)
    if (existing) return existing
    const p = (async () => {
      let ok = false
      try {
        ok = (await this.deps.prompt(origin)) === true
      } catch (e) {
        this.deps.log?.(`[LOCAL_API] pairing prompt failed for ${origin}: ${(e as Error)?.message ?? e}`)
        ok = false
      }
      if (ok) {
        this.paired.add(origin)
        try {
          this.deps.store.save([...this.paired])
        } catch (e) {
          this.deps.log?.(`[LOCAL_API] could not persist pairing: ${(e as Error)?.message ?? e}`)
        }
        this.deps.log?.(`[LOCAL_API] paired origin ${origin}`)
      } else {
        this.deniedThisRun.add(origin)
        this.deps.log?.(`[LOCAL_API] pairing denied for ${origin} (until restart)`)
      }
      return ok
    })().finally(() => this.pending.delete(origin))
    this.pending.set(origin, p)
    return p
  }

  /** Remove a pairing (for a future settings UI). */
  unpair(originRaw: string): void {
    const origin = normalizeOrigin(originRaw)
    if (!origin || !this.paired.delete(origin)) return
    this.deps.store.save([...this.paired])
  }

  listPaired(): string[] {
    return [...this.paired]
  }
}

/**
 * `verifyClient` for the `ws` WebSocketServer (callback form, so rejections answer 403):
 * Host must be the loopback listener, and the Origin must be allowlisted/paired or a
 * browser-extension origin that may ask to pair.
 */
export function createLocalApiVerifyClient(
  pairing: LocalApiPairing,
  port: number,
  warn: (msg: string) => void = (m) => console.warn(m),
): (
  info: { origin?: string; req: { headers: Record<string, string | string[] | undefined> } },
  cb: (result: boolean, code?: number, message?: string) => void,
) => void {
  return (info, cb) => {
    const host = info.req?.headers?.host
    if (!isLoopbackHostHeader(typeof host === 'string' ? host : undefined, port)) {
      warn('[MAIN] WebSocket upgrade rejected: unexpected Host header')
      cb(false, 403, 'Forbidden')
      return
    }
    if (pairing.classify(info.origin) === 'rejected') {
      warn(`[MAIN] WebSocket upgrade rejected: origin not allowed: ${String(info.origin ?? '(none)').slice(0, 120)}`)
      cb(false, 403, 'Forbidden')
      return
    }
    cb(true)
  }
}
