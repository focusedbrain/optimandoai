/**
 * Desktop windows for browser-extension approval (local API pairing).
 *
 *   - the approval prompt ("A browser extension wants to connect to WR Desk"), and
 *   - the list of approved extensions with "Revoke" (opened from the tray menu).
 *
 * Every window here is created by `openForegroundWindow`, which brings it to the front once it is
 * ready (restore, show, always on top, focus, flash the taskbar entry). A guard test checks that
 * no other code path in this file creates a window.
 *
 * The pages are static HTML with JavaScript disabled. Buttons submit a form to a fixed, never-loaded
 * URL; the main process reads the decision from `will-navigate` and cancels the navigation. The
 * page cannot load anything, run script or open windows.
 */

import crypto from 'crypto'

/** The subset of Electron's BrowserWindow used here (lets tests pass a fake). */
export interface PromptWindowLike {
  isDestroyed(): boolean
  isMinimized(): boolean
  isVisible(): boolean
  restore(): void
  show(): void
  focus(): void
  moveTop(): void
  setAlwaysOnTop(flag: boolean): void
  flashFrame(flag: boolean): void
  close(): void
  once(event: 'ready-to-show' | 'closed', listener: () => void): unknown
  on(event: 'focus' | 'closed', listener: () => void): unknown
  loadURL(url: string): Promise<void>
  webContents: {
    on(event: 'will-navigate', listener: (e: { preventDefault(): void }, url: string) => void): unknown
    setWindowOpenHandler(handler: () => { action: 'deny' }): void
  }
}

export interface ApprovalWindowDeps {
  /** Creates an Electron BrowserWindow with these options. */
  createWindow(options: Record<string, unknown>): PromptWindowLike
  /** The main WR Desk window, if any. Used as modal parent only while it is visible. */
  getMainWindow(): PromptWindowLike | null | undefined
  /** OS notification; `onClick` must run when the user clicks it. */
  notify?(opts: { title: string; body: string; onClick: () => void }): void
  log?(msg: string): void
}

const DECISION_HOST = 'https://wrdesk-approval.invalid'
export const APPROVAL_WINDOW_TITLE = 'Optirando needs your confirmation'
export const APPROVAL_NOTIFICATION_TITLE = 'Optirando needs your confirmation'
export const APPROVAL_NOTIFICATION_BODY =
  'A browser extension wants to connect to WR Desk. Click to review the request.'

/**
 * The foreground routine. Restores, shows, raises and focuses a window and flashes its taskbar
 * entry (Windows: taskbar flash; Linux: urgency hint). The flash stops when the window gets focus.
 */
export function bringWindowToFront(w: PromptWindowLike, opts: { alwaysOnTop: boolean }): void {
  if (w.isDestroyed()) return
  if (w.isMinimized()) w.restore()
  if (!w.isVisible()) w.show()
  if (opts.alwaysOnTop) w.setAlwaysOnTop(true)
  w.moveTop()
  w.show()
  w.focus()
  w.flashFrame(true)
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function pageUrl(title: string, bodyHtml: string): string {
  const html =
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action ${DECISION_HOST}">` +
    `<title>${escapeHtml(title)}</title><style>` +
    'body{font:14px/1.45 "Segoe UI",system-ui,sans-serif;margin:0;padding:20px 22px;color:#0f172a;background:#fff}' +
    'h1{font-size:16px;margin:0 0 10px}p{margin:0 0 10px}code{font-size:12px;word-break:break-all;background:#f1f5f9;padding:1px 4px;border-radius:4px}' +
    '.muted{color:#64748b;font-size:12px}.row{display:flex;gap:10px;justify-content:flex-end;margin-top:14px}' +
    'button{font:inherit;padding:7px 18px;border-radius:6px;border:1px solid #cbd5e1;background:#fff;cursor:pointer}' +
    'button.primary{background:#4f46e5;border-color:#4f46e5;color:#fff}button:focus{outline:2px solid #6366f1;outline-offset:2px}' +
    'ul{padding:0;margin:0;list-style:none}li{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid #e2e8f0}' +
    `</style></head><body>${bodyHtml}</body></html>`
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
}

/**
 * The only place in this file that creates a window. Applies safe web preferences, blocks every
 * navigation (handing decision URLs to `onDecision`) and runs the foreground routine as soon as
 * the window is ready to show.
 */
function openForegroundWindow(
  deps: ApprovalWindowDeps,
  options: Record<string, unknown>,
  url: string,
  onDecision: (url: URL) => void,
  onShown?: () => void,
): PromptWindowLike {
  const main = deps.getMainWindow()
  const parent = main && !main.isDestroyed() && main.isVisible() ? main : null
  // A visible main window becomes the modal parent: restore it first so the modal is on screen.
  if (parent) bringWindowToFront(parent, { alwaysOnTop: false })
  const w = deps.createWindow({
    ...options,
    show: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    autoHideMenuBar: true,
    maximizable: false,
    fullscreenable: false,
    ...(parent ? { parent, modal: true } : {}),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
      spellcheck: false,
      devTools: false,
    },
  })
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  w.webContents.on('will-navigate', (e, target) => {
    e.preventDefault()
    let parsed: URL | null = null
    try {
      parsed = new URL(target)
    } catch {
      parsed = null
    }
    if (parsed && parsed.origin === DECISION_HOST) onDecision(parsed)
  })
  w.on('focus', () => {
    try {
      w.flashFrame(false)
    } catch {
      /* destroyed */
    }
  })
  let shown = false
  const showNow = () => {
    if (shown || w.isDestroyed()) return
    shown = true
    bringWindowToFront(w, { alwaysOnTop: true })
    onShown?.()
  }
  w.once('ready-to-show', showNow)
  // Fallback: a window must never stay hidden because `ready-to-show` did not fire.
  setTimeout(showNow, 1500)
  void w.loadURL(url).catch((err) => deps.log?.(`[LOCAL_API_APPROVAL] window load failed: ${String(err)}`))
  return w
}

/** Approval prompt per origin; implements `ApprovalPrompter` from wsPairing.ts. */
export function createApprovalPrompter(deps: ApprovalWindowDeps) {
  const open = new Map<string, { window: PromptWindowLike; result: Promise<'allow' | 'deny'> }>()

  const focus = (origin: string): boolean => {
    const entry = open.get(origin)
    if (!entry || entry.window.isDestroyed()) return false
    const main = deps.getMainWindow()
    if (main && !main.isDestroyed() && main.isVisible()) bringWindowToFront(main, { alwaysOnTop: false })
    bringWindowToFront(entry.window, { alwaysOnTop: true })
    return true
  }

  return {
    open(origin: string, opts: { expiresAt: number; onShown: () => void }): Promise<'allow' | 'deny'> {
      const existing = open.get(origin)
      if (existing && !existing.window.isDestroyed()) {
        focus(origin)
        return existing.result
      }
      const nonce = crypto.randomBytes(16).toString('hex')
      const expires = new Date(opts.expiresAt).toLocaleTimeString()
      const body =
        '<h1>A browser extension wants to connect to WR Desk</h1>' +
        `<p>Origin: <code>${escapeHtml(origin)}</code></p>` +
        '<p>Allow only if this is the WR Desk extension you installed in this browser. Once allowed, it can use ' +
        'the local WR Desk API (vault, local model, mail). If you did not expect this, choose Deny.</p>' +
        `<p class="muted">This request expires at ${escapeHtml(expires)} if you do not answer.</p>` +
        `<form method="get" action="${DECISION_HOST}/decide"><input type="hidden" name="n" value="${nonce}">` +
        '<div class="row"><button type="submit" name="d" value="deny" autofocus>Deny</button>' +
        '<button class="primary" type="submit" name="d" value="allow">Allow</button></div></form>'

      let resolveResult!: (r: 'allow' | 'deny') => void
      const result = new Promise<'allow' | 'deny'>((r) => {
        resolveResult = r
      })
      let decided = false
      const decide = (r: 'allow' | 'deny') => {
        if (decided) return
        decided = true
        resolveResult(r)
      }
      const w = openForegroundWindow(
        deps,
        { width: 480, height: 330, resizable: false, minimizable: true, title: APPROVAL_WINDOW_TITLE },
        pageUrl(APPROVAL_WINDOW_TITLE, body),
        (url) => {
          if (url.pathname !== '/decide' || url.searchParams.get('n') !== nonce) return
          decide(url.searchParams.get('d') === 'allow' ? 'allow' : 'deny')
          try {
            w.close()
          } catch {
            /* already closed */
          }
        },
        () => {
          opts.onShown()
          try {
            deps.notify?.({
              title: APPROVAL_NOTIFICATION_TITLE,
              body: APPROVAL_NOTIFICATION_BODY,
              onClick: () => {
                focus(origin)
              },
            })
          } catch (e) {
            deps.log?.(`[LOCAL_API_APPROVAL] notification failed: ${(e as Error)?.message ?? e}`)
          }
        },
      )
      // Closing the window without a choice counts as Deny (fail-closed).
      w.once('closed', () => {
        open.delete(origin)
        decide('deny')
      })
      open.set(origin, { window: w, result })
      return result
    },

    focus,

    close(origin: string): void {
      const entry = open.get(origin)
      if (entry && !entry.window.isDestroyed()) entry.window.close()
    },
  }
}

export interface ApprovedExtensionsSource {
  list(): Array<{ origin: string; source: 'approved' | 'configured' }>
  revoke(origin: string): void
}

/** "Browser extensions" settings window: lists approved extensions, each with "Revoke". One instance. */
export function createApprovedExtensionsWindow(deps: ApprovalWindowDeps, source: ApprovedExtensionsSource) {
  let current: PromptWindowLike | null = null
  let nonce = ''

  const render = (): string => {
    nonce = crypto.randomBytes(16).toString('hex')
    const items = source.list()
    const rows = items.length
      ? items
          .map((it) =>
            it.source === 'configured'
              ? `<li><code>${escapeHtml(it.origin)}</code><span class="muted">set by WRDESK_LOCAL_API_ALLOWED_ORIGINS</span></li>`
              : `<li><code>${escapeHtml(it.origin)}</code><form method="get" action="${DECISION_HOST}/revoke">` +
                `<input type="hidden" name="n" value="${nonce}"><input type="hidden" name="origin" value="${escapeHtml(it.origin)}">` +
                '<button type="submit">Revoke</button></form></li>',
          )
          .join('')
      : '<li class="muted">No browser extension is approved.</li>'
    return pageUrl(
      'Browser extensions',
      '<h1>Browser extensions allowed to connect</h1>' +
        '<p class="muted">An approved extension is not asked again. Revoke disconnects it now; it has to be approved ' +
        'again on its next connection. Its access to the local API ends completely when WR Desk restarts.</p>' +
        `<ul>${rows}</ul>`,
    )
  }

  return {
    show(): void {
      if (current && !current.isDestroyed()) {
        void current.loadURL(render())
        bringWindowToFront(current, { alwaysOnTop: true })
        return
      }
      const w = openForegroundWindow(
        deps,
        { width: 620, height: 380, resizable: true, minimizable: true, title: 'Browser extensions' },
        render(),
        (url) => {
          if (url.pathname !== '/revoke' || url.searchParams.get('n') !== nonce) return
          const origin = url.searchParams.get('origin') ?? ''
          try {
            source.revoke(origin)
          } catch (e) {
            deps.log?.(`[LOCAL_API_APPROVAL] revoke failed: ${(e as Error)?.message ?? e}`)
          }
          if (!w.isDestroyed()) void w.loadURL(render())
        },
      )
      w.once('closed', () => {
        if (current === w) current = null
      })
      current = w
    },
  }
}
