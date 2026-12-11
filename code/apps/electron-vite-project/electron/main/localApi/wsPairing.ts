/**
 * Local API (WebSocket 127.0.0.1:51247) origin allowlist and pairing.
 *
 * The per-launch HTTP secret (X-Launch-Secret) is sent only to sockets whose Origin is on the
 * allowlist. The allowlist is:
 *   - origins configured in env WRDESK_LOCAL_API_ALLOWED_ORIGINS (comma-separated, exact match), plus
 *   - origins the user has paired (persisted in `local-api-pairing.json` under userData).
 *
 * Pairing: a new browser-extension origin (`chrome-extension://<32 a-p>`) may open a socket, but it
 * receives no secret and its messages are ignored until the user approves it in an approval window
 * of the desktop app (approvalPrompt.ts). While it waits it receives only its typed approval status
 * (pending / denied / expired). Web pages cannot produce an extension Origin header (the browser
 * sets it) and cannot click a desktop window, so they can neither be allowlisted nor pair.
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

/**
 * Typed approval state of one extension origin, as sent to the extension over the local socket.
 * (`app_not_running` exists only on the extension side: it is what the extension concludes when
 * nothing answers on the loopback port.)
 */
export type LocalApiApprovalState = 'approval_pending' | 'approval_denied' | 'approval_expired' | 'connected'

export interface LocalApiApprovalStatus {
  origin: string
  state: LocalApiApprovalState
  /** Epoch ms at which a pending approval expires. */
  expiresAt?: number
  /** Epoch ms before which "Ask again" is refused after a denial (stops prompt spam). */
  askAgainAfter?: number
}

/** User-facing text for each state (the extension shows its own copy of these texts). */
export function approvalStatusText(state: LocalApiApprovalState): string {
  switch (state) {
    case 'approval_pending':
      return 'Waiting for your confirmation in the Optirando desktop app.'
    case 'approval_denied':
      return 'This browser extension was denied access in the Optirando desktop app.'
    case 'approval_expired':
      return 'The confirmation request in the Optirando desktop app expired.'
    default:
      return 'Connected to the Optirando desktop app.'
  }
}

/** One structured log line per transition: `[LOCAL_API_APPROVAL] {"event":…}`. */
export type LocalApiApprovalEvent =
  | 'requested'
  | 'shown'
  | 'focused'
  | 'approved'
  | 'denied'
  | 'expired'
  | 'revoked'
  | 'ask_again_refused'

export const LOCAL_API_APPROVAL_TIMEOUT_ENV = 'WRDESK_LOCAL_API_APPROVAL_TIMEOUT_MS'
export const DEFAULT_APPROVAL_TIMEOUT_MS = 2 * 60_000
/** After a denial, "Ask again" from the extension is refused for this long. */
export const ASK_AGAIN_COOLDOWN_MS = 10_000

/** Approval timeout from the environment, clamped to 10 s … 30 min; default 2 minutes. */
export function parseApprovalTimeoutMs(raw: string | undefined): number {
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_APPROVAL_TIMEOUT_MS
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_APPROVAL_TIMEOUT_MS
  return Math.min(Math.max(Math.floor(n), 10_000), 30 * 60_000)
}

/**
 * The native approval prompt (implemented in approvalPrompt.ts, which brings every window it
 * opens to the front).
 */
export interface ApprovalPrompter {
  /** Show the prompt. Resolves 'allow' only on an explicit Allow; Deny or a closed window is 'deny'. */
  open(origin: string, opts: { expiresAt: number; onShown: () => void }): Promise<'allow' | 'deny'>
  /** Bring the open prompt for this origin to the front again. False when none is open. */
  focus(origin: string): boolean
  /** Close the prompt without a decision (expiry). */
  close(origin: string): void
}

export interface LocalApiPairingDeps {
  store: PairingStore
  configuredOrigins: string[]
  prompter: ApprovalPrompter
  /** Pending approvals expire after this long (default 2 minutes). */
  timeoutMs?: number
  now?: () => number
  log?: (msg: string) => void
  /** Called on every state change of an origin, to push the typed status to its sockets. */
  onStatus?: (status: LocalApiApprovalStatus) => void
}

type PendingEntry = {
  kind: 'pending'
  expiresAt: number
  promise: Promise<boolean>
}
type Entry = PendingEntry | { kind: 'denied'; at: number } | { kind: 'expired'; at: number }

/**
 * Approval state machine per extension origin:
 *
 *   (unknown) --request--> pending --Allow--> approved (persisted; never asked again)
 *                                  --Deny / window closed--> denied (this run only)
 *                                  --timeout--> expired (this run only)
 *   denied / expired --askAgain--> pending          (denied: only after ASK_AGAIN_COOLDOWN_MS)
 *
 * Everything is fail-closed: only `approved` (or a configured origin) is ever `allowed`.
 */
export class LocalApiPairing {
  private paired: Set<string>
  private readonly configured: Set<string>
  private readonly entries = new Map<string, Entry>()
  private readonly timeoutMs: number
  private readonly now: () => number

  constructor(private readonly deps: LocalApiPairingDeps) {
    this.configured = new Set(deps.configuredOrigins.map((o) => normalizeOrigin(o)).filter((o): o is string => !!o))
    this.paired = new Set(deps.store.load())
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
    this.now = deps.now ?? (() => Date.now())
  }

  /**
   * Upgrade decision. Unknown, denied and expired extension origins may open a socket: they get
   * their typed status only (no secret, no message handling), so the extension can tell the user
   * what is going on and offer "Ask again". Web pages and missing origins are rejected.
   */
  classify(originRaw: string | undefined | null): OriginDecision {
    const origin = normalizeOrigin(originRaw)
    if (!origin) return 'rejected'
    if (this.configured.has(origin) || this.paired.has(origin)) return 'allowed'
    if (!isBrowserExtensionOrigin(origin)) return 'rejected'
    return 'needs_pairing'
  }

  isAllowed(originRaw: string | undefined | null): boolean {
    return this.classify(originRaw) === 'allowed'
  }

  /** Typed status of an origin, or null when it is not an extension origin or was never asked about. */
  status(originRaw: string | undefined | null): LocalApiApprovalStatus | null {
    const origin = normalizeOrigin(originRaw)
    if (!origin) return null
    if (this.isAllowed(origin)) return { origin, state: 'connected' }
    if (!isBrowserExtensionOrigin(origin)) return null
    const e = this.entries.get(origin)
    if (!e) return null
    if (e.kind === 'pending') return { origin, state: 'approval_pending', expiresAt: e.expiresAt }
    if (e.kind === 'denied') return { origin, state: 'approval_denied', askAgainAfter: e.at + ASK_AGAIN_COOLDOWN_MS }
    return { origin, state: 'approval_expired' }
  }

  /**
   * Ask the user once per origin. A second request while the prompt is open brings that prompt
   * to the front instead of opening another one. After a denial or expiry nothing is asked again
   * automatically; only an explicit `askAgain` re-opens the prompt.
   */
  requestPairing(originRaw: string | undefined | null): Promise<boolean> {
    const origin = normalizeOrigin(originRaw)
    const decision = this.classify(origin)
    if (decision === 'allowed') return Promise.resolve(true)
    if (decision === 'rejected' || !origin) return Promise.resolve(false)
    const e = this.entries.get(origin)
    if (e?.kind === 'pending') {
      this.focus(origin)
      return e.promise
    }
    if (e) return Promise.resolve(false)
    return this.startPrompt(origin)
  }

  /** "Ask again" from the extension after a denial or expiry (or "show" while pending). */
  askAgain(originRaw: string | undefined | null): Promise<boolean> {
    const origin = normalizeOrigin(originRaw)
    const decision = this.classify(origin)
    if (decision === 'allowed') return Promise.resolve(true)
    if (decision === 'rejected' || !origin) return Promise.resolve(false)
    const e = this.entries.get(origin)
    if (e?.kind === 'pending') {
      this.focus(origin)
      return e.promise
    }
    if (e?.kind === 'denied' && this.now() < e.at + ASK_AGAIN_COOLDOWN_MS) {
      this.event('ask_again_refused', origin, { retryAfter: new Date(e.at + ASK_AGAIN_COOLDOWN_MS).toISOString() })
      this.emit(origin)
      return Promise.resolve(false)
    }
    this.entries.delete(origin)
    return this.startPrompt(origin)
  }

  /** Bring the open prompt for this origin to the front. False when nothing is pending. */
  focus(originRaw: string | undefined | null): boolean {
    const origin = normalizeOrigin(originRaw)
    if (!origin || this.entries.get(origin)?.kind !== 'pending') return false
    let ok = false
    try {
      ok = this.deps.prompter.focus(origin)
    } catch {
      ok = false
    }
    this.event('focused', origin, { found: ok })
    return ok
  }

  private startPrompt(origin: string): Promise<boolean> {
    const expiresAt = this.now() + this.timeoutMs
    let settled = false
    let resolvePromise!: (ok: boolean) => void
    const promise = new Promise<boolean>((r) => {
      resolvePromise = r
    })
    const settle = (how: 'approved' | 'denied' | 'expired', extra?: Record<string, unknown>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (how === 'approved') {
        this.entries.delete(origin)
        this.paired.add(origin)
        try {
          this.deps.store.save([...this.paired])
        } catch (e) {
          this.deps.log?.(`[LOCAL_API] could not persist pairing: ${(e as Error)?.message ?? e}`)
        }
      } else {
        this.entries.set(origin, { kind: how, at: this.now() })
      }
      this.event(how, origin, extra)
      this.emit(origin)
      resolvePromise(how === 'approved')
    }
    const timer = setTimeout(() => {
      if (settled) return
      try {
        this.deps.prompter.close(origin)
      } catch {
        /* window already gone */
      }
      settle('expired')
    }, this.timeoutMs)

    this.entries.set(origin, { kind: 'pending', expiresAt, promise })
    this.event('requested', origin, { expiresAt: new Date(expiresAt).toISOString() })
    this.emit(origin)

    let opened: Promise<'allow' | 'deny'>
    try {
      opened = this.deps.prompter.open(origin, { expiresAt, onShown: () => this.event('shown', origin) })
    } catch (e) {
      opened = Promise.reject(e)
    }
    opened.then(
      (r) => settle(r === 'allow' ? 'approved' : 'denied'),
      (e) => settle('denied', { reason: `prompt failed: ${(e as Error)?.message ?? String(e)}` }),
    )
    return promise
  }

  /** Remove an approval (Settings). Configured origins come from the environment and cannot be revoked here. */
  revoke(originRaw: string): boolean {
    const origin = normalizeOrigin(originRaw)
    if (!origin || !this.paired.delete(origin)) return false
    this.deps.store.save([...this.paired])
    this.event('revoked', origin)
    return true
  }

  /** @deprecated use revoke */
  unpair(originRaw: string): void {
    this.revoke(originRaw)
  }

  listPaired(): string[] {
    return [...this.paired]
  }

  listConfigured(): string[] {
    return [...this.configured]
  }

  private emit(origin: string): void {
    const st = this.status(origin)
    if (st) {
      try {
        this.deps.onStatus?.(st)
      } catch {
        /* listener errors never change the decision */
      }
    }
  }

  private event(event: LocalApiApprovalEvent, origin: string, extra?: Record<string, unknown>): void {
    this.deps.log?.(
      `[LOCAL_API_APPROVAL] ${JSON.stringify({ event, origin, at: new Date(this.now()).toISOString(), ...(extra ?? {}) })}`,
    )
  }
}

/** The typed status message pushed to a not-yet-approved socket. */
export function approvalStatusMessage(status: LocalApiApprovalStatus): string {
  return JSON.stringify({ type: 'ELECTRON_PAIRING_STATUS', ...status, message: approvalStatusText(status.state) })
}

/**
 * A message from a socket that is not approved. Nothing is handled except two requests: bring the
 * approval window to the front (`LOCAL_API_APPROVAL_FOCUS`) and ask again after a denial or expiry
 * (`LOCAL_API_APPROVAL_REQUEST`). Returns the replies to send: always the typed status, and for a
 * request with an `id` an immediate typed answer `{ id, success: false, approvalState, error }`,
 * so no RPC waits for a timeout or ends in a generic error while approval applies.
 */
export function handleUnapprovedMessage(pairing: LocalApiPairing, origin: string | undefined, raw: unknown): string[] {
  let m: { type?: unknown; id?: unknown } | null = null
  try {
    m = JSON.parse(String(raw))
  } catch {
    m = null
  }
  const t = String(m?.type ?? '')
  if (t === 'LOCAL_API_APPROVAL_FOCUS') pairing.focus(origin)
  else if (t === 'LOCAL_API_APPROVAL_REQUEST') void pairing.askAgain(origin)
  const st = pairing.status(origin)
  if (!st || st.state === 'connected') return [JSON.stringify({ type: 'ELECTRON_PAIRING_REQUIRED' })]
  const out = [approvalStatusMessage(st)]
  if (m && (typeof m.id === 'string' || typeof m.id === 'number')) {
    out.push(JSON.stringify({ id: m.id, success: false, approvalState: st.state, error: approvalStatusText(st.state) }))
  }
  return out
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
