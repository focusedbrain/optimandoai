import { handleElectronRpc, type ElectronRpcRequest } from './rpc/electronRpc'
import { WEBMCP_RESULT_VERSION } from './vault/autofill/webMcpConstants'
import type { BgWebMcpErrorCode } from './vault/autofill/webMcpAdapter'
import { extractAllTabsDom } from './utils/watchdogDomExtract'
import { maybePresentOrchestratorDisplayGridSession } from './services/presentOrchestratorDisplayGridSession'
import { findOpenSessionSurface } from './services/sessionSurfaceResolver'
import { activateSessionForOptimization } from './services/sessionActivationForOptimization'
import { createLaunchSecretFetch, isStaleLaunchSecretResponse } from './rpc/launchSecretFetch'
import {
  DESKTOP_APPROVAL_MSG,
  DesktopApprovalTracker,
  LOCAL_API_APPROVAL_FOCUS,
  LOCAL_API_APPROVAL_REQUEST,
  approvalBlockedHttpResponse,
  approvalBlockedResponse,
  isApprovalBlocking,
  parsePairingStatusMessage,
} from './desktopApproval/desktopApprovalState'

import { RUN_MODE_ALLOCATED_SESSION_TYPE } from './services/runModeAllocatedSessionAutomation'
import type { CustomModeRuntimeConfig } from './shared/ui/customModeRuntime'
import {
  parseModeIdFromIntervalAlarm,
  rescheduleModeIntervalAlarm,
  syncModeIntervalSchedulers,
  syncModeIntervalSchedulersFromStore,
} from './services/modeIntervalScheduler'

// ---------------------------------------------------------------------------
// Pending session runs — in-memory registry keyed by sessionKey.
//
// Lifecycle:
//   registerPendingBeapRun(sk, model) — BEAP_INBOX_PRESENT_GRID /
//     PRESENT_ORCHESTRATOR_DISPLAY_GRID(source=beap-inbox) BEFORE grid tab opens.
//
//   registerPendingModeSessionRun(sk, { modeRuntime, … }) — mode-action first open.
//
//   triggerPendingSessionRun(sk) — BEAP_GRID_SURFACE_READY once grid is painted.
//
//   Mode-action refresh-if-active: executeModeSessionRunDirect (no present/pending) when
//   findOpenSessionSurface reports an open grid tab — bypasses BEAP no-op guards.
//
//
//   Safety timeout: 30 s after registration without a ready signal → entry removed.
// ---------------------------------------------------------------------------

type PendingSessionRunSource = 'beap-inbox' | 'mode-action'

type PendingSessionRun = {
  source: PendingSessionRunSource
  fallbackModel: string
  registeredAt: number
  triggered: boolean
  timeoutId: ReturnType<typeof setTimeout>
  modeRuntime?: CustomModeRuntimeConfig | null
  modeId?: string
}

const pendingSessionRuns = new Map<string, PendingSessionRun>()

/** Prevents overlapping executeModeRunAgents for the same session key (interval + manual). */
const modeSessionExecuteInFlight = new Set<string>()

function isSessionRunInFlight(sessionKey: string): boolean {
  return modeSessionExecuteInFlight.has(sessionKey.trim())
}

const SESSION_RUN_READY_TIMEOUT_MS = 30_000

/** Emitted by grid-display.js after createSlots() paints all agent-box slots. */
const BEAP_GRID_SURFACE_READY = 'BEAP_GRID_SURFACE_READY' as const

function registerPendingSessionRun(
  sessionKey: string,
  opts: {
    fallbackModel: string
    source: PendingSessionRunSource
    modeRuntime?: CustomModeRuntimeConfig | null
    modeId?: string
    /** Replace an existing registration (mode-action refresh race). */
    replace?: boolean
  },
): void {
  if (pendingSessionRuns.has(sessionKey) && !opts.replace) return
  const existing = pendingSessionRuns.get(sessionKey)
  if (existing) clearTimeout(existing.timeoutId)

  const timeoutId = setTimeout(() => {
    pendingSessionRuns.delete(sessionKey)
    console.log('[BG] Pending session run expired (no ready signal in 30 s):', sessionKey)
  }, SESSION_RUN_READY_TIMEOUT_MS)

  pendingSessionRuns.set(sessionKey, {
    source: opts.source,
    fallbackModel: opts.fallbackModel || 'tinyllama',
    registeredAt: Date.now(),
    triggered: false,
    timeoutId,
    modeRuntime: opts.modeRuntime ?? null,
    modeId: opts.modeId,
  })
  console.log('[BG] Pending session run registered:', sessionKey, 'source=', opts.source)
}

function registerPendingBeapRun(sessionKey: string, fallbackModel: string): void {
  registerPendingSessionRun(sessionKey, { fallbackModel, source: 'beap-inbox' })
}

function registerPendingModeSessionRun(
  sessionKey: string,
  payload: { fallbackModel: string; modeRuntime: CustomModeRuntimeConfig; modeId: string },
): void {
  registerPendingSessionRun(sessionKey, {
    fallbackModel: payload.fallbackModel,
    source: 'mode-action',
    modeRuntime: payload.modeRuntime,
    modeId: payload.modeId,
    replace: true,
  })
}

async function executeModeSessionRunCore(args: {
  sessionKey: string
  fallbackModel: string
  modeRuntime?: CustomModeRuntimeConfig | null
  runMode?: boolean
}): Promise<{
  ok: boolean
  matchCount?: number
  executed?: string[]
  error?: string
  busy?: boolean
  timedOut?: boolean
  interpreted?: import('./services/beapRunAutomationResult').BeapAutomationModeRunOk | import('./services/beapRunAutomationResult').BeapAutomationModeRunErr
}> {
  const { executeModeSessionRunWithInFlightGuard } = await import(
    './services/modeSessionRunInFlightExecute'
  )
  return executeModeSessionRunWithInFlightGuard({
    inFlight: modeSessionExecuteInFlight,
    sessionKey: args.sessionKey,
    fallbackModel: args.fallbackModel,
    modeRuntime: args.modeRuntime ?? null,
    runMode: args.runMode ?? !!args.modeRuntime,
    logPrefix: 'BG',
  })
}

async function executeModeSessionRunDirectForOrchestrator(args: {
  sessionKey: string
  fallbackModel: string
  modeRuntime: CustomModeRuntimeConfig
}): Promise<{
  ok: boolean
  matchCount?: number
  executed?: string[]
  error?: string
  busy?: boolean
}> {
  const run = await executeModeSessionRunCore({
    sessionKey: args.sessionKey,
    fallbackModel: args.fallbackModel,
    modeRuntime: args.modeRuntime,
    runMode: true,
  })
  return {
    ok: run.ok,
    matchCount: run.matchCount,
    executed: run.executed,
    error: run.error,
    busy: run.busy,
    timedOut: run.timedOut,
  }
}

async function handleModeIntervalAlarmTick(modeId: string): Promise<void> {
  try {
    const { requestModeModelWarmOnTrigger } = await import('./services/modeModelWarmOnTrigger')
    requestModeModelWarmOnTrigger(modeId, 'interval')

    const { runModeAllocatedSessionAutomation } = await import(
      './services/runModeAllocatedSessionAutomation'
    )
    const result = await runModeAllocatedSessionAutomation(
      { modeId, trigger: 'interval' },
      {
        registerPendingModeSessionRun,
        executeModeSessionRunDirect: executeModeSessionRunDirectForOrchestrator,
        isSessionRunInFlight,
      },
    )
    if (result.busy) {
      console.log('[ModeInterval] skipped — run in flight:', modeId)
    } else if (!result.ok && !result.skipped) {
      const { reportModeSessionRunResult } = await import('./services/modeSessionRunResultReporting')
      reportModeSessionRunResult('ModeInterval', modeId, 'interval', result)
    }
  } catch (e) {
    console.warn('[ModeInterval] tick error:', modeId, e)
  } finally {
    rescheduleModeIntervalAlarm(modeId)
  }
}

/**
 * Called when the grid tab reports its surface is ready.
 */
async function triggerPendingSessionRun(sessionKey: string, opts?: { force?: boolean }): Promise<void> {
  const pending = pendingSessionRuns.get(sessionKey)
  if (!pending) {
    console.log('[BG] BEAP_GRID_SURFACE_READY: no pending run for', sessionKey, '— ignoring')
    return
  }
  if (pending.triggered && !opts?.force) {
    console.log('[BG] BEAP_GRID_SURFACE_READY: run already triggered for', sessionKey, '— no-op (idempotent)')
    return
  }
  pending.triggered = true
  clearTimeout(pending.timeoutId)
  pendingSessionRuns.delete(sessionKey)
  console.log('[BG] Session run triggered for', sessionKey, 'source=', pending.source)

  const run = await executeModeSessionRunCore({
    sessionKey,
    fallbackModel: pending.fallbackModel,
    modeRuntime: pending.modeRuntime,
    runMode: pending.source === 'mode-action' || !!pending.modeRuntime,
  })

  const storageKey =
    pending.source === 'mode-action' ? `mode_run_result_${sessionKey}` : `beap_run_result_${sessionKey}`

  if (!run.ok) {
    console.warn('[BG] Session run failed:', sessionKey, run.error)
    try {
      await chrome.storage.local.set({
        [storageKey]: {
          ok: false,
          sessionKey,
          phase: 'mode_run',
          error: run.error,
          completedAt: Date.now(),
        },
      })
    } catch {
      /* non-fatal */
    }
    return
  }

  console.log('[BG] Session run result:', sessionKey, 'ok', run.executed?.length ?? 0, 'agents')

  try {
    await chrome.storage.local.set({
      [storageKey]: {
        ...(run.interpreted ?? { ok: true, sessionKey, matchCount: run.matchCount, executed: run.executed }),
        completedAt: Date.now(),
      },
    })
  } catch (e) {
    console.warn('[BG] Failed to persist session run result:', e)
  }

  try {
    chrome.runtime.sendMessage({
      type: pending.source === 'mode-action' ? 'MODE_SESSION_RUN_COMPLETE' : 'BEAP_RUN_AUTOMATION_COMPLETE',
      sessionKey,
      result: run.interpreted ?? { ok: true, sessionKey, matchCount: run.matchCount, executed: run.executed },
    })
  } catch {
    /* sidepanel/popup may not be open */
  }
}

/** @deprecated alias */
async function triggerPendingBeapRun(sessionKey: string): Promise<void> {
  return triggerPendingSessionRun(sessionKey)
}

try {
  const m = chrome.runtime.getManifest()
  console.info('[Optirando] Service worker started', {
    manifestVersion: m.version,
    buildStamp: import.meta.env.VITE_EXT_BUILD_STAMP ?? 'dev',
  })
} catch {
  /* ignore */
}

void syncModeIntervalSchedulersFromStore()

try {
  chrome.alarms.onAlarm.addListener((alarm) => {
    const modeId = parseModeIdFromIntervalAlarm(alarm.name)
    if (!modeId) return
    void handleModeIntervalAlarmTick(modeId)
  })
} catch {
  /* alarms unavailable */
}

declare global {
  var vaultRpcCallbacks: Map<string, (data: any) => void> | undefined
  var emailCallbacks: Map<string, (data: any) => void> | undefined
}

let ws: WebSocket | null = null;
let isConnecting = false;
let autoConnectInterval: ReturnType<typeof setInterval> | null = null;
let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
let connectionAttempts = 0;
let lastConnectionTime = 0;
// Feature flag to completely disable WebSocket auto-connection
const WS_ENABLED = true;
// Track sidebar visibility per tab
const tabSidebarStatus = new Map<number, boolean>();
// Track if we've already tried to launch Electron this session
let electronLaunchAttempted = false;
let electronLaunchInProgress = false;
// Track the dashboard-launched popup window id so we can restore focus when it closes
let dashboardPopupWindowId: number | null = null;
// Guard against duplicate OPEN_COMMAND_CENTER_POPUP (e.g. double-click) creating multiple popups
let creatingDashboardPopup = false;

/** True if the tab should navigate so `launchMode` / theme query apply (popup-chat reads params on load). */
function commandCenterPopupUrlsDiffer(tabUrl: string | undefined, targetUrl: string): boolean {
  if (!tabUrl) return true
  try {
    const a = new URL(tabUrl)
    const b = new URL(targetUrl)
    if (a.pathname !== b.pathname) return true
    return a.search !== b.search
  } catch {
    return tabUrl !== targetUrl
  }
}
// Track if MailGuard should be active (persists across reconnections)
let mailGuardShouldBeActive = false;
let lastMailGuardWindowInfo: any = null;
let lastMailGuardTheme: string = 'default';
// Track which tab has MailGuard activated (for hide/show on tab switch)
let mailGuardActiveTabId: number | null = null;

// ---------------------------------------------------------------------------
// VSBT (Vault Session Binding Token) cache
// Stored in background memory so it survives content-script reloads (popup
// close/reopen, page navigation) without requiring the user to re-unlock.
// Also persisted to chrome.storage.session (in-memory only, MV3) so it
// survives service-worker suspension without ever touching disk.
// ---------------------------------------------------------------------------
let _cachedVsbt: string | null = null;

// ---------------------------------------------------------------------------
// VSBT TTL â€” the cached token expires after VSBT_MAX_AGE_MS.
// If the Electron app is unreachable (crash, WS disconnect) the TTL ensures
// the extension cannot keep using a stale session indefinitely.
// The timestamp is set whenever _cacheVsbt(token) stores a non-null token.
// ---------------------------------------------------------------------------
/** Maximum age of a cached VSBT before it is considered expired (15 minutes). */
export const VSBT_MAX_AGE_MS = 15 * 60 * 1000
let _vsbtCachedAt = 0

// ---------------------------------------------------------------------------
// LAUNCH SECRET â€” per-launch HTTP authentication token.
// Received from the Electron main process via WebSocket handshake
// (ELECTRON_HANDSHAKE message).  Attached as X-Launch-Secret header
// on every HTTP request to 127.0.0.1:51248.  Rotates on every
// Electron app restart.  Never persisted to disk.
// ---------------------------------------------------------------------------
let _launchSecret: string | null = null;

// ---------------------------------------------------------------------------
// DESKTOP APPROVAL STATE: whether the desktop app has approved this extension.
// While approval is pending, denied or expired, every call to the desktop app is
// answered at once with the typed state (desktopApproval/desktopApprovalState.ts)
// and every extension page shows it, instead of timeouts or misleading errors.
// ---------------------------------------------------------------------------
const desktopApproval = new DesktopApprovalTracker()
desktopApproval.onChange((snap) => {
  try {
    chrome.runtime.sendMessage({ type: DESKTOP_APPROVAL_MSG.STATE, ...snap }, () => void chrome.runtime.lastError)
  } catch {
    /* no extension page open */
  }
  try {
    if (snap.state === 'approval_pending') {
      chrome.action.setBadgeText({ text: '!' })
      chrome.action.setBadgeBackgroundColor({ color: '#F59E0B' })
    } else if (snap.state === 'approval_denied' || snap.state === 'approval_expired') {
      chrome.action.setBadgeText({ text: '!' })
      chrome.action.setBadgeBackgroundColor({ color: '#DC2626' })
    } else if (snap.state === 'connected') {
      chrome.action.setBadgeText({ text: 'ON' })
      chrome.action.setBadgeBackgroundColor({ color: '#00FF00' })
    }
  } catch {
    /* badge API unavailable */
  }
})

/** The typed answer to return instead of calling the desktop app, or null when calls may go ahead. */
function desktopApprovalBlock(): ReturnType<typeof approvalBlockedResponse> | null {
  const snap = desktopApproval.get()
  return isApprovalBlocking(snap.state) ? approvalBlockedResponse(snap) : null
}

/** Forward a vault status change to extension pages (runtime) and content scripts (tabs). */
function broadcastVaultStatusChanged(event: { reason?: unknown; vaultId?: unknown; isUnlocked?: unknown }): void {
  if (event.isUnlocked === false) _cacheVsbt(null)
  const msg = { type: 'VAULT_STATUS_CHANGED', event }
  try {
    chrome.runtime.sendMessage(msg, () => void chrome.runtime.lastError)
  } catch {
    /* no extension page open */
  }
  try {
    chrome.tabs.query({}, (tabs) => {
      for (const t of tabs) {
        if (t.id != null) chrome.tabs.sendMessage(t.id, msg, () => void chrome.runtime.lastError)
      }
    })
  } catch {
    /* tabs API unavailable */
  }
}

// Earlier builds wrote every vault response to chrome.storage.local (decrypted items, session
// tokens). Nothing reads those entries; remove them so no copy stays on disk.
try {
  chrome.storage.local.get(null, (all) => {
    const stale = Object.keys(all || {}).filter((k) => k.startsWith('vault_response_'))
    if (stale.length > 0) chrome.storage.local.remove(stale, () => void chrome.runtime.lastError)
  })
} catch {
  /* storage unavailable */
}

// ---------------------------------------------------------------------------
// WebMCP rate-limit tracking: maps tabId â†’ last invocation timestamp (ms).
// Enforces a minimum 2s gap between WEBMCP_FILL_PREVIEW calls per tab.
// ---------------------------------------------------------------------------
let _webMcpRateMap: Map<number, number> | null = null;

// ---------------------------------------------------------------------------
// WebMCP global rate limiter â€” sliding window (MAX_WEBMCP_PER_MIN in 60s)
// ---------------------------------------------------------------------------
/** Max WEBMCP_FILL_PREVIEW requests accepted globally in a 60-second window. */
export const MAX_WEBMCP_PER_MIN = 20
const WEBMCP_WINDOW_MS = 60_000
/** Ring buffer of accepted request timestamps for the sliding window. */
let _webMcpGlobalTimestamps: number[] = []

/** Debounce for post-handshake API key sync retries (WebSocket flapping). */
let lastApiKeySyncRetryAt = 0
const API_KEY_SYNC_COOLDOWN_MS = 5000

// ---------------------------------------------------------------------------
// WebMCP circuit breaker â€” trips after repeated rejection-class errors
// ---------------------------------------------------------------------------
/** Rejects in the observation window that trip the circuit. */
export const WEBMCP_CB_THRESHOLD = 10
/** Observation window for reject counting (ms). */
export const WEBMCP_CB_WINDOW_MS = 30_000
/** How long the circuit stays open once tripped (ms). */
export const WEBMCP_CB_COOLDOWN_MS = 10_000

/** Timestamps of rejection-class events (invalid params, restricted URL, forbidden). */
let _webMcpCbRejects: number[] = []
/** Epoch ms when circuit was opened; 0 = closed. */
let _webMcpCbOpenedAt = 0

/**
 * Fail-closed numeric sanitizer for rate-limit / circuit-breaker constants.
 *
 * Returns `fallback` if `value` is not a finite positive number.
 * Security degrades to STRICTER defaults â€” never looser.
 */
function _safePositiveInt(value: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

/** Sanitized accessor for MAX_WEBMCP_PER_MIN (fallback: 10 â€” stricter). */
function _effectiveMaxPerMin(): number { return _safePositiveInt(MAX_WEBMCP_PER_MIN, 10) }
/** Sanitized accessor for WEBMCP_WINDOW_MS (fallback: 60 000). */
function _effectiveWindowMs(): number { return _safePositiveInt(WEBMCP_WINDOW_MS, 60_000) }
/** Sanitized accessor for WEBMCP_CB_THRESHOLD (fallback: 5 â€” stricter). */
function _effectiveCbThreshold(): number { return _safePositiveInt(WEBMCP_CB_THRESHOLD, 5) }
/** Sanitized accessor for WEBMCP_CB_WINDOW_MS (fallback: 30 000). */
function _effectiveCbWindowMs(): number { return _safePositiveInt(WEBMCP_CB_WINDOW_MS, 30_000) }
/** Sanitized accessor for WEBMCP_CB_COOLDOWN_MS (fallback: 10 000). */
function _effectiveCbCooldownMs(): number { return _safePositiveInt(WEBMCP_CB_COOLDOWN_MS, 10_000) }

/**
 * Record a WebMCP rejection-class event and trip the circuit breaker
 * if the threshold is met within the observation window.
 *
 * Rejection-class events: invalid params, invalid tabId, restricted URL.
 * Per-tab rate limiting is NOT counted (it's a normal flow-control response).
 */
function _recordWebMcpReject(now: number): void {
  const cbWindowMs = _effectiveCbWindowMs()
  const cbThreshold = _effectiveCbThreshold()
  const cbCooldownMs = _effectiveCbCooldownMs()

  // Prune entries outside the observation window
  const windowStart = now - cbWindowMs
  _webMcpCbRejects = _webMcpCbRejects.filter(t => t > windowStart)
  _webMcpCbRejects.push(now)

  if (_webMcpCbRejects.length >= cbThreshold) {
    _webMcpCbOpenedAt = now
    console.warn('[BG] WEBMCP_CIRCUIT_OPEN: too many rejected requests â€” blocking for', cbCooldownMs, 'ms')
  }
}

// ---------------------------------------------------------------------------
// Audit Export â€” UI context allowlist
//
// EXPORT_AUDIT_LOG is privileged: only popup-chat.html and sidepanel.html may call
// it, and only when the vault is unlocked (VSBT present).
// ---------------------------------------------------------------------------

/** Allowed UI page filenames for EXPORT_AUDIT_LOG. */
const AUDIT_EXPORT_ALLOWED_PAGES = ['/src/popup-chat.html', '/sidepanel.html']

/** Stable result version for EXPORT_AUDIT_LOG responses. */
export const AUDIT_EXPORT_RESULT_VERSION = 'audit-export-v1'

/** Stable error codes for EXPORT_AUDIT_LOG rejection responses. */
export type AuditExportErrorCode = 'FORBIDDEN' | 'LOCKED' | 'HA_BLOCKED' | 'INTERNAL_ERROR'

/**
 * Returns true if `sender` is from an allowed extension UI context
 * (popup or sidepanel), NOT from a content-script or external page.
 *
 * Fail-closed checks (all must pass):
 *   1. sender.tab must NOT be defined â€” content scripts always have a tab,
 *      whereas popup / sidepanel messages do not attach a tab object.
 *   2. sender.url must be a non-empty string starting with
 *      chrome-extension://<extensionId>/.
 *   3. The path component of sender.url must match an allowed page.
 *
 * Extension popup/sidepanel have sender.url like:
 *   chrome-extension://<id>/src/popup-chat.html
 *   chrome-extension://<id>/sidepanel.html
 */
function _isExtensionUiContext(
  sender: chrome.runtime.MessageSender | undefined,
  extensionId: string,
): boolean {
  if (!sender || !sender.url || typeof sender.url !== 'string') return false

  // â”€â”€ Fail-closed: content scripts always have sender.tab â”€â”€
  // Popup / sidepanel messages do NOT have sender.tab.
  if (sender.tab) return false

  const expectedPrefix = `chrome-extension://${extensionId}`
  if (!sender.url.startsWith(expectedPrefix)) return false

  // Check that the path portion matches an allowed page
  const pathStart = sender.url.indexOf('/', expectedPrefix.length)
  if (pathStart === -1) return false
  const path = sender.url.slice(pathStart).split('?')[0].split('#')[0]

  return AUDIT_EXPORT_ALLOWED_PAGES.some(allowed => path === allowed)
}

/**
 * Returns true if the vault is currently unlocked (VSBT is cached and not expired).
 *
 * The VSBT is set on successful vault login and cleared on logout/lock/WS-close.
 * Expires after VSBT_MAX_AGE_MS (fail-closed: stale token = locked).
 * This is a synchronous, zero-overhead check â€” no Electron RPC needed.
 */
function _isVaultUnlocked(): boolean {
  if (typeof _cachedVsbt !== 'string' || _cachedVsbt.length === 0) return false
  // TTL check â€” if the token is older than VSBT_MAX_AGE_MS, treat as expired
  if (_vsbtCachedAt > 0 && (Date.now() - _vsbtCachedAt) >= VSBT_MAX_AGE_MS) {
    _cacheVsbt(null) // proactively clear expired token
    return false
  }
  return true
}

/**
 * Log an EXPORT_AUDIT_LOG access decision (allowed or blocked).
 *
 * Uses dynamic import of hardening to avoid top-level dependency.
 * Message is generic â€” no tabId, URL, sender.url, vault state, or secrets.
 *
 * Codes:
 *   EXPORT_AUDIT_ALLOWED          â€” successful export (info / security under HA)
 *   EXPORT_AUDIT_BLOCKED_CONTEXT  â€” sender is not an allowed UI context
 *   EXPORT_AUDIT_BLOCKED_LOCKED   â€” vault is locked / VSBT absent
 *   EXPORT_AUDIT_BLOCKED_HA       â€” blocked because HA mode is active (always security)
 *
 * @param code  Audit event code
 * @param msg   Short, safe message (no PII/secrets/URLs)
 * @param ha    Whether HA mode is currently active
 */
function _auditExportLog(
  code: 'EXPORT_AUDIT_ALLOWED' | 'EXPORT_AUDIT_BLOCKED_CONTEXT' | 'EXPORT_AUDIT_BLOCKED_LOCKED' | 'EXPORT_AUDIT_BLOCKED_HA',
  msg: string,
  ha: boolean,
): void {
  import('./vault/autofill/hardening').then(({ auditLog }) => {
    // HA-blocked is always 'security'; allowed is info/security; other blocks are warn/security
    let level: 'info' | 'warn' | 'security'
    if (code === 'EXPORT_AUDIT_BLOCKED_HA') {
      level = 'security'
    } else if (code === 'EXPORT_AUDIT_ALLOWED') {
      level = ha ? 'security' : 'info'
    } else {
      level = ha ? 'security' : 'warn'
    }
    auditLog(level, code, msg)
  }).catch(() => {
    console.warn(`[BG] ${code}`)
  })
}

/**
 * Ensure the per-launch secret is available before making HTTP requests.
 * If the secret is missing (e.g. after service worker restart), attempts to
 * (re)connect the WebSocket and waits for the ELECTRON_HANDSHAKE message.
 *
 * @param maxWaitMs  Maximum time to wait for the handshake (default 5 s)
 * @returns true if the secret is now available, false otherwise
 */
async function ensureLaunchSecret(maxWaitMs = 10000): Promise<boolean> {
  if (_launchSecret) return true;

  // Trigger WebSocket (re)connection â€” this is a no-op if already connected
  try { await connectToWebSocketServer(); } catch { /* ignore */ }

  // Poll until the handshake delivers the secret or we time out. Stop at once when the app
  // reports that approval is pending, denied or expired: the caller answers with that state.
  const start = Date.now();
  while (!_launchSecret && Date.now() - start < maxWaitMs) {
    if (isApprovalBlocking(desktopApproval.get().state)) return false;
    await new Promise(r => setTimeout(r, 250));
  }

  return !!_launchSecret;
}

/**
 * Wait until the WebSocket handshake replaces a secret the app rejected (it makes a new
 * one on every start). Keeps the old value if no handshake arrives in time.
 */
async function awaitFreshLaunchSecret(stale: string | null, maxWaitMs = 6000): Promise<boolean> {
  // Connects now if the socket is down, instead of waiting for the backoff timer.
  try { await connectToWebSocketServer(); } catch { /* ignore */ }
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    if (_launchSecret && _launchSecret !== stale) return true;
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

/** fetch() to the desktop app with X-Launch-Secret; one retry after an app restart. */
const electronFetch = createLaunchSecretFetch({
  getSecret: () => _launchSecret,
  awaitFreshSecret: (stale) => awaitFreshLaunchSecret(stale),
  blocked: () => {
    const snap = desktopApproval.get()
    return isApprovalBlocking(snap.state) ? approvalBlockedHttpResponse(snap) : null
  },
})

function _cacheVsbt(token: string | null) {
  _cachedVsbt = token
  _vsbtCachedAt = token ? Date.now() : 0
  // chrome.storage.session is in-memory only (never persisted to disk)
  if (typeof chrome !== 'undefined' && chrome.storage?.session) {
    if (token) {
      chrome.storage.session.set({ _vsbt: token, _vsbtAt: _vsbtCachedAt }).catch(() => {})
    } else {
      chrome.storage.session.remove(['_vsbt', '_vsbtAt']).catch(() => {})
    }
  }
}

// Restore VSBT from session storage on service-worker startup
if (typeof chrome !== 'undefined' && chrome.storage?.session) {
  chrome.storage.session.get(['_vsbt', '_vsbtAt']).then((result: any) => {
    if (result?._vsbt) {
      const age = typeof result._vsbtAt === 'number' ? Date.now() - result._vsbtAt : Infinity
      if (age < VSBT_MAX_AGE_MS) {
        _cachedVsbt = result._vsbt
        _vsbtCachedAt = result._vsbtAt
      } else {
        // Expired â€” clear stale session storage
        chrome.storage.session.remove(['_vsbt', '_vsbtAt']).catch(() => {})
      }
    }
  }).catch(() => {})
}

// =================================================================
// Production-Grade Connection Health Monitor
// =================================================================

let healthMonitorInterval: ReturnType<typeof setInterval> | null = null;
let lastHealthCheck = 0;
let consecutiveFailures = 0;
let isElectronHealthy = false;

const HEALTH_CHECK_INTERVAL = 30000;  // Check every 30 seconds
const MAX_CONSECUTIVE_FAILURES = 3;   // After 3 failures, try to restart
const HEALTH_CHECK_TIMEOUT = 5000;    // 5 second timeout for health checks

/**
 * Start the background health monitor
 * This ensures Electron stays running and auto-restarts if needed
 */
function startHealthMonitor(): void {
  if (healthMonitorInterval) {
    return;
  }
  
  
  // Initial health check after 5 seconds
  setTimeout(() => performHealthCheck(), 5000);
  
  // Regular health checks
  healthMonitorInterval = setInterval(() => {
    performHealthCheck();
  }, HEALTH_CHECK_INTERVAL);
}

/**
 * Perform a health check and handle failures
 */
async function performHealthCheck(): Promise<void> {
  lastHealthCheck = Date.now();
  
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT);
    
    // Use /api/health instead of /api/orchestrator/status â€” the health endpoint
    // is always available and doesn't depend on optional services like the DB.
    // /api/orchestrator/status can return 500 if the SQLite service fails to init,
    // causing the extension to incorrectly report "Desktop app not running."
    let healthy = false;
    
    try {
      const response = await fetch(`${ELECTRON_BASE_URL}/api/health`, {
        method: 'GET',
        headers: _electronHeaders(),
        signal: controller.signal
      });
      healthy = response.ok;
    } catch {
      healthy = false;
    }
    
    clearTimeout(timeoutId);
    
    if (healthy) {
      if (!isElectronHealthy || consecutiveFailures > 0) {
      }
      isElectronHealthy = true;
      consecutiveFailures = 0;
    } else {
      throw new Error('Health check failed');
    }
  } catch {
    consecutiveFailures++;
    isElectronHealthy = false;
    
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      consecutiveFailures = 0;  // Reset to prevent spam
      
      // Try to restart Electron
      electronLaunchAttempted = false;  // Allow new launch attempt
      const launched = await ensureElectronRunning();
      if (launched) {
        isElectronHealthy = true;
      } else {
      }
    }
  }
}

/**
 * Get current connection status
 */
function getConnectionStatus(): { healthy: boolean; lastCheck: number; failures: number } {
  return {
    healthy: isElectronHealthy,
    lastCheck: lastHealthCheck,
    failures: consecutiveFailures
  };
}

// Start health monitor when extension loads
startHealthMonitor();

// =================================================================
// Production-Grade HTTP Client for Electron Communication
// =================================================================

const ELECTRON_BASE_URL = 'http://127.0.0.1:51248';

/** Debounced mirror of `optimando-tagged-triggers` to Electron host file (dashboard / multi-surface sync). */
let taggedTriggersPersistTimer: ReturnType<typeof setTimeout> | null = null
try {
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !changes['optimando-tagged-triggers']) return
    const next = changes['optimando-tagged-triggers'].newValue
    if (!Array.isArray(next)) return
    if (taggedTriggersPersistTimer) clearTimeout(taggedTriggersPersistTimer)
    taggedTriggersPersistTimer = setTimeout(() => {
      taggedTriggersPersistTimer = null
      void (async () => {
        try {
          await ensureLaunchSecret(8000)
          await fetch(`${ELECTRON_BASE_URL}/api/wrchat/tagged-triggers`, {
            method: 'POST',
            headers: _electronHeaders(),
            body: JSON.stringify({ triggers: next }),
          })
        } catch {
          /* non-fatal */
        }
      })()
    }, 400)
  })
} catch {
  /* noop */
}

/** Verbose AUTH_STATUS / HTTP auth logging (default off). */
const DEBUG_AUTH_STATUS_LOG = false

/**
 * Coalesce duplicate `AUTH_STATUS` IPC from sidepanel + BackendSwitcherInline + popup polling
 * into at most one `GET /api/auth/status` per window. `forceRefresh` (after login, tab focus) bypasses.
 */
const AUTH_STATUS_CACHE_OK_MS = 45_000
const AUTH_STATUS_CACHE_ERR_MS = 10_000

type AuthStatusResponsePayload = {
  loggedIn: boolean
  tier: string | null
  displayName: string | null
  email: string | null
  initials: string | null
  picture: string | null
}

let authStatusHttpCache: { at: number; ok: boolean; payload: AuthStatusResponsePayload } | null = null

/**
 * Stable agent-box identity for merge/dedupe. Does NOT treat AB{box}{agent} `identifier`
 * as primary â€” that string changes when the user changes AI agent assignment on the grid.
 * Grid: same display port is always `gridSessionId` + `gridLayout` + `slotId` (one key for legacy + new).
 * Sidebar: stable `id` (custom uuid). Legacy: `identifier` only.
 */
function stableAgentBoxKey(box: any): string | null {
  if (!box || typeof box !== 'object') return null
  const sid = box.gridSessionId
  const lay = box.gridLayout
  const slot = box.slotId
  if (sid != null && lay != null && slot != null && String(slot) !== '') {
    return `slot:${String(sid)}:${String(lay)}:${String(slot)}`
  }
  const lid = box.locationId
  if (lid != null && String(lid).trim()) return `loc:${String(lid)}`
  const bid = box.id
  if (bid != null && String(bid).trim()) return `id:${String(bid)}`
  const idf = box.identifier
  if (idf != null && String(idf).trim()) return `idf:${String(idf)}`
  return null
}

function findAgentBoxIndexByStableKey(agentBoxes: any[], incoming: any): number {
  const inKey = stableAgentBoxKey(incoming)
  if (inKey) {
    const idx = agentBoxes.findIndex((b: any) => stableAgentBoxKey(b) === inKey)
    if (idx !== -1) return idx
  }
  if (incoming.identifier) {
    return agentBoxes.findIndex((b: any) => b.identifier === incoming.identifier)
  }
  return -1
}

/** Collapse duplicate rows that share the same stable key (legacy identifier drift). */
function dedupeAgentBoxesByStableKey(agentBoxes: any[]): any[] {
  const groups = new Map<string, any[]>()
  agentBoxes.forEach((box, i) => {
    let k = stableAgentBoxKey(box)
    if (!k && box.identifier) k = `idf:${String(box.identifier)}`
    if (!k) k = `orphan:${i}`
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k)!.push(box)
  })
  const out: any[] = []
  for (const [, boxes] of groups) {
    if (boxes.length === 1) {
      out.push(boxes[0])
      continue
    }
    const best = boxes.reduce((a, b) => {
      const ta = new Date(a.timestamp || 0).getTime()
      const tb = new Date(b.timestamp || 0).getTime()
      if (tb !== ta) return tb > ta ? b : a
      return Object.keys(b).length >= Object.keys(a).length ? b : a
    })
    out.push(best)
  }
  return out
}

/**
 * Build headers for a direct fetch() call to the Electron HTTP API.
 * Automatically injects the per-launch auth secret (X-Launch-Secret).
 * Use this for all scattered fetch() calls that bypass electronRequest().
 */
function _electronHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (_launchSecret) {
    headers['X-Launch-Secret'] = _launchSecret
  }
  if (extra) Object.assign(headers, extra)
  return headers
}

/**
 * Compress a PNG/JPEG data URL to fit within chrome.storage quota.
 * Resizes to maxWidth (default 1280 px) if the image is wider, then re-encodes
 * as JPEG at 0.82 quality. Uses OffscreenCanvas which is available in MV3
 * service workers (Chrome 94+). Returns null if compression is not possible.
 */
async function compressDataUrlForStorage(dataUrl: string, maxWidth = 1280): Promise<string | null> {
  try {
    if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return null
    const res = await fetch(dataUrl)
    const blob = await res.blob()
    const bmp = await createImageBitmap(blob)
    const srcW = bmp.width
    const srcH = bmp.height
    const scale = srcW > maxWidth ? maxWidth / srcW : 1
    const dstW = Math.max(1, Math.round(srcW * scale))
    const dstH = Math.max(1, Math.round(srcH * scale))
    const canvas = new OffscreenCanvas(dstW, dstH)
    const ctx = canvas.getContext('2d')
    if (!ctx) { bmp.close(); return null }
    ctx.drawImage(bmp, 0, 0, dstW, dstH)
    bmp.close()
    const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 })
    return new Promise((resolve) => {
      const reader = new FileReader()
      reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null)
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(outBlob)
    })
  } catch {
    return null
  }
}

// Retry configuration
const DEFAULT_RETRY_CONFIG = {
  maxRetries: 3,
  baseDelayMs: 500,
  maxDelayMs: 4000,
  timeoutMs: 30000
};

// =================================================================
// Build Integrity Check â€” defense-in-depth kill-switch trigger
// =================================================================
//
// On extension startup, queries the Electron app's /api/integrity
// endpoint.  If the build is NOT verified, automatically enables
// the writes kill-switch to prevent any DOM writes from autofill.
//
// This is a best-effort check: if the Electron app is not running
// or the endpoint is unreachable, writes remain enabled (fail-open
// for availability â€” the kill-switch can still be set manually).
//

async function checkElectronIntegrity(): Promise<void> {
  try {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 5000)

    const response = await fetch(`${ELECTRON_BASE_URL}/api/integrity`, {
      method: 'GET',
      headers: _electronHeaders(),
      signal: controller.signal,
    })
    clearTimeout(timeoutId)

    if (!response.ok) {
      console.warn('[BG-INTEGRITY] Integrity endpoint returned:', response.status)
      return
    }

    const status = await response.json()

    if (status && status.verified === false) {
      console.warn('[BG-INTEGRITY] âš  BUILD NOT VERIFIED â€” enabling writes kill-switch')
      console.warn('[BG-INTEGRITY] Reason:', status.summary)

      // Enable the writes kill-switch via chrome.storage.local
      // This is the same key the writesKillSwitch module reads.
      try {
        await chrome.storage.local.set({ wrvault_writes_disabled: true })
        console.warn('[BG-INTEGRITY] Writes kill-switch ENABLED due to failed integrity check')
      } catch (storageErr) {
        console.error('[BG-INTEGRITY] Failed to set kill-switch:', storageErr)
      }
    } else if (status && status.verified === true) {
    }
  } catch {
    // Electron not running or endpoint unreachable â€” fail open for availability
    // The kill-switch can still be manually enabled if needed.
  }
}

// OAuth-specific configuration (longer timeouts for user interaction)
const OAUTH_RETRY_CONFIG = {
  maxRetries: 1,  // Don't retry OAuth flows
  baseDelayMs: 0,
  maxDelayMs: 0,
  timeoutMs: 6 * 60 * 1000  // 6 minutes for OAuth
};

/**
 * Check if Electron HTTP API is available
 * Uses health endpoint first, falls back to orchestrator status for compatibility
 */
async function isElectronRunning(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2000);
    
    // Try health endpoint first (new)
    try {
      const response = await fetch(`${ELECTRON_BASE_URL}/api/health`, {
        method: 'GET',
        headers: _electronHeaders(),
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      if (response.ok) {
        const data = await response.json();
        return data.ok === true;
      }
    } catch {
      // Health endpoint might not exist yet, try fallback
    }
    
    // Fallback to orchestrator status (old endpoint)
    const controller2 = new AbortController();
    const timeoutId2 = setTimeout(() => controller2.abort(), 2000);
    const response = await fetch(`${ELECTRON_BASE_URL}/api/orchestrator/status`, {
      method: 'GET',
      headers: _electronHeaders(),
      signal: controller2.signal
    });
    clearTimeout(timeoutId2);
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Check if Electron is ready for operations (not in the middle of OAuth flow)
 */
async function isElectronReady(): Promise<{ running: boolean; ready: boolean; oauthInProgress: boolean }> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2000);
    
    // Try health endpoint first
    try {
      const response = await fetch(`${ELECTRON_BASE_URL}/api/health`, {
        method: 'GET',
        headers: _electronHeaders(),
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      if (response.ok) {
        const data = await response.json();
        return {
          running: true,
          ready: data.ready === true,
          oauthInProgress: data.services?.oauth?.flowInProgress === true
        };
      }
    } catch {
      // Health endpoint might not exist yet
    }
    
    // Fallback: if orchestrator status responds, assume ready (old behavior)
    const controller2 = new AbortController();
    const timeoutId2 = setTimeout(() => controller2.abort(), 2000);
    const response = await fetch(`${ELECTRON_BASE_URL}/api/orchestrator/status`, {
      method: 'GET',
      headers: _electronHeaders(),
      signal: controller2.signal
    });
    clearTimeout(timeoutId2);
    if (response.ok) {
      return { running: true, ready: true, oauthInProgress: false };
    }
    return { running: false, ready: false, oauthInProgress: false };
  } catch {
    return { running: false, ready: false, oauthInProgress: false };
  }
}

/**
 * Check if Electron app is running and return status
 * 
 * NOTE: This function NO LONGER attempts to launch via custom protocol (wrcode://, opengiraffe://).
 * The custom protocol launch was removed because it caused Windows "Open Electron?" prompts
 * and errors when the protocol handler was not correctly registered.
 * 
 * Instead, users must manually start the desktop app from Start Menu or desktop shortcut.
 */
async function ensureElectronRunning(): Promise<boolean> {
  // Check if already running
  if (await isElectronRunning()) {
    return true;
  }
  
  // Check if app becomes available (in case user is starting it now)
  return launchElectronAppDirect();
}

/**
 * Calculate exponential backoff delay
 */
function calculateBackoff(attempt: number, baseDelay: number, maxDelay: number): number {
  const delay = Math.min(baseDelay * Math.pow(2, attempt), maxDelay);
  // Add jitter (Â±25%)
  const jitter = delay * 0.25 * (Math.random() * 2 - 1);
  return Math.floor(delay + jitter);
}

/**
 * Production-grade HTTP request to Electron with retry logic
 * 
 * Features:
 * - Exponential backoff with jitter
 * - Configurable retries and timeouts
 * - Auto-launch Electron if not running
 * - Health check before long operations
 * - Clear error messages for users
 */
async function electronRequest(
  endpoint: string,
  options: RequestInit = {},
  config: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    timeoutMs?: number;
    checkHealthFirst?: boolean;
  } = {}
): Promise<{
  ok: boolean
  data?: any
  error?: string
  errorCode?: string
  debug?: any
  needsReconnect?: boolean
  persistence?: unknown
}> {
  const {
    maxRetries = DEFAULT_RETRY_CONFIG.maxRetries,
    baseDelayMs = DEFAULT_RETRY_CONFIG.baseDelayMs,
    maxDelayMs = DEFAULT_RETRY_CONFIG.maxDelayMs,
    timeoutMs = DEFAULT_RETRY_CONFIG.timeoutMs,
    checkHealthFirst = false
  } = config;

  const url = `${ELECTRON_BASE_URL}${endpoint}`;
  let lastError: string = 'Unknown error';
  let lastErrorCode: string = 'UNKNOWN';

  // Ensure Electron is running
  const electronRunning = await ensureElectronRunning();
  if (!electronRunning) {
    return { 
      ok: false, 
      error: 'Optirando™ desktop app is not running. Please start it manually or check if it is installed.',
      errorCode: 'ELECTRON_NOT_RUNNING'
    };
  }

  // Check health before long operations (like OAuth)
  if (checkHealthFirst) {
    const health = await isElectronReady();
    if (health.oauthInProgress) {
      return {
        ok: false,
        error: 'Another authentication flow is in progress. Please complete or cancel it first.',
        errorCode: 'OAUTH_IN_PROGRESS'
      };
    }
  }

  // After an app restart the cached launch secret is stale until the handshake: retry once, outside the backoff budget.
  let launchSecretRefreshed = false;

  // Retry loop with exponential backoff
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      const delay = calculateBackoff(attempt - 1, baseDelayMs, maxDelayMs);
      await new Promise(r => setTimeout(r, delay));
      
      // Check if Electron is still running before retry
      if (!(await isElectronRunning())) {
        if (!(await ensureElectronRunning())) {
          return {
            ok: false,
            error: 'Optirando™ desktop app stopped unexpectedly. Please restart it.',
            errorCode: 'ELECTRON_STOPPED'
          };
        }
      }
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    try {
      // Inject per-launch auth secret into every request
      const mergedHeaders = new Headers((options as any)?.headers)
      const sentSecret = _launchSecret
      if (sentSecret) {
        mergedHeaders.set('X-Launch-Secret', sentSecret)
      }
      const response = await fetch(url, {
        ...options,
        headers: mergedHeaders,
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      if (!launchSecretRefreshed && (await isStaleLaunchSecretResponse(response))) {
        launchSecretRefreshed = true
        if (await awaitFreshLaunchSecret(sentSecret)) {
          attempt--
          continue
        }
      }

      const contentType = response.headers.get('content-type') || '';

      if (!response.ok) {
        const text = await response.text();
        console.error(`[BG] HTTP ${response.status}: bodyLength=`, text.length);
        let parsed: { error?: string; debug?: any } | null = null;
        try {
          parsed = JSON.parse(text) as { error?: string; debug?: any };
        } catch { /* not JSON */ }
        
        // Don't retry client errors (4xx)
        if (response.status >= 400 && response.status < 500) {
          const message =
            typeof parsed?.error === 'string' && parsed.error
              ? parsed.error
              : `Request failed: ${text.slice(0, 100)}`;
          return { 
            ok: false, 
            error: message,
            errorCode: `HTTP_${response.status}`,
            ...(parsed?.debug != null ? { debug: parsed.debug } : {}),
          };
        }
        
        lastError = `Server error (${response.status})`;
        lastErrorCode = `HTTP_${response.status}`;
        continue; // Retry on server errors (5xx)
      }

      if (!contentType.includes('application/json')) {
        const text = await response.text();
        console.error('[BG] Non-JSON response:', contentType, 'bodyLength=', text.length);
        lastError = 'Invalid response from server';
        lastErrorCode = 'INVALID_RESPONSE';
        continue;
      }

      const data = await response.json();
      /** Optirando APIs use `{ ok: boolean, data?, error? }` with HTTP 200 â€” honor body.ok for truthful success. */
      if (data && typeof data === 'object' && 'ok' in data && data.ok === false) {
        const body = data as {
          ok?: boolean
          error?: string
          data?: unknown
          debug?: unknown
          needsReconnect?: boolean
        }
        return {
          ok: false,
          error:
            typeof body.error === 'string' && body.error.trim()
              ? body.error
              : 'Request failed',
          ...(body.data !== undefined ? { data: body.data } : {}),
          ...(body.debug !== undefined ? { debug: body.debug } : {}),
          ...(body.needsReconnect === true ? { needsReconnect: true } : {}),
        }
      }
      if (data && typeof data === 'object' && 'ok' in data && data.ok === true && 'data' in data) {
        const body = data as { data: unknown; persistence?: unknown }
        return {
          ok: true,
          data: body.data,
          ...(body.persistence !== undefined ? { persistence: body.persistence } : {}),
        }
      }
      return { ok: true, data };

    } catch (err: any) {
      clearTimeout(timeoutId);
      console.error(`[BG] Request error (attempt ${attempt + 1}):`, err.name, err.message);

      if (err.name === 'AbortError') {
        lastError = `Request timed out after ${Math.round(timeoutMs / 1000)} seconds`;
        lastErrorCode = 'TIMEOUT';
        // Don't retry timeouts for OAuth flows
        if (timeoutMs >= OAUTH_RETRY_CONFIG.timeoutMs) {
          return { ok: false, error: lastError + '. The operation may still be in progress.', errorCode: lastErrorCode };
        }
        continue;
      }

      if (err.message?.includes('Failed to fetch') || err.message?.includes('NetworkError')) {
        lastError = 'Cannot connect to Optirando™ desktop app';
        lastErrorCode = 'NETWORK_ERROR';
        continue;
      }

      lastError = err.message || 'Request failed';
      lastErrorCode = 'REQUEST_ERROR';
    }
  }

  // All retries exhausted
  return { 
    ok: false, 
    error: `${lastError}. Please try again or restart Optirando™.`,
    errorCode: lastErrorCode
  };
}

/**
 * Convenience wrapper for OAuth operations with appropriate timeouts
 */
async function electronOAuthRequest(
  endpoint: string,
  options: RequestInit = {}
): Promise<{
  ok: boolean
  data?: any
  error?: string
  errorCode?: string
  debug?: any
  needsReconnect?: boolean
}> {
  return electronRequest(endpoint, options, {
    ...OAUTH_RETRY_CONFIG,
    checkHealthFirst: true
  });
}

/**
 * Legacy wrapper for backward compatibility
 * @deprecated Use electronRequest instead
 */
async function fetchWithElectronAutoStart(
  url: string, 
  options: RequestInit = {},
  timeoutMs: number = 30000
): Promise<{ ok: boolean; data?: any; error?: string }> {
  // Extract endpoint from URL
  const endpoint = url.replace(ELECTRON_BASE_URL, '');
  return electronRequest(endpoint, options, { timeoutMs });
}

async function setApiKeySyncPending(pending: boolean): Promise<void> {
  try {
    await chrome.storage.local.set({ apiKeySyncPending: pending })
  } catch {
    /* ignore */
  }
}

/**
 * Push extension-saved API keys to Electron ocrRouter + orchestrator (POST /api/ocr/config).
 * Pass `keys` from the save handler; omit or pass null to load the latest from
 * `chrome.storage.local` (`optimando-cloud-api-keys`) â€” used for post-handshake retries.
 */
async function syncApiKeysToElectron(keysArg?: Record<string, string> | null): Promise<{ ok: boolean; error?: string }> {
  let keys: Record<string, string> = {}
  if (keysArg && typeof keysArg === 'object') {
    keys = keysArg
  } else {
    try {
      const stored = await chrome.storage.local.get('optimando-cloud-api-keys')
      const raw = stored['optimando-cloud-api-keys'] as Record<string, string> | undefined
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        keys = { ...raw }
      }
    } catch {
      keys = {}
    }
  }

  const ready = await ensureLaunchSecret(8000)
  const approvalBlock = desktopApprovalBlock()
  if (approvalBlock) {
    // Retried automatically after approval (retrySyncIfPending on ELECTRON_HANDSHAKE).
    await setApiKeySyncPending(true)
    return approvalBlock
  }
  if (!ready) {
    console.warn('[BG] syncApiKeysToElectron: launch secret not ready â€” skipping')
    await setApiKeySyncPending(true)
    return { ok: false, error: 'Launch secret not ready â€” open Optirando desktop app' }
  }
  const apiKeys: Partial<Record<'OpenAI' | 'Claude' | 'Gemini' | 'Grok', string>> = {}
  for (const k of ['OpenAI', 'Claude', 'Gemini', 'Grok'] as const) {
    const v = keys[k]
    if (typeof v === 'string' && v.trim()) apiKeys[k] = v.trim()
  }
  // A stored key is not consent to cloud use (roadmap 0.15): the sync carries keys only.
  const body = {
    apiKeys,
    preference: 'local' as const,
    useCloudForImages: false,
    optimandoFlatKeys: keys,
  }
  const res = await electronRequest('/api/ocr/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    console.warn('[BG] syncApiKeysToElectron failed:', res.error)
    await setApiKeySyncPending(true)
    return { ok: false, error: res.error }
  }
  await setApiKeySyncPending(false)
  console.log('[BG] syncApiKeysToElectron: OK')
  return { ok: true }
}

/**
 * After WebSocket handshake delivers the launch secret, retry sync if a previous save failed.
 * Cooldown avoids spam when the socket flaps.
 */
async function retrySyncIfPending(): Promise<void> {
  const now = Date.now()
  if (now - lastApiKeySyncRetryAt < API_KEY_SYNC_COOLDOWN_MS) {
    console.log('[BG] Sync retry skipped â€” cooldown')
    return
  }
  lastApiKeySyncRetryAt = now
  try {
    const { apiKeySyncPending } = await chrome.storage.local.get('apiKeySyncPending')
    if (apiKeySyncPending) {
      console.log('[BG] Pending API key sync detected, retrying...')
      await syncApiKeysToElectron()
    }
  } catch (e) {
    console.error('[BG] Retry API key sync failed:', e)
  }
}

// Robust WebSocket connection with exponential backoff
function connectToWebSocketServer(forceReconnect = false): Promise<boolean> {
  return new Promise((resolve) => {
    if (!WS_ENABLED) {
      resolve(false);
      return;
    }
    
    // If already connected, resolve immediately
    if (ws && ws.readyState === WebSocket.OPEN) {
      resolve(true);
      return;
    }
    
    // If connecting, wait for result
    if (ws && ws.readyState === WebSocket.CONNECTING && !forceReconnect) {
      // Wait up to 3 seconds for connection
      const checkInterval = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          clearInterval(checkInterval);
          resolve(true);
        }
      }, 100);
      setTimeout(() => {
        clearInterval(checkInterval);
        resolve(ws?.readyState === WebSocket.OPEN);
      }, 3000);
      return;
    }
    
    if (isConnecting && !forceReconnect) {
      resolve(false);
      return;
    }

    // Force close existing connection if reconnecting
    if (forceReconnect && ws) {
      try { ws.close(); } catch {}
      ws = null;
    }

    isConnecting = true;
    connectionAttempts++;

    const wsUrl = 'ws://127.0.0.1:51247/';

    try {

      ws = new WebSocket(wsUrl);
      
      const connectionTimeout = setTimeout(() => {
        if (ws && ws.readyState === WebSocket.CONNECTING) {
          try { ws.close(); } catch {}
          ws = null;
          isConnecting = false;
          resolve(false);
        }
      }, 5000);

      ws.addEventListener('open', () => {
        clearTimeout(connectionTimeout);
        isConnecting = false;
        connectionAttempts = 0; // Reset on success
        lastConnectionTime = Date.now();

        // Send initial ping
        ws?.send(JSON.stringify({ type: 'ping', from: 'extension', timestamp: Date.now() }));

        // Start heartbeat (more frequent for stability)
        startHeartbeat();

        // Update badge (a pending / denied / expired approval keeps its "!" badge)
        if (!isApprovalBlocking(desktopApproval.get().state)) {
          chrome.action.setBadgeText({ text: 'ON' });
          chrome.action.setBadgeBackgroundColor({ color: '#00FF00' });
        }
        
        // Store connection state
        chrome.storage.local.set({ ws_connected: true, ws_last_connect: Date.now() });
        
        // Auto-restore MailGuard if it was active before disconnect
        if (mailGuardShouldBeActive && lastMailGuardWindowInfo) {
          try {
            ws?.send(JSON.stringify({ 
              type: 'MAILGUARD_ACTIVATE', 
              windowInfo: lastMailGuardWindowInfo,
              theme: lastMailGuardTheme
            }));
          } catch (err) {
            console.error('[BG] Failed to restore MailGuard:', err);
          }
        }
        
        resolve(true);
      });

      ws.addEventListener('message', (e) => {
        try {
          const payload = String(e.data)
          const data = JSON.parse(payload)
          
          // Check if this is a vault RPC response
          if (data.id && globalThis.vaultRpcCallbacks && globalThis.vaultRpcCallbacks.has(data.id)) {
            const callback = globalThis.vaultRpcCallbacks.get(data.id)
            globalThis.vaultRpcCallbacks.delete(data.id)
            callback?.(data)
            return
          }
          
          // Check if this is an email gateway response
          if (data.id && globalThis.emailCallbacks && globalThis.emailCallbacks.has(data.id)) {
            const callback = globalThis.emailCallbacks.get(data.id)
            globalThis.emailCallbacks.delete(data.id)
            callback?.(data)
            return
          }
          
          if (data && data.type) {
            if (data.type === 'pong') {
              // Connection is alive
              try { chrome.runtime.sendMessage({ type: 'pong' }) } catch {}
            } else if (data.type === 'ELECTRON_HANDSHAKE') {
              // Receive per-launch HTTP auth secret from Electron main process.
              // This secret is required in the X-Launch-Secret header on every
              // HTTP request.  Without it, the server returns 401.
              if (data.launchSecret && typeof data.launchSecret === 'string') {
                _launchSecret = data.launchSecret
                desktopApproval.set({ state: 'connected' })
                void retrySyncIfPending()
              }
              if (data.message) {
              }
            } else if (data.type === 'ELECTRON_PAIRING_STATUS') {
              // Typed approval state from WR Desk (pending / denied / expired). The launch secret
              // arrives as ELECTRON_HANDSHAKE on this same socket once the user clicks Allow.
              const snap = parsePairingStatusMessage(data)
              if (snap && snap.state !== 'connected') desktopApproval.set(snap)
            } else if (data.type === 'ELECTRON_PAIRING_REQUIRED') {
              // Older WR Desk builds send only this; newer ones also send ELECTRON_PAIRING_STATUS.
              if (!isApprovalBlocking(desktopApproval.get().state)) desktopApproval.set({ state: 'approval_pending' })
            } else if (data.type === 'ELECTRON_LOG') {
              try { chrome.runtime.sendMessage({ type: 'ELECTRON_LOG', data }) } catch {}
            } else if (data.type === 'SELECTION_RESULT' || data.type === 'SELECTION_RESULT_IMAGE' || data.type === 'SELECTION_RESULT_VIDEO') {
              const kind = data.kind || (data.type.includes('VIDEO') ? 'video' : 'image')
              const dataUrl = data.dataUrl || data.url || null
              const promptContext =
                typeof data.promptContext === 'string' ? data.promptContext : undefined
              chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                const tabId = tabs[0]?.id
                if (!tabId) return
                try {
                  chrome.tabs.sendMessage(tabId, { type: 'ELECTRON_SELECTION_RESULT', kind, dataUrl, promptContext })
                } catch {}
              })
              // Do not COMMAND_POPUP_APPEND on capture â€” chat image+command is Save-only (avoids duplicate thread lines).
              try {
                chrome.runtime.sendMessage({ type: 'ELECTRON_SELECTION_RESULT', kind, dataUrl, promptContext })
              } catch {}
            } else if (data.type === 'CUSTOM_MODES_CHANGED') {
              const modes = Array.isArray(data.modes) ? data.modes : []
              void syncModeIntervalSchedulers(modes)
              try {
                chrome.runtime.sendMessage({
                  type: 'CUSTOM_MODES_CHANGED',
                  modes,
                })
              } catch {
                /* no listener */
              }
            } else if (data.type === 'DIFF_RESULT') {
              try {
                chrome.runtime.sendMessage({
                  type: 'DIFF_RESULT',
                  triggerId: data.triggerId,
                  triggerName: data.triggerName,
                  tag: data.tag,
                  message: data.message,
                })
              } catch {
                /* no WR Chat surface listening */
              }
            } else if (data.type === 'DIFF_ERROR') {
              try {
                chrome.runtime.sendMessage({
                  type: 'DIFF_ERROR',
                  triggerId: data.triggerId,
                  error: typeof data.error === 'string' ? data.error : String(data.error ?? ''),
                })
              } catch {
                /* no listener */
              }
            } else if (data.type === 'WATCHDOG_REQUEST_DOM') {
              const sock = ws
              void (async () => {
                try {
                  const maxTabs =
                    typeof data.maxTabs === 'number' && Number.isFinite(data.maxTabs)
                      ? Math.floor(data.maxTabs)
                      : 20
                  const maxCharsPerTab =
                    typeof data.maxCharsPerTab === 'number' && Number.isFinite(data.maxCharsPerTab)
                      ? Math.floor(data.maxCharsPerTab)
                      : typeof (data as { maxDomCharsPerTab?: unknown }).maxDomCharsPerTab === 'number' &&
                          Number.isFinite((data as { maxDomCharsPerTab: number }).maxDomCharsPerTab)
                        ? Math.floor((data as { maxDomCharsPerTab: number }).maxDomCharsPerTab)
                        : 8000
                  const maxTotalDomChars =
                    typeof data.maxTotalDomChars === 'number' && Number.isFinite(data.maxTotalDomChars)
                      ? Math.floor(data.maxTotalDomChars)
                      : 100_000
                  const snapshots = await extractAllTabsDom(maxTabs, maxCharsPerTab, maxTotalDomChars)
                  if (sock && sock.readyState === WebSocket.OPEN) {
                    sock.send(JSON.stringify({ type: 'WATCHDOG_DOM_RESPONSE', snapshots }))
                  }
                } catch {
                  try {
                    if (sock && sock.readyState === WebSocket.OPEN) {
                      sock.send(JSON.stringify({ type: 'WATCHDOG_DOM_RESPONSE', snapshots: [] }))
                    }
                  } catch {
                    /* ignore */
                  }
                }
              })()
            } else if (data.type === 'WATCHDOG_ALERT') {
              try {
                chrome.runtime.sendMessage({
                  type: 'WATCHDOG_ALERT',
                  scanId: typeof data.scanId === 'string' ? data.scanId : '',
                  threats: Array.isArray(data.threats) ? data.threats : [],
                })
              } catch {
                /* no listener */
              }
            } else if (data.type === 'WATCHDOG_SCAN_CLEAN') {
              try {
                chrome.runtime.sendMessage({
                  type: 'WATCHDOG_SCAN_CLEAN',
                  scanId: typeof data.scanId === 'string' ? data.scanId : '',
                })
              } catch {
                /* no listener */
              }
            } else if (data.type === 'TRIGGERS_UPDATED') {
              try { chrome.runtime.sendMessage({ type: 'TRIGGERS_UPDATED' }) } catch {}
            } else if (data.type === 'UPDATE_AGENT_BOX_OUTPUT') {
              // Relay from Electron main (dashboard WR Chat persisted via HTTP shim â€” same payload as MV3 background after UPDATE_BOX_OUTPUT_SQLITE).
              const inner = data.data
              if (inner && typeof inner === 'object') {
                const d = inner as { agentBoxId?: string; agentBoxUuid?: string; output?: string; allBoxes?: unknown[] }
                console.log('[AgentBoxFix] bg:ws UPDATE_AGENT_BOX_OUTPUT â†’ runtime.sendMessage', {
                  agentBoxId: d.agentBoxId,
                  agentBoxUuid: d.agentBoxUuid,
                  outputLen: typeof d.output === 'string' ? d.output.length : -1,
                  allBoxesLen: Array.isArray(d.allBoxes) ? d.allBoxes.length : -1,
                })
                try {
                  chrome.runtime.sendMessage({
                    type: 'UPDATE_AGENT_BOX_OUTPUT',
                    data: inner,
                  })
                } catch {
                  /* no listener */
                }
              } else {
                console.log('[AgentBoxFix] bg:ws UPDATE_AGENT_BOX_OUTPUT skipped (no data object)')
              }
            } else if (data.type === 'VAULT_STATUS_CHANGED') {
              // Every vault create / unlock / lock on the desktop: tell extension pages and content
              // scripts so open vault views and status-gated controls refresh without a reload.
              broadcastVaultStatusChanged({ reason: data.reason, vaultId: data.vaultId, isUnlocked: data.isUnlocked })
            } else if (data.type === 'P2P_BEAP_RECEIVED') {
              const handshakeId = typeof data.handshakeId === 'string' ? data.handshakeId : ''
              try {
                chrome.runtime.sendMessage({ type: 'P2P_BEAP_RECEIVED', handshakeId })
              } catch {
                /* no receiver (e.g. inbox not open) â€” 5s poll will catch pending rows */
              }
            } else if (data.type === 'BEAP_DESKTOP_RUN_AUTOMATION') {
              // Legacy backward-compat path: old Electron builds (pre-orchestrator-pipeline) used to
              // send this message. Current Electron sends PRESENT_ORCHESTRATOR_DISPLAY_GRID instead.
              // Route to the same grid-presentation pipeline so old builds also work without an active tab.
              const importData = data.importData
              const requestId = typeof data.requestId === 'string' ? data.requestId : ''
              const sessionKey =
                typeof data.sessionKey === 'string' && data.sessionKey.trim()
                  ? data.sessionKey.trim()
                  : `beap_import_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
              if (importData == null || typeof importData !== 'object' || Array.isArray(importData)) {
                console.warn('[BG] BEAP_DESKTOP_RUN_AUTOMATION (legacy): invalid importData — skipped')
              } else {
                void (async () => {
                  try {
                    const blob = importData as Record<string, unknown>
                    await chrome.storage.local.set({ [sessionKey]: blob })
                    await maybePresentOrchestratorDisplayGridSession(sessionKey, blob)
                    if (requestId && ws && ws.readyState === WebSocket.OPEN) {
                      ws.send(
                        JSON.stringify({
                          type: 'BEAP_DESKTOP_RUN_AUTOMATION_RESULT',
                          requestId,
                          success: true,
                          sessionKey,
                        }),
                      )
                    }
                  } catch (e) {
                    const err = e instanceof Error ? e.message : String(e)
                    if (requestId && ws && ws.readyState === WebSocket.OPEN) {
                      ws.send(
                        JSON.stringify({
                          type: 'BEAP_DESKTOP_RUN_AUTOMATION_RESULT',
                          requestId,
                          success: false,
                          error: err,
                          phase: 'import',
                        }),
                      )
                    }
                    console.warn('[BG] BEAP_DESKTOP_RUN_AUTOMATION (legacy) error:', e)
                  }
                })()
              }
            } else if (data.type === 'SHOW_TRIGGER_PROMPT') {
              chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                const tabUrl = tabs[0]?.url || ''
                const message = {
                  type: 'SHOW_TRIGGER_PROMPT',
                  mode: data.mode,
                  rect: data.rect,
                  displayId: data.displayId,
                  imageUrl: data.imageUrl,
                  videoUrl: data.videoUrl,
                  createTrigger: data.createTrigger,
                  addCommand: data.addCommand,
                  tabUrl,
                  promptContext: data.promptContext,
                }
                try { chrome.runtime.sendMessage(message) } catch {}
              })
            } 
            // ===== MAILGUARD HANDLERS =====
            else if (data.type === 'MAILGUARD_ACTIVATED') {
              chrome.tabs.query({}, (tabs) => {
                tabs.filter(t => 
                  t.url?.includes('mail.google.com') || 
                  t.url?.includes('outlook.live.com') ||
                  t.url?.includes('outlook.office.com') ||
                  t.url?.includes('outlook.office365.com')
                ).forEach(tab => {
                  if (tab.id) {
                    try { chrome.tabs.sendMessage(tab.id, { type: 'MAILGUARD_ACTIVATED' }) } catch {}
                  }
                })
              })
            } else if (data.type === 'MAILGUARD_DEACTIVATED') {
              // Query all email tabs (Gmail and Outlook)
              chrome.tabs.query({}, (tabs) => {
                tabs.filter(t => 
                  t.url?.includes('mail.google.com') || 
                  t.url?.includes('outlook.live.com') ||
                  t.url?.includes('outlook.office.com') ||
                  t.url?.includes('outlook.office365.com')
                ).forEach(tab => {
                  if (tab.id) {
                    try { chrome.tabs.sendMessage(tab.id, { type: 'MAILGUARD_DEACTIVATED' }) } catch {}
                  }
                })
              })
            } else if (data.type === 'OPEN_COMMAND_CENTER_POPUP') {
              // Open popup from Electron dashboard request
              const themeHint = typeof data.theme === 'string' ? data.theme : null
              const launchModeHint = typeof data.launchMode === 'string' ? data.launchMode : null
              const dashboardBounds = data.bounds && typeof data.bounds === 'object' ? data.bounds : null
              const dashboardWindowState = typeof data.windowState === 'string' ? data.windowState : 'normal'

              let url = chrome.runtime.getURL('src/popup-chat.html')
              const params: string[] = []
              if (themeHint) params.push('t=' + encodeURIComponent(themeHint))
              if (launchModeHint) params.push('launchMode=' + encodeURIComponent(launchModeHint))
              if (params.length) url += '?' + params.join('&')

              const shouldMaximize = (dashboardWindowState === 'maximized' || dashboardWindowState === 'fullscreen')

              const opts: chrome.windows.CreateData = {
                url,
                type: 'popup',
                width: dashboardBounds?.width || 520,
                height: dashboardBounds?.height || 720,
                left: dashboardBounds?.x ?? 100,
                top: dashboardBounds?.y ?? 100,
                focused: true
              }

              const trackPopupId = (winId: number) => {
                dashboardPopupWindowId = winId
              }

              const focusExistingCommandCenter = (windowId: number) => {
                const applyBoundsAndFocus = () => {
                  if (shouldMaximize) {
                    chrome.windows.update(windowId, { focused: true, state: 'maximized' })
                  } else {
                    chrome.windows.update(windowId, {
                      focused: true,
                      state: 'normal',
                      left: opts.left,
                      top: opts.top,
                      width: opts.width,
                      height: opts.height
                    })
                  }
                }
                chrome.windows.get(windowId, { populate: true }, (win) => {
                  const tab = win?.tabs?.[0]
                  if (tab?.id && commandCenterPopupUrlsDiffer(tab.url, url)) {
                    chrome.tabs.update(tab.id, { url }, () => applyBoundsAndFocus())
                  } else {
                    applyBoundsAndFocus()
                  }
                })
              }

              if (creatingDashboardPopup) {
                if (dashboardPopupWindowId !== null) {
                  focusExistingCommandCenter(dashboardPopupWindowId)
                }
                return
              }
              creatingDashboardPopup = true

              try {
                chrome.windows.getAll({ populate: false, windowTypes: ['popup'] }, (wins) => {
                  const existing = dashboardPopupWindowId !== null
                    && wins.find(w => w.id === dashboardPopupWindowId)
                  if (existing && existing.id) {
                    trackPopupId(existing.id)
                    creatingDashboardPopup = false
                    focusExistingCommandCenter(existing.id)
                  } else {
                    chrome.windows.create(opts, (newWindow) => {
                      creatingDashboardPopup = false
                      if (newWindow?.id) {
                        const winId = newWindow.id
                        trackPopupId(winId)
                        if (shouldMaximize) {
                          setTimeout(() => {
                            try {
                              chrome.windows.update(winId, { focused: true, state: 'maximized' })
                            } catch {}
                          }, 100)
                        } else {
                          setTimeout(() => {
                            try { chrome.windows.update(winId, { focused: true, state: 'normal' }) } catch {}
                          }, 100)
                          setTimeout(() => {
                            try { chrome.windows.update(winId, { focused: true }) } catch {}
                          }, 300)
                        }
                      }
                    })
                  }
                })
              } catch (err) {
                creatingDashboardPopup = false
                console.error('[BG] Error creating popup:', err)
                chrome.windows.create(opts, (newWindow) => {
                  if (newWindow?.id) trackPopupId(newWindow.id)
                })
              }
            } else if (data.type === 'CLOSE_COMMAND_CENTER_POPUP') {
              // Close popup on logout from Electron dashboard
              try {
                chrome.windows.getAll({ populate: false, windowTypes: ['popup'] }, (wins) => {
                  wins.forEach(w => {
                    if (w.type === 'popup' && typeof w.id === 'number') {
                      try {
                        chrome.windows.remove(w.id)
                      } catch {}
                    }
                  })
                })
              } catch (err) {
                console.error('[BG] Error closing popup:', err)
              }
            } else if (data.type === 'PRESENT_ORCHESTRATOR_DISPLAY_GRID') {
              /** Electron Analysis dashboard → open display grid tabs + sidebar present (same as session activation / history restore). */
              const sessionKey = typeof data.sessionKey === 'string' ? data.sessionKey.trim() : ''
              if (!sessionKey) return
              const fromAutoOpt = data.source === 'auto-optimization'
              void (async () => {
                try {
                  const pendingModeRaw = data.pendingModeSessionRun
                  const pendingMode =
                    pendingModeRaw && typeof pendingModeRaw === 'object' && !Array.isArray(pendingModeRaw)
                      ? (pendingModeRaw as Record<string, unknown>)
                      : null
                  if (pendingMode) {
                    const fallbackModel =
                      typeof pendingMode.fallbackModel === 'string' && pendingMode.fallbackModel.trim()
                        ? pendingMode.fallbackModel.trim()
                        : 'tinyllama'
                    const modeRuntime =
                      pendingMode.modeRuntime && typeof pendingMode.modeRuntime === 'object'
                        ? (pendingMode.modeRuntime as CustomModeRuntimeConfig)
                        : null
                    const modeId =
                      typeof pendingMode.modeId === 'string' ? pendingMode.modeId.trim() : ''
                    if (modeRuntime) {
                      registerPendingModeSessionRun(sessionKey, {
                        fallbackModel,
                        modeRuntime,
                        modeId,
                      })
                    }
                  }

                  const surface = await findOpenSessionSurface(sessionKey)
                  if (surface?.kind === 'grid_tab') {
                    const msg = fromAutoOpt
                      ? `[AutoOpt] Session ${sessionKey} display grids already open, skipping`
                      : `[BG] PRESENT_ORCHESTRATOR_DISPLAY_GRID: grid already open ${sessionKey}`
                    console.log(msg)
                    if (pendingMode) {
                      void triggerPendingSessionRun(sessionKey)
                    }
                    return
                  }
                  let sessionBlob: Record<string, unknown> | null = null
                  if (data.session && typeof data.session === 'object') {
                    sessionBlob = data.session as Record<string, unknown>
                    try {
                      await chrome.storage.local.set({ [sessionKey]: sessionBlob })
                    } catch (e) {
                      console.warn('[BG] PRESENT_ORCHESTRATOR_DISPLAY_GRID: mirror to storage failed', e)
                    }
                  } else {
                    const raw = await chrome.storage.local.get(sessionKey)
                    const fromStorage = raw[sessionKey]
                    if (fromStorage && typeof fromStorage === 'object') {
                      sessionBlob = fromStorage as Record<string, unknown>
                    }
                  }
                  if (!sessionBlob) {
                    console.warn('[BG] PRESENT_ORCHESTRATOR_DISPLAY_GRID: no session blob for', sessionKey)
                    return
                  }
                  // Register pending BEAP run BEFORE opening grid tab so ready signal cannot race.
                  if (data.source === 'beap-inbox') {
                    const fm =
                      typeof data.fallbackModel === 'string' && (data.fallbackModel as string).trim()
                        ? (data.fallbackModel as string).trim()
                        : 'tinyllama'
                    registerPendingBeapRun(sessionKey, fm)
                  }
                  await maybePresentOrchestratorDisplayGridSession(sessionKey, sessionBlob)
                } catch (e) {
                  console.warn('[BG] PRESENT_ORCHESTRATOR_DISPLAY_GRID failed:', e)
                }
              })()
            } else if (data.type === 'MAILGUARD_EXTRACT_EMAIL') {
              // Query both Gmail and Outlook tabs
              chrome.tabs.query({ active: true }, (tabs) => {
                const emailTab = tabs.find(t => 
                  t.url?.includes('mail.google.com') || 
                  t.url?.includes('outlook.live.com') ||
                  t.url?.includes('outlook.office.com') ||
                  t.url?.includes('outlook.office365.com')
                )
                if (emailTab?.id) {
                  try { chrome.tabs.sendMessage(emailTab.id, { type: 'MAILGUARD_EXTRACT_EMAIL', rowId: data.rowId }) } catch {}
                } else {
                }
              })
            } else if (data.type === 'MAILGUARD_SCROLL') {
              // Forward scroll events to email tabs for passthrough scrolling
              chrome.tabs.query({}, (tabs) => {
                const emailTabs = tabs.filter(t => 
                  t.url?.includes('mail.google.com') || 
                  t.url?.includes('outlook.live.com') ||
                  t.url?.includes('outlook.office.com') ||
                  t.url?.includes('outlook.office365.com')
                )
                emailTabs.forEach(tab => {
                  if (tab.id) {
                    try { 
                      chrome.tabs.sendMessage(tab.id, { 
                        type: 'MAILGUARD_SCROLL', 
                        deltaX: data.deltaX,
                        deltaY: data.deltaY,
                        x: data.x,
                        y: data.y
                      }) 
                    } catch (e) {
                    }
                  }
                })
              })
            } else if (data.type === 'MAILGUARD_STATUS_RESPONSE') {
              // Query all email tabs (Gmail and Outlook)
              chrome.tabs.query({}, (tabs) => {
                tabs.filter(t => 
                  t.url?.includes('mail.google.com') || 
                  t.url?.includes('outlook.live.com') ||
                  t.url?.includes('outlook.office.com') ||
                  t.url?.includes('outlook.office365.com')
                ).forEach(tab => {
                  if (tab.id) {
                    try { chrome.tabs.sendMessage(tab.id, { type: 'MAILGUARD_STATUS_RESPONSE', active: data.active }) } catch {}
                  }
                })
              })
            }
          }
        } catch (error) {
          // ignore parse errors
        }
      });

      ws.addEventListener('error', (error) => {
        clearTimeout(connectionTimeout);
        isConnecting = false;
        chrome.action.setBadgeText({ text: 'OFF' });
        chrome.action.setBadgeBackgroundColor({ color: '#FF0000' });
        chrome.storage.local.set({ ws_connected: false });
        resolve(false);
      });

      ws.addEventListener('close', (event) => {
        clearTimeout(connectionTimeout);
        ws = null;
        isConnecting = false;
        
        // Fail-closed: clear VSBT on WS disconnect.  If Electron crashed or
        // was killed, the vault session is no longer valid.  The user must
        // re-unlock after reconnection.  This closes the "Electron crash â†’
        // stale VSBT" staleness window.
        _cacheVsbt(null)
        
        stopHeartbeat();

        chrome.action.setBadgeText({ text: 'OFF' });
        chrome.action.setBadgeBackgroundColor({ color: '#FF0000' });
        chrome.storage.local.set({ ws_connected: false });
        desktopApproval.socketClosed();
        
        // Quick reconnect with exponential backoff (max 5 seconds)
        const delay = Math.min(500 * Math.pow(1.5, connectionAttempts), 5000);
        setTimeout(() => {
          if (!ws || ws.readyState !== WebSocket.OPEN) {
            connectToWebSocketServer();
          }
        }, delay);
        
        resolve(false);
      });

    } catch (error) {
      isConnecting = false;
      chrome.action.setBadgeBackgroundColor({ color: '#FF0000' });
      resolve(false);
    }
  });
}

// Ensure connection is ready (with retries)
async function ensureConnection(maxRetries = 3): Promise<boolean> {
  for (let i = 0; i < maxRetries; i++) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      return true;
    }
    
    const connected = await connectToWebSocketServer(i > 0); // Force reconnect after first attempt
    
    if (connected) {
      return true;
    }
    
    // Wait before retry
    if (i < maxRetries - 1) {
      await new Promise(r => setTimeout(r, 500));
    }
  }
  return false;
}

// Start heartbeat to keep connection alive (more frequent for stability)
function startHeartbeat() {
  if (!WS_ENABLED) return;
  stopHeartbeat();
  
  // Send heartbeat every 8 seconds (was 5s) - better CPU efficiency
  heartbeatInterval = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'ping', from: 'extension', timestamp: Date.now() }));
      } catch (err) {
        stopHeartbeat();
        if (!isConnecting) connectToWebSocketServer();
      }
    } else {
      stopHeartbeat();
      if (!isConnecting) connectToWebSocketServer();
    }
  }, 8000);  // 8 seconds (was 5s)
}

// Stop heartbeat
function stopHeartbeat() {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
}

// Start automatic connection with aggressive retry
function startAutoConnect() {
  if (!WS_ENABLED) return;

  // Connect immediately
  connectToWebSocketServer();

  // Retry every 3 seconds if not connected
  if (autoConnectInterval) {
    clearInterval(autoConnectInterval);
  }

  autoConnectInterval = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectToWebSocketServer();
    }
  }, 5000); // Check every 5 seconds (was 3s)
}

// Toggle sidebars visibility for current tab
function toggleSidebars() {
  // Get current active tab
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs.length === 0 || !tabs[0].id) return;
    
    const tabId = tabs[0].id;
    const currentStatus = tabSidebarStatus.get(tabId) || false;
    const newStatus = !currentStatus;
    
    // Update status for this tab
    tabSidebarStatus.set(tabId, newStatus);
    
    
    // Send message to this specific tab
    try {
      chrome.tabs.sendMessage(tabId, { 
        type: 'TOGGLE_SIDEBARS', 
        visible: newStatus 
      });
    } catch (err) {
      console.warn('âš ï¸ Failed to send message to tab, it may have closed:', err)
    }

    // Update badge to show status for current tab
    chrome.action.setBadgeText({ text: newStatus ? 'ON' : 'OFF' });
    chrome.action.setBadgeBackgroundColor({
      color: newStatus ? '#00FF00' : '#FF0000'
    });
  });
}

// Keep service worker alive with alarms (survives suspension)
function setupKeepAlive() {
  // Create an alarm that fires every 25 seconds to keep service worker active
  chrome.alarms.create('keepAlive', { periodInMinutes: 0.5 }); // ~30 seconds (service worker keepalive only)
  
  // Connection check alarm - every 60 seconds (was 12s; autoConnectInterval handles fast retry)
  chrome.alarms.create('checkConnection', { periodInMinutes: 1 }); // 60 seconds
}

// Handle alarms
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'keepAlive') {
    // Just wake up - the alarm listener itself keeps the service worker alive
  } else if (alarm.name === 'checkConnection') {
    // Check and reconnect if needed — skip if a connection attempt is already in flight
    if (!isConnecting && (!ws || ws.readyState !== WebSocket.OPEN)) {
      connectToWebSocketServer();
    }
  }
});

// Start connection when extension loads
chrome.runtime.onStartup.addListener(() => {
  setupKeepAlive();
  if (WS_ENABLED) {
    connectToWebSocketServer();
  }
  checkElectronIntegrity()
});

chrome.runtime.onInstalled.addListener(() => {
  setupKeepAlive();
  if (WS_ENABLED) {
    connectToWebSocketServer();
  }
  checkElectronIntegrity()
});

// Also try to connect when service worker wakes up for any reason
if (WS_ENABLED) {
  setupKeepAlive();
  // Small delay to let things initialize
  setTimeout(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectToWebSocketServer();
    }
  }, 100);
}

// Track if display grids are active per tab
const tabDisplayGridsActive = new Map<number, boolean>();

// Remove sidepanel disabling - we'll show minimal UI instead

// Handle extension icon click: open the side panel + open optirando.com if not logged in
chrome.action.onClicked.addListener(async (tab) => {
  try {
    // Check if display grids are active for this tab
    if (tab.id && tabDisplayGridsActive.get(tab.id)) {
      return;
    }
    
    // Open side panel for the current tab
    if (tab.id && chrome.sidePanel) {
      await chrome.sidePanel.open({ tabId: tab.id })
    }
    
    // Check if user is logged in - if not, open optirando.com immediately
    try {
      const response = await fetch(`${ELECTRON_BASE_URL}/api/auth/status`, {
        method: 'GET',
        headers: _electronHeaders(),
        signal: AbortSignal.timeout(3000),
      });
      const data = await response.json();
      if (!data.loggedIn) {
        // Not logged in - open optirando.com
        await openWrdeskHomeIfNeeded();
      }
    } catch {
      // Electron not reachable - user is not logged in, open optirando.com
      await openWrdeskHomeIfNeeded();
    }
  } catch (e) {
    console.error('Failed to open side panel:', e)
  }
});

// Helper to open optirando.com without tab spam
async function openWrdeskHomeIfNeeded(): Promise<void> {
  try {
    // Debounce: check if we opened recently
    const { wrdeskHomeOpenedAt } = await chrome.storage.session.get('wrdeskHomeOpenedAt');
    const now = Date.now();
    if (wrdeskHomeOpenedAt && (now - wrdeskHomeOpenedAt) < 5000) {
      return;
    }
    
    // Check if optirando.com is already open in any tab
    const existingTabs = await chrome.tabs.query({ url: 'https://optirando.com/*' });
    if (existingTabs.length > 0) {
      return;
    }
    
    // Create new tab
    await chrome.tabs.create({ url: 'https://optirando.com', active: true });
    await chrome.storage.session.set({ wrdeskHomeOpenedAt: now });
  } catch (e: any) {
    console.error('[BG] openWrdeskHomeIfNeeded error:', e.message);
  }
}

// Handle keyboard command Alt+O to toggle overlay per domain
chrome.commands?.onCommand.addListener((command) => {
  if (command === 'toggle-overlay') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0]
      if (!tab?.id) return
      chrome.tabs.sendMessage(tab.id, { type: 'OG_TOGGLE_OVERLAY' })
    })
  }
})

// Update badge when switching tabs
chrome.tabs.onActivated.addListener((activeInfo) => {
  const tabId = activeInfo.tabId;
  const isActive = tabSidebarStatus.get(tabId) || false;
  
  chrome.action.setBadgeText({ text: isActive ? 'ON' : 'OFF' });
  chrome.action.setBadgeBackgroundColor({
    color: isActive ? '#00FF00' : '#FF0000'
  });
  
  // Hide/show MailGuard overlay based on which tab is active
  if (mailGuardShouldBeActive && mailGuardActiveTabId !== null) {
    if (tabId === mailGuardActiveTabId) {
      // User switched back to the email tab - show overlay
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_SHOW' })) } catch {}
      }
    } else {
      // User switched to a different tab - hide overlay
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_HIDE' })) } catch {}
      }
    }
  }
});

// Clean up WebMCP rate-limit entries when tabs close (bounded growth)
chrome.tabs.onRemoved.addListener((tabId) => {
  if (_webMcpRateMap) {
    _webMcpRateMap.delete(tabId)
  }
  tabSidebarStatus.delete(tabId)
});

// When the dashboard-launched popup is closed, restore focus to the Electron dashboard
chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === dashboardPopupWindowId) {
    dashboardPopupWindowId = null
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'FOCUS_DASHBOARD' })) } catch {}
    }
  }
});

// Notify Electron when the popup window gains / loses focus so it can
// manage its always-on-top state (dashboard below popup, above tabs).
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (dashboardPopupWindowId === null) return
  if (windowId === dashboardPopupWindowId) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'POPUP_FOCUSED' })) } catch {}
    }
  } else if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'POPUP_BLURRED' })) } catch {}
    }
  }
});

/**
 * Check if Electron app is running and launch it if needed
 * Uses a Windows-compatible notification approach (buttons don't work on Windows)
 */
async function checkAndLaunchElectronApp(sendResponse: (response: any) => void, theme?: string): Promise<void> {
  const themePayload = theme && ['standard', 'dark', 'pro'].includes(theme) ? { theme } : {}
  try {
    // First check if app is running via HTTP
    const isRunning = await isElectronRunning()
    
    if (isRunning) {
      // App is running, try WebSocket connection again
      connectToWebSocketServer()
      setTimeout(async () => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify({ type: 'OPEN_ANALYSIS_DASHBOARD', ...themePayload })) } catch {}
          try { sendResponse({ success: true }) } catch {}
        } else {
          // WebSocket still not connected, but app is running - try direct HTTP to open window
          try {
            const response = await fetch(`${ELECTRON_BASE_URL}/api/dashboard/open`, {
              method: 'POST',
              headers: _electronHeaders(),
              signal: AbortSignal.timeout(5000)
            })
            if (response.ok) {
              try { sendResponse({ success: true }) } catch {}
            } else {
              try { sendResponse({ success: false, error: 'App is running but could not open dashboard. Please try again.' }) } catch {}
            }
          } catch {
            try { sendResponse({ success: false, error: 'App is running but connection failed. Please try again.' }) } catch {}
          }
        }
      }, 1000)
      return
    }
    
    // App is not running - try to launch automatically first (user already clicked the brain icon)
    
    // Try to launch directly since user explicitly clicked the brain icon
    const launched = await launchElectronAppDirect()
    
    if (launched) {
      // Successfully launched - wait for it to be ready and open dashboard
      setTimeout(async () => {
        connectToWebSocketServer()
        setTimeout(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify({ type: 'OPEN_ANALYSIS_DASHBOARD', ...themePayload })) } catch {}
            try { sendResponse({ success: true }) } catch {}
          } else {
            // App started but WebSocket not ready yet
            try { sendResponse({ success: true, message: 'Dashboard is starting...' }) } catch {}
          }
        }, 2000)
      }, 1000)
    } else {
      // Failed to launch - show clickable notification (Windows compatible, no buttons)
      
      // Create a unique notification ID to track this notification
      const notificationId = 'wrcode-launch-' + Date.now()
      
      // Show a clickable notification (click anywhere to launch)
      chrome.notifications.create(notificationId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icon-128.png'),
        title: 'Optirando Analysis Dashboard',
        message: 'Click here to start the Analysis Dashboard, or start it from the Start Menu.',
        priority: 2,
        requireInteraction: true
      }, (createdNotificationId) => {
        if (chrome.runtime.lastError) {
          console.error('[BG] Failed to create notification:', chrome.runtime.lastError)
          try { sendResponse({ success: false, error: 'Please start the Optirando Analysis Dashboard from the Start Menu.' }) } catch {}
          return
        }
        
        // Handle notification click - check if user has started the app manually
        const clickHandler = async (clickedNotificationId: string) => {
          if (clickedNotificationId === createdNotificationId) {
            chrome.notifications.clear(createdNotificationId)
            chrome.notifications.onClicked.removeListener(clickHandler)
            // Check if user started the app manually (no custom protocol launch)
            const running = await isElectronRunning()
            if (running) {
              try { sendResponse({ success: true }) } catch {}
            } else {
              try { sendResponse({ success: false, error: 'Please start Optirando from the Start Menu.' }) } catch {}
            }
          }
        }
        
        chrome.notifications.onClicked.addListener(clickHandler)
        
        // Auto-clear after 30 seconds if not clicked
        setTimeout(() => {
          chrome.notifications.clear(createdNotificationId)
          chrome.notifications.onClicked.removeListener(clickHandler)
        }, 30000)
      })
      
      try { sendResponse({ success: false, error: 'Dashboard is not running. Please click the notification or start from Start Menu.' }) } catch {}
    }
  } catch (err) {
    console.error('[BG] Error checking Electron app:', err)
    try { sendResponse({ success: false, error: 'Failed to check app status' }) } catch {}
  }
}

/**
 * Check if Electron app can be reached (is already running)
 * 
 * IMPORTANT: This function NO LONGER attempts to launch the app via custom protocol (wrcode://, opengiraffe://)
 * 
 * WHY: Launching via custom protocol (wrcode://start) caused Windows "Open Electron?" prompts
 * and "Unable to find Electron app / Cannot find module 'C:\Windows\System32\wrcode\start'" errors
 * when the protocol handler was not correctly registered. This is a broken UX.
 * 
 * SOLUTION: The extension should only communicate with an ALREADY RUNNING Electron app via HTTP/WebSocket.
 * Users must manually start the desktop app from Start Menu or desktop shortcut.
 * 
 * @returns true if app is already running, false otherwise (does NOT attempt auto-launch)
 */
async function launchElectronAppDirect(): Promise<boolean> {
  
  // Check if already running
  if (await isElectronRunning()) {
    return true
  }
  
  // Prevent concurrent check attempts
  if (electronLaunchInProgress) {
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 500))
      if (!electronLaunchInProgress) break
      if (await isElectronRunning()) return true
    }
    return isElectronRunning()
  }
  
  electronLaunchInProgress = true
  
  try {
    // ============================================================================
    // Protocol launch (wrcode://, wrdesk://) DISABLED on all platforms.
    // - Windows: Caused "Open Electron?" prompts and "Cannot find module" errors.
    // - Linux: Triggers "xdg-open Ã¶ffnen?" when protocol handler not registered
    //   (common in dev mode or when .desktop file doesn't register the handler).
    // Users must start Optirando manually from application menu or desktop shortcut.
    // ============================================================================

    // Wait briefly and check if app is starting (user may have started manually)
    for (let i = 0; i < 4; i++) {
      await new Promise(r => setTimeout(r, 500))
      if (await isElectronRunning()) {
        electronLaunchInProgress = false
        return true
      }
    }
    
    electronLaunchInProgress = false
    return false
  } catch (err) {
    console.error('[BG] âŒ Error checking app status:', err)
    electronLaunchInProgress = false
    return false
  }
}

/**
 * Check if the Electron app is running and respond with status
 * 
 * NOTE: This function NO LONGER attempts to launch via custom protocol (wrcode://).
 * If the app is not running, it shows a notification to guide the user.
 */
async function launchElectronApp(sendResponse: (response: any) => void): Promise<void> {
  try {
    
    const launched = await launchElectronAppDirect()
    
    if (launched) {
      // Wait a bit for WebSocket to connect, then send the open command
      setTimeout(async () => {
        connectToWebSocketServer()
        setTimeout(async () => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify({ type: 'OPEN_ANALYSIS_DASHBOARD' })) } catch {}
            try { sendResponse({ success: true }) } catch {}
          } else {
            // App started but WebSocket not ready - try HTTP fallback
            try {
              const response = await fetch(`${ELECTRON_BASE_URL}/api/dashboard/open`, {
                method: 'POST',
                headers: _electronHeaders(),
                signal: AbortSignal.timeout(5000)
              })
              if (response.ok) {
                try { sendResponse({ success: true }) } catch {}
              } else {
                try { sendResponse({ success: true, message: 'Dashboard started. Please wait a moment...' }) } catch {}
              }
            } catch {
              try { sendResponse({ success: true, message: 'Dashboard is starting...' }) } catch {}
            }
          }
        }, 2000)
      }, 1000)
    } else {
      // Failed to launch - show helpful notification
      chrome.notifications.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icon-128.png'),
        title: 'Optirando Analysis Dashboard',
        message: 'Could not start automatically. Please start WR Code from the Start Menu or desktop shortcut.',
        priority: 2,
        requireInteraction: false
      })
      try { sendResponse({ success: false, error: 'Please start the Analysis Dashboard from the Start Menu' }) } catch {}
    }
  } catch (err) {
    console.error('[BG] Error launching Electron app:', err)
    try { sendResponse({ success: false, error: 'Failed to launch app' }) } catch {}
  }
}

// Handle messages from content script
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  // UNIVERSAL SENDER GATE â€” reject messages from foreign extensions.
  //
  // Every message that triggers a side-effect (auth, vault, Electron IPC,
  // WebMCP, etc.) MUST originate from our own extension contexts (content
  // scripts, popup, sidepanel, service worker).  Cross-extension messages
  // are rejected immediately.
  //
  // This gate runs BEFORE any handler dispatch.
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  if (!msg || !msg.type) {
    try {
      sendResponse({ success: false, error: 'Invalid message: missing type' })
    } catch {
      /* channel closed */
    }
    return false
  }

  // Desktop approval state for extension pages (see desktopApproval/desktopApprovalState.ts).
  if (msg.type === DESKTOP_APPROVAL_MSG.GET) {
    sendResponse(desktopApproval.get())
    return false
  }
  if (msg.type === DESKTOP_APPROVAL_MSG.FOCUS || msg.type === DESKTOP_APPROVAL_MSG.ASK_AGAIN) {
    const wsType = msg.type === DESKTOP_APPROVAL_MSG.FOCUS ? LOCAL_API_APPROVAL_FOCUS : LOCAL_API_APPROVAL_REQUEST
    ;(async () => {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        try { await connectToWebSocketServer() } catch { /* reported below */ }
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: wsType })) } catch { /* reported below */ }
        sendResponse({ ok: true, ...desktopApproval.get() })
      } else {
        sendResponse({ ok: false, ...desktopApproval.get() })
      }
    })()
    return true
  }

  // BEAP PQ auth headers â€” used by beapCrypto for qBEAP ML-KEM calls to Electron
  if (msg.type === 'BEAP_GET_PQ_HEADERS') {
    sendResponse({
      headers: _launchSecret ? { 'X-Launch-Secret': _launchSecret } : {}
    })
    return false // synchronous response
  }

  // Sidepanel / popup: request the current launch secret so direct fetch() calls
  // can inject X-Launch-Secret.  Returns null when the secret is not yet ready.
  if (msg.type === 'GET_LAUNCH_SECRET') {
    sendResponse({ secret: _launchSecret ?? null })
    return false // synchronous response
  }

  if (msg.type === 'SYNC_MODE_INTERVAL_SCHEDULERS') {
    const modes = Array.isArray((msg as Record<string, unknown>).modes)
      ? ((msg as Record<string, unknown>).modes as import('./shared/ui/customModeTypes').CustomModeDefinition[])
      : []
    void syncModeIntervalSchedulers(modes)
    try {
      sendResponse({ ok: true })
    } catch {
      /* channel closed */
    }
    return false
  }

  if (msg.type === 'ACTIVATE_SESSION_FOR_OPTIMIZATION') {
    const raw = msg as { project?: { id?: string; linkedSessionIds?: unknown } }
    const p = raw.project
    const id = typeof p?.id === 'string' ? p.id : ''
    const linked = Array.isArray(p?.linkedSessionIds)
      ? (p!.linkedSessionIds as unknown[]).filter((x): x is string => typeof x === 'string')
      : []
    if (!id.trim() || linked.length === 0) {
      try {
        sendResponse({ success: false, error: 'Invalid project payload' })
      } catch {
        /* noop */
      }
      return false
    }
    void activateSessionForOptimization({ id, linkedSessionIds: linked })
      .then((result) => {
        try {
          sendResponse({ success: true, result })
        } catch {
          /* channel closed */
        }
      })
      .catch((e: unknown) => {
        try {
          sendResponse({
            success: false,
            error: e instanceof Error ? e.message : String(e),
          })
        } catch {
          /* noop */
        }
      })
    return true
  }

  // Extension-inbox "Run Automation" → orchestrator display-grid pipeline.
  // Receives the full SessionImportArtefact (or a rawPayload sessions[0] shape for
  // legacy messages), unwraps it, persists to chrome.storage.local, and calls
  // maybePresentOrchestratorDisplayGridSession — identical to the dashboard path.
  if (msg.type === 'BEAP_INBOX_PRESENT_GRID') {
    const importArtefact = (msg as Record<string, unknown>).importArtefact
    const presetSessionKey =
      typeof (msg as Record<string, unknown>).sessionKey === 'string'
        ? ((msg as Record<string, unknown>).sessionKey as string).trim()
        : ''
    void (async () => {
      try {
        const { unwrapSessionImportPayloadForTab } = await import(
          './services/sessionImportArtefactUnwrap'
        )
        const unwrapped = unwrapSessionImportPayloadForTab(importArtefact)
        if (!unwrapped.ok) {
          try {
            sendResponse({ success: false, error: unwrapped.reason })
          } catch {
            /* channel closed */
          }
          return
        }
        const sk =
          presetSessionKey ||
          `beap_import_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
        // Tag with origin metadata so the UI can separate it from locally-built sessions.
        const artefactSourceSessionId =
          importArtefact && typeof importArtefact === 'object'
            ? ((importArtefact as Record<string, unknown>).session_id as string | undefined)
            : undefined
        const taggedPayload: Record<string, unknown> = {
          ...(unwrapped.payload as Record<string, unknown>),
          sessionOrigin: 'beap_import',
          ...(typeof artefactSourceSessionId === 'string' && artefactSourceSessionId
            ? { beapImportSourceSessionId: artefactSourceSessionId }
            : {}),
        }
        try {
          await chrome.storage.local.set({ [sk]: taggedPayload })
        } catch (e) {
          try {
            sendResponse({ success: false, error: 'STORAGE_PERSIST_FAILED' })
          } catch {
            /* channel closed */
          }
          return
        }
        // Register before opening the grid tab so the ready signal cannot race.
        const fallbackModel =
          typeof (msg as Record<string, unknown>).fallbackModel === 'string'
            ? ((msg as Record<string, unknown>).fallbackModel as string).trim()
            : 'tinyllama'
        registerPendingBeapRun(sk, fallbackModel)
        await maybePresentOrchestratorDisplayGridSession(sk, taggedPayload)
        try {
          sendResponse({ success: true, sessionKey: sk })
        } catch {
          /* channel closed */
        }
      } catch (e) {
        try {
          sendResponse({ success: false, error: e instanceof Error ? e.message : String(e) })
        } catch {
          /* channel closed */
        }
      }
    })()
    return true
  }

  if (msg.type === RUN_MODE_ALLOCATED_SESSION_TYPE) {
    const modeId =
      typeof (msg as Record<string, unknown>).modeId === 'string'
        ? ((msg as Record<string, unknown>).modeId as string).trim()
        : ''
    const triggerRaw = (msg as Record<string, unknown>).trigger
    const trigger =
      triggerRaw === 'speech_bubble' || triggerRaw === 'interval' || triggerRaw === 'manual_icon'
        ? triggerRaw
        : 'manual_icon'
    const fallbackModel =
      typeof (msg as Record<string, unknown>).fallbackModel === 'string'
        ? ((msg as Record<string, unknown>).fallbackModel as string).trim()
        : undefined
    const refreshIfActive = (msg as Record<string, unknown>).refreshIfActive !== false

    void (async () => {
      try {
        const { runModeAllocatedSessionAutomation } = await import(
          './services/runModeAllocatedSessionAutomation'
        )
        const result = await runModeAllocatedSessionAutomation(
          { modeId, trigger, fallbackModel, refreshIfActive },
          {
            registerPendingModeSessionRun,
            executeModeSessionRunDirect: executeModeSessionRunDirectForOrchestrator,
            isSessionRunInFlight,
          },
        )
        try {
          sendResponse(result)
        } catch {
          /* channel closed */
        }
      } catch (e) {
        try {
          sendResponse({
            ok: false,
            error: e instanceof Error ? e.message : String(e),
            phase: 'mode_run',
          })
        } catch {
          /* channel closed */
        }
      }
    })()
    return true
  }

  // Grid tab surface ready → trigger pending BEAP mode run.
  // Sent by grid-display.js after createSlots() paints all agent-box slots.
  // See registerPendingBeapRun / triggerPendingBeapRun at top of background.ts.
  if (msg.type === BEAP_GRID_SURFACE_READY) {
    const sk =
      typeof (msg as Record<string, unknown>).sessionKey === 'string'
        ? ((msg as Record<string, unknown>).sessionKey as string).trim()
        : ''
    if (sk) {
      void triggerPendingSessionRun(sk)
    }
    try {
      sendResponse({ ok: true })
    } catch {
      /* channel closed */
    }
    return false
  }

  if (msg.type === 'BEAP_ENSURE_LAUNCH_SECRET') {
    ensureLaunchSecret(15000)
      .then((ok) => {
        try {
          sendResponse({ ok })
        } catch {
          /* channel closed */
        }
      })
      .catch(() => {
        try {
          sendResponse({ ok: false })
        } catch {
          /* channel closed */
        }
      })
    return true
  }

  if (!sender || sender.id !== chrome.runtime.id) {
    console.warn('[BG] Rejected message from foreign sender:', sender?.id, msg.type)
    try {
      if (msg.type === 'WEBMCP_FILL_PREVIEW') {
        sendResponse({ resultVersion: WEBMCP_RESULT_VERSION, success: false, error: { code: 'FORBIDDEN', message: 'Sender not trusted' } })
      } else {
        sendResponse({ success: false, error: 'Forbidden: sender not trusted' })
      }
    } catch {}
    return true
  }

  /** Extension Stage-5 â†’ Electron inbox: merge decrypted depackaged_json / attachments into local DB. */
  if (msg.type === 'ELECTRON_INBOX_MERGE_DEPACKAGED') {
    ;(async () => {
      try {
        const secretOk = await ensureLaunchSecret(20000)
        if (!secretOk) {
          console.warn('[MERGE] X-Launch-Secret not ready after 20s â€” merge may return 401')
        }
        const payload = msg.payload ?? {}
        const bodyStr = JSON.stringify(payload)
        const mergeUrl = `${ELECTRON_BASE_URL}/api/inbox/merge-depackaged`
        const r = await electronRequest('/api/inbox/merge-depackaged', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyStr,
        })
        const dataOk = r.data && typeof r.data === 'object' && (r.data as { ok?: boolean }).ok === false
        const effectiveOk = r.ok && !dataOk
        try {
          sendResponse({
            ok: effectiveOk,
            error: effectiveOk ? undefined : r.error ?? (dataOk ? 'merge rejected' : undefined),
            data: r.data,
          })
        } catch {
          /* channel closed */
        }
      } catch (e: any) {
        console.error('[MERGE] merge-depackaged exception:', e?.message ?? e)
        try {
          sendResponse({ ok: false, error: e?.message ?? String(e) })
        } catch {
          /* channel closed */
        }
      }
    })()
    return true
  }

  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  // WEBMCP FILL PREVIEW â€” route to content script for overlay preview
  //
  // Defense-in-depth layers (order matters):
  //   1. Sender gate (already checked above)
  //   2. Circuit breaker (fast reject when abuse detected)
  //   3. Schema validation
  //   4. Per-tab rate limiter (2 s/tab)
  //   5. Global sliding-window rate limiter (MAX_WEBMCP_PER_MIN / 60 s)
  //   6. Restricted URL check
  //   7. Forward to content script
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  if (msg.type === 'WEBMCP_FILL_PREVIEW') {
    const now = Date.now()

    // Helper: structured error response for the orchestrator UI.
    // Every rejection carries resultVersion so the UI can parse uniformly.
    const _bgErr = (code: BgWebMcpErrorCode, message: string, extra?: { retryAfterMs: number }) => ({
      resultVersion: WEBMCP_RESULT_VERSION,
      success: false as const,
      error: { code, message },
      ...(extra ? { retryAfterMs: extra.retryAfterMs } : {}),
    })

    // â”€â”€ Layer 2: Circuit breaker (fail-closed via sanitized accessors) â”€â”€
    // If the circuit is open, reject immediately until cooldown expires.
    if (_webMcpCbOpenedAt > 0) {
      const cbCooldownMs = _effectiveCbCooldownMs()
      const elapsed = now - _webMcpCbOpenedAt
      if (elapsed < cbCooldownMs) {
        const retryAfterMs = cbCooldownMs - elapsed
        sendResponse(_bgErr('TEMP_BLOCKED', 'Temporarily blocked', { retryAfterMs }))
        return true
      }
      // Cooldown expired â€” close circuit, reset reject history
      _webMcpCbOpenedAt = 0
      _webMcpCbRejects = []
    }

    // â”€â”€ Layer 3: Schema validation â”€â”€
    const params = msg.params
    if (!params || typeof params !== 'object' || !params.itemId || !params.tabId) {
      _recordWebMcpReject(now)
      sendResponse(_bgErr('INVALID_PARAMS', 'Missing required parameters'))
      return true
    }

    const tabId = params.tabId
    if (typeof tabId !== 'number' || tabId <= 0 || !Number.isInteger(tabId)) {
      _recordWebMcpReject(now)
      sendResponse(_bgErr('INVALID_TAB', 'Invalid tab identifier'))
      return true
    }

    // â”€â”€ Layer 4: Per-tab rate limiter (2 s per tab) â”€â”€
    if (!_webMcpRateMap) _webMcpRateMap = new Map()
    const lastInvoke = _webMcpRateMap.get(tabId) ?? 0
    if (now - lastInvoke < 2000) {
      console.warn('[BG] WEBMCP rate limited for tab', tabId)
      const retryAfterMs = 2000 - (now - lastInvoke)
      sendResponse(_bgErr('RATE_LIMITED', 'Rate limited', { retryAfterMs: Math.max(retryAfterMs, 1) }))
      return true
    }
    _webMcpRateMap.set(tabId, now)

    // â”€â”€ Layer 5: Global sliding-window rate limiter (fail-closed via sanitized accessors) â”€â”€
    // Prune timestamps older than the window, then check count.
    const effectiveWindowMs = _effectiveWindowMs()
    const effectiveMaxPerMin = _effectiveMaxPerMin()
    const windowStart = now - effectiveWindowMs
    _webMcpGlobalTimestamps = _webMcpGlobalTimestamps.filter(t => t > windowStart)
    if (_webMcpGlobalTimestamps.length >= effectiveMaxPerMin) {
      // Compute when the oldest entry in the window will expire
      const oldestInWindow = _webMcpGlobalTimestamps[0]
      const retryAfterMs = oldestInWindow + effectiveWindowMs - now
      sendResponse(_bgErr('RATE_LIMITED', 'Rate limited', { retryAfterMs: Math.max(retryAfterMs, 1) }))
      return true
    }
    _webMcpGlobalTimestamps.push(now)

    // â”€â”€ Layer 6: Restricted URL check (async) â”€â”€
    ;(async () => {
      try {
        const tab = await chrome.tabs.get(tabId)
        const url = tab.url ?? ''
        if (url.startsWith('chrome://') || url.startsWith('chrome-extension://') ||
            url.startsWith('about:') || url.startsWith('file://') || !url) {
          _recordWebMcpReject(now)
          sendResponse(_bgErr('RESTRICTED_PAGE', 'Cannot operate on this page'))
          return
        }

        // Forward to content script
        chrome.tabs.sendMessage(
          tabId,
          { type: 'WEBMCP_FILL_PREVIEW_REQUEST', itemId: params.itemId, targetHints: params.targetHints },
          (response) => {
            if (chrome.runtime.lastError) {
              sendResponse(_bgErr('TAB_UNREACHABLE', 'Content script unreachable'))
              return
            }
            // Relay adapter response.  If adapter already includes resultVersion,
            // pass through; otherwise wrap with version for safety.
            if (response && typeof response === 'object' && response.resultVersion === WEBMCP_RESULT_VERSION) {
              sendResponse(response)
            } else if (response && typeof response === 'object') {
              sendResponse({ ...response, resultVersion: WEBMCP_RESULT_VERSION })
            } else {
              sendResponse(_bgErr('INTERNAL_ERROR', 'No response from content script'))
            }
          },
        )
      } catch (err: any) {
        sendResponse(_bgErr('INVALID_TAB', 'Tab not found'))
      }
    })()
    return true // async
  }

  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  // VAULT_SET_WRITES_DISABLED â€” Global writes kill-switch toggle
  //
  // Operator/admin control: enable/disable ALL DOM write operations.
  // Gated by sender.id (already validated above) and strict schema.
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  if (msg.type === 'VAULT_SET_WRITES_DISABLED') {
    const { disabled } = msg
    if (typeof disabled !== 'boolean') {
      sendResponse({ success: false, error: 'Invalid VAULT_SET_WRITES_DISABLED payload: disabled must be boolean' })
      return true
    }
    ;(async () => {
      try {
        const { setWritesDisabled } = await import('./vault/autofill/writesKillSwitch')
        await setWritesDisabled(disabled)
        sendResponse({ success: true, disabled })
      } catch (err: any) {
        console.error('[BG] Failed to set writes kill-switch:', err)
        sendResponse({ success: false, error: 'Failed to update writes kill-switch' })
      }
    })()
    return true // async
  }

  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  // EXPORT_AUDIT_LOG â€” Export sanitized audit log as JSONL
  //
  // Privileged operation.  Defense layers (in order):
  //   1. Universal sender gate (already enforced above)
  //   2. Context gate â€” sender must be extension UI (no sender.tab,
  //      sender.url matches chrome-extension://<id>/popup|sidepanel)
  //   3. Vault unlocked gate â€” VSBT must be present (cleared on lock/logout)
  //   4. HA gate â€” if HA mode active, block export entirely (fail-closed)
  //   5. Export logic
  //
  // On rejection: { success:false, error:{ code, message }, resultVersion }
  // On success:   { success:true, jsonl, truncated, resultVersion }
  // Hard cap: MAX_EXPORT_BYTES (512 KB); truncated=true if exceeded.
  // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
  if (msg.type === 'EXPORT_AUDIT_LOG') {
    // â”€â”€ Layer 2: Context gate (fail-closed, synchronous) â”€â”€
    // Reject if sender.tab exists (content-script), or sender.url is
    // missing / not from our extension's allowed UI pages.
    if (!_isExtensionUiContext(sender, chrome.runtime.id)) {
      _auditExportLog('EXPORT_AUDIT_BLOCKED_CONTEXT', 'Audit export rejected â€” invalid context', true)
      sendResponse({ success: false, error: { code: 'FORBIDDEN' as AuditExportErrorCode, message: 'Forbidden' }, resultVersion: AUDIT_EXPORT_RESULT_VERSION })
      return true
    }

    // â”€â”€ Layer 3: Vault unlocked gate (fail-closed, synchronous) â”€â”€
    // VSBT is cleared synchronously on lock (/lock endpoint) and logout
    // (AUTH_LOGOUT). If the cache is stale, we fail-closed (empty = locked).
    if (!_isVaultUnlocked()) {
      _auditExportLog('EXPORT_AUDIT_BLOCKED_LOCKED', 'Audit export rejected â€” vault locked', true)
      sendResponse({ success: false, error: { code: 'LOCKED' as AuditExportErrorCode, message: 'Vault is locked' }, resultVersion: AUDIT_EXPORT_RESULT_VERSION })
      return true
    }

    // â”€â”€ Layer 4 + 5: HA gate + export (async for dynamic import) â”€â”€
    ;(async () => {
      try {
        let ha = true // fail-closed default
        try {
          const { isHAEnforced } = await import('./vault/autofill/haGuard')
          ha = isHAEnforced()
        } catch {
          // Cannot determine HA state â€” fail-closed: treat as HA active
        }

        // â”€â”€ Layer 4: HA gate â€” block entirely under HA (fail-closed) â”€â”€
        if (ha) {
          _auditExportLog('EXPORT_AUDIT_BLOCKED_HA', 'Audit export rejected â€” HA mode active', true)
          sendResponse({ success: false, error: { code: 'HA_BLOCKED' as AuditExportErrorCode, message: 'Export blocked by security policy' }, resultVersion: AUDIT_EXPORT_RESULT_VERSION })
          return
        }

        // â”€â”€ Layer 4b: Double-check VSBT (guard against async race) â”€â”€
        if (!_isVaultUnlocked()) {
          _auditExportLog('EXPORT_AUDIT_BLOCKED_LOCKED', 'Audit export rejected â€” vault locked (async recheck)', false)
          sendResponse({ success: false, error: { code: 'LOCKED' as AuditExportErrorCode, message: 'Vault is locked' }, resultVersion: AUDIT_EXPORT_RESULT_VERSION })
          return
        }

        // â”€â”€ Layer 5: Export logic â”€â”€
        const { exportAuditLogJsonl } = await import('./vault/autofill/hardening')
        const result = exportAuditLogJsonl()
        _auditExportLog('EXPORT_AUDIT_ALLOWED', 'Audit log exported', false)
        sendResponse({ success: true, jsonl: result.jsonl, truncated: result.truncated, resultVersion: AUDIT_EXPORT_RESULT_VERSION })
      } catch {
        sendResponse({ success: false, error: { code: 'INTERNAL_ERROR' as AuditExportErrorCode, message: 'Export failed' }, resultVersion: AUDIT_EXPORT_RESULT_VERSION })
      }
    })()
    return true // async
  }

  // Check desktop app status (for BackendConfigLightbox)
  if (msg.type === 'CHECK_DESKTOP_APP_STATUS') {
    (async () => {
      try {
        const response = await fetch(`${ELECTRON_BASE_URL}/api/orchestrator/status`, {
          method: 'GET',
          headers: _electronHeaders(),
          signal: AbortSignal.timeout(3000),
        });
        sendResponse({ running: true, status: response.status });
      } catch (e: any) {
        sendResponse({ running: false, error: e.message });
      }
    })();
    return true; // Keep channel open for async response
  }

  // â”€â”€ Typed Electron RPC (replaces ELECTRON_API_PROXY) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  //
  // SECURITY: No generic proxy.  Each RPC method maps to exactly one
  // hardcoded HTTP endpoint.  Payload is Zod-validated, sender is
  // checked (extension ID only), and the launch secret is injected
  // server-side â€” never exposed to the caller.
  //
  // See: src/rpc/electronRpc.ts for the full registry + schemas.
  //
  // Waits for launch secret before dispatching â€” same as AUTH_LOGIN.
  // Without this, the sidepanel/popup Command Chat can open before the
  // WebSocket handshake completes, causing 401 and "No models available".
  // â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  if (msg && msg.type === 'ELECTRON_RPC') {
    ;(async () => {
      await ensureLaunchSecret(10000)
      const approvalBlock = desktopApprovalBlock()
      if (approvalBlock) {
        sendResponse(approvalBlock)
        return
      }
      handleElectronRpc(
        msg as ElectronRpcRequest,
        sender,
        sendResponse,
        _launchSecret,
        ELECTRON_BASE_URL,
      )
    })()
    return true
  }

  // ===== AUTH HANDLERS =====
  
  // Handle SSO login request
  // New approach: Extension gets auth URL from Electron and opens it in a Chrome tab directly.
  // This avoids all Windows "App auswÃ¤hlen" / Smart App Control issues.
  if (msg && msg.type === 'AUTH_LOGIN') {
    (async () => {
      try {
        // â”€â”€ Step 0: Ensure launch secret is available â”€â”€
        // After a machine restart or service-worker restart the WebSocket
        // handshake may not have completed yet.  Without the secret every
        // HTTP request to Electron (except /api/health) returns 401.
        const hasSecret = await ensureLaunchSecret(10000);

        // Approval pending / denied / expired: answer with that state, not a sign-in error.
        const approvalBlock = desktopApprovalBlock();
        if (approvalBlock) {
          sendResponse(approvalBlock);
          return;
        }

        if (!hasSecret) {
          // Secret still missing â€“ check if Electron is at least alive
          // via the secret-exempt /api/health endpoint.
          // Retry up to 3 times (app may still be starting on Linux)
          let healthCheck: Response | null = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            healthCheck = await fetch(`${ELECTRON_BASE_URL}/api/health`, {
              method: 'GET',
              signal: AbortSignal.timeout(3000),
            }).catch(() => null);
            if (healthCheck?.ok) break;
            await new Promise(r => setTimeout(r, 500));
          }

          if (healthCheck && healthCheck.ok) {
            // Electron is running but the WebSocket handshake hasn't completed.
            sendResponse({ ok: false, error: 'Connecting to desktop app â€“ please try again in a few seconds.' });
          } else {
            sendResponse({ ok: false, electronNotRunning: true, error: 'Desktop app is not running.' });
          }
          return;
        }

        // â”€â”€ Step 0b: Authenticated health check â”€â”€
        // Use /api/health rather than /api/orchestrator/status so we don't
        // false-negative when the SQLite orchestrator service is still initializing.
        const healthCheck = await fetch(`${ELECTRON_BASE_URL}/api/health`, {
          method: 'GET',
          headers: _electronHeaders(),
          signal: AbortSignal.timeout(3000),
        }).catch(() => null);
        
        const electronReachable = healthCheck && healthCheck.ok;
        
        if (!electronReachable) {
          sendResponse({ ok: false, electronNotRunning: true, error: 'Desktop app is not running.' });
          return;
        }
        
        // Step 1: Get auth URL from Electron (Electron starts loopback server but does NOT open browser)
        const urlResponse = await electronFetch(`${ELECTRON_BASE_URL}/api/auth/login-url`, {
          method: 'POST',
          headers: _electronHeaders(),
        }, 10000);
        const urlData = await urlResponse.json();
        
        if (!urlData.ok || !urlData.authUrl) {
          console.error('[BG] Failed to get auth URL:', urlData.error);
          sendResponse({ ok: false, error: urlData.error || 'Failed to prepare SSO' });
          return;
        }
        
        // Step 2: Open the auth URL in a Chrome tab (this is 100% reliable - we ARE Chrome!)
        const authTab = await chrome.tabs.create({ url: urlData.authUrl, active: true });
        
        // Step 3: Wait for Electron to receive the callback (long-poll)
        const waitResponse = await electronFetch(`${ELECTRON_BASE_URL}/api/auth/login-wait`, {
          method: 'POST',
          headers: _electronHeaders(),
        }, 130000); // 130s = Electron's 120s LOGIN_TIMEOUT_MS + 10s buffer
        const waitData = await waitResponse.json();
        
        if (waitData.ok) {
          authStatusHttpCache = null
          // Store auth state including tier
          await chrome.storage.local.set({ 
            authLoggedIn: true,
            authTier: waitData.tier || 'free'
          });
          // Delay before closing the auth tab so the user can see the
          // "You're signed in" confirmation page.  Without this delay the
          // Electron dashboard window steals focus almost instantly and the
          // tab is removed before the confirmation page is ever visible.
          await new Promise(r => setTimeout(r, 3000));
          // Close the Keycloak auth tab if still open
          try {
            if (authTab.id) await chrome.tabs.remove(authTab.id);
          } catch (_) { /* tab may already be closed */ }
        }
        sendResponse({ ok: waitData.ok, error: waitData.error, tier: waitData.tier });
      } catch (e: any) {
        console.error('[BG] AUTH_LOGIN error:', e.message);
        sendResponse({ ok: false, error: e.message || 'Login failed' });
      }
    })();
    return true; // Keep channel open for async response
  }

  // Handle auth status check
  // Returns: { loggedIn, role?, displayName?, email?, initials? }
  if (msg && msg.type === 'AUTH_STATUS') {
    const forceRefresh = !!(msg as { forceRefresh?: boolean }).forceRefresh
    const now = Date.now()
    if (!forceRefresh && authStatusHttpCache) {
      const ttl = authStatusHttpCache.ok ? AUTH_STATUS_CACHE_OK_MS : AUTH_STATUS_CACHE_ERR_MS
      if (now - authStatusHttpCache.at < ttl) {
        if (DEBUG_AUTH_STATUS_LOG) {
        }
        const p = authStatusHttpCache.payload
        sendResponse({
          loggedIn: p.loggedIn,
          tier: p.tier ?? undefined,
          displayName: p.displayName ?? undefined,
          email: p.email ?? undefined,
          initials: p.initials ?? undefined,
          picture: p.picture ?? undefined,
        })
        return true
      }
    }

    if (DEBUG_AUTH_STATUS_LOG) console.log('[BG] AUTH_STATUS â†’ GET /api/auth/status' + (forceRefresh ? ' (force)' : ''))
    ;(async () => {
      try {
        // Ensure launch secret is available (may need WebSocket handshake)
        await ensureLaunchSecret(3000);

        const response = await electronFetch(`${ELECTRON_BASE_URL}/api/auth/status`, {
          method: 'GET',
          headers: _electronHeaders(),
        }, 5000);
        // A rejected request says nothing about the session; do not cache it as "logged out".
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (DEBUG_AUTH_STATUS_LOG) {
        }
        const payload: AuthStatusResponsePayload = {
          loggedIn: !!data.loggedIn,
          tier: data.tier ?? null,
          displayName: data.displayName ?? null,
          email: data.email ?? null,
          initials: data.initials ?? null,
          picture: data.picture ?? null,
        }
        authStatusHttpCache = { at: Date.now(), ok: true, payload }
        // Update stored state (including user info, tier, and picture for cached display)
        await chrome.storage.local.set({ 
          authLoggedIn: payload.loggedIn,
          authTier: payload.tier,
          authDisplayName: payload.displayName,
          authEmail: payload.email,
          authInitials: payload.initials,
          authPicture: payload.picture
        });
        sendResponse({ 
          loggedIn: payload.loggedIn,
          tier: payload.tier ?? undefined,
          displayName: payload.displayName ?? undefined,
          email: payload.email ?? undefined,
          initials: payload.initials ?? undefined,
          picture: payload.picture ?? undefined,
        });
      } catch (e: any) {
        if (DEBUG_AUTH_STATUS_LOG) console.log('[BG] AUTH_STATUS error (Electron not reachable):', e.message);
        const payload: AuthStatusResponsePayload = {
          loggedIn: false,
          tier: null,
          displayName: null,
          email: null,
          initials: null,
          picture: null,
        }
        authStatusHttpCache = { at: Date.now(), ok: false, payload }
        // FAIL-CLOSED: If we can't reach Electron, treat user as logged out.
        await chrome.storage.local.set({ 
          authLoggedIn: false,
          authTier: null
        });
        sendResponse({ 
          loggedIn: false,
          tier: null,
          displayName: null,
          email: null,
          initials: null,
          picture: null
        });
      }
    })();
    return true; // Keep channel open for async response
  }

  // Handle logout request
  // Clears session on backend and all cached auth state
  if (msg && msg.type === 'AUTH_LOGOUT') {
    authStatusHttpCache = null
    // Immediately clear VSBT (fail-closed: no stale session survives logout)
    _cacheVsbt(null)
    ;(async () => {
      // Clear all auth state immediately (fail-closed)
      const clearAuthState = async () => {
        await chrome.storage.local.set({ 
          authLoggedIn: false,
          authTier: null,
          authDisplayName: null,
          authEmail: null,
          authInitials: null,
          authPicture: null
        });
      };
      
      try {
        const response = await electronFetch(`${ELECTRON_BASE_URL}/api/auth/logout`, {
          method: 'POST',
          headers: _electronHeaders(),
        }, 10000);
        const data = await response.json();
        // Clear stored state
        await clearAuthState();
        sendResponse({ ok: data.ok, error: data.error });
      } catch (e: any) {
        console.error('[BG] AUTH_LOGOUT error:', e.message);
        // Clear stored state anyway (fail-closed)
        await clearAuthState();
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true; // Keep channel open for async response
  }

  // Handle "Open Optirando Home" - opens optirando.com if not already open (NO tab spam)
  // Used when extension popup/sidepanel is opened in logged-out state
  if (msg && msg.type === 'OPEN_WRDESK_HOME_IF_NEEDED') {
    (async () => {
      try {
        // Check if we've already opened optirando.com recently (debounce within 5 seconds)
        const storage = await chrome.storage.session.get(['wrdeskHomeOpenedAt']);
        const lastOpened = storage.wrdeskHomeOpenedAt as number | undefined;
        const now = Date.now();
        
        if (lastOpened && (now - lastOpened) < 5000) {
          sendResponse({ ok: true, action: 'debounced' });
          return;
        }
        
        // Query all tabs for existing optirando.com tab
        const existingTabs = await chrome.tabs.query({ url: 'https://optirando.com/*' });
        
        if (existingTabs.length > 0) {
          sendResponse({ ok: true, action: 'already_open', tabId: existingTabs[0].id });
          return;
        }
        
        // No existing tab - create one without stealing focus
        const newTab = await chrome.tabs.create({ 
          url: 'https://optirando.com',
          active: false  // Do NOT steal focus
        });
        
        // Mark that we opened optirando.com (for debouncing)
        await chrome.storage.session.set({ wrdeskHomeOpenedAt: now });
        
        sendResponse({ ok: true, action: 'created', tabId: newTab.id });
      } catch (e: any) {
        console.error('[BG] OPEN_WRDESK_HOME_IF_NEEDED error:', e.message);
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true; // Keep channel open for async response
  }

  // Handle "Create Account" - opens optirando.com
  if (msg && msg.type === 'OPEN_REGISTER_PAGE') {
    (async () => {
      try {
        // Check if optirando.com is already open
        const existingTabs = await chrome.tabs.query({ url: 'https://optirando.com/*' });
        if (existingTabs.length > 0 && existingTabs[0].id) {
          // Activate existing tab
          await chrome.tabs.update(existingTabs[0].id, { active: true });
        } else {
          // Open new tab
          await chrome.tabs.create({ url: 'https://optirando.com', active: true });
        }
        sendResponse({ ok: true });
      } catch (e: any) {
        console.error('[BG] OPEN_REGISTER_PAGE error:', e.message);
        chrome.tabs.create({ url: 'https://optirando.com', active: true });
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  // NOTE: The per-type SENDER_GATED_TYPES check was removed because the
  // universal sender gate at the top of this handler now rejects ALL
  // messages from foreign extensions before any dispatch occurs.

  if (msg && msg.type === 'SYNC_API_KEYS_TO_ELECTRON') {
    ;(async () => {
      try {
        const keys = msg.keys as Record<string, string> | undefined
        if (!keys || typeof keys !== 'object') {
          sendResponse({ ok: false, error: 'invalid keys' })
          return
        }
        const out = await syncApiKeysToElectron(keys)
        sendResponse(out)
      } catch (e: any) {
        console.error('[BG] SYNC_API_KEYS_TO_ELECTRON error:', e)
        sendResponse({ ok: false, error: e?.message ?? String(e) })
      }
    })()
    return true
  }

  // Check if this is a vault RPC message (has type: 'VAULT_RPC')
  if (msg && msg.type === 'VAULT_RPC') {

    // Handshake and vault RPCs: while approval applies, answer at once with the typed state
    // (otherwise the app ignores the request and the caller hits its timeout).
    const approvalBlock = desktopApprovalBlock()
    if (approvalBlock) {
      sendResponse(approvalBlock)
      return true
    }

    if (!ws || ws.readyState !== WebSocket.OPEN) {
      console.error('[BG] WebSocket not connected for vault RPC')
      sendResponse({ success: false, error: 'Not connected to Electron app' })
      return true
    }

    const VSBT_EXEMPT_RPC = new Set(['vault.create', 'vault.unlock', 'vault.getStatus'])
    const needsBinding = !VSBT_EXEMPT_RPC.has(msg.method)

    ;(async () => {
      try {
        // If the in-memory VSBT is missing (MV3 service worker restarted since unlock),
        // eagerly recover it from chrome.storage.session before deciding whether to bind.
        // The startup restore at module level is fire-and-forget; this ensures we don't
        // skip binding just because the async restore hasn't resolved yet.
        if (needsBinding && !_cachedVsbt && typeof chrome !== 'undefined' && chrome.storage?.session) {
          try {
            const stored = await chrome.storage.session.get(['_vsbt', '_vsbtAt'])
            if (stored?._vsbt) {
              const age = typeof stored._vsbtAt === 'number' ? Date.now() - stored._vsbtAt : Infinity
              if (age < VSBT_MAX_AGE_MS) {
                _cachedVsbt = stored._vsbt
                _vsbtCachedAt = stored._vsbtAt
              }
            }
          } catch { /* storage unavailable â€” fall through, bind will be skipped */ }
        }

        // If this RPC requires a bound session and we have a cached VSBT (from HTTP unlock),
        // bind the WebSocket connection first. The WebSocket is separate from HTTP, so
        // unlock via VAULT_HTTP_API does not auto-bind the WS connection.
        if (needsBinding && _cachedVsbt) {
          const bindId = `vault-bind-${Date.now()}-${Math.random().toString(36).slice(2)}`
          const VAULT_BIND_TIMEOUT_MS = 20_000
          const bindPromise = new Promise<void>((resolve, reject) => {
            if (!globalThis.vaultRpcCallbacks) globalThis.vaultRpcCallbacks = new Map()
            globalThis.vaultRpcCallbacks.set(bindId, (r: any) => {
              if (r?.success) resolve()
              else reject(new Error(r?.error || 'vault.bind failed'))
            })
          })
          ws.send(JSON.stringify({
            id: bindId,
            method: 'vault.bind',
            params: { vsbt: _cachedVsbt }
          }))
          await Promise.race([
            bindPromise,
            new Promise<void>((_, reject) =>
              setTimeout(
                () => reject(new Error(`vault.bind timed out after ${VAULT_BIND_TIMEOUT_MS}ms`)),
                VAULT_BIND_TIMEOUT_MS,
              ),
            ),
          ])
        }

        const rpcMessage = {
          id: msg.id,
          method: msg.method,
          params: msg.params || {}
        }
        // Register before ws.send so a fast Electron reply cannot fire before the callback is stored.
        if (!globalThis.vaultRpcCallbacks) globalThis.vaultRpcCallbacks = new Map()
        globalThis.vaultRpcCallbacks.set(msg.id, sendResponse)
        ws.send(JSON.stringify(rpcMessage))
      } catch (error: any) {
        console.error('[BG] Error in vault RPC flow:', error)
        sendResponse({ success: false, error: error.message })
      }
    })()
    return true
  }
  
  if (!msg || !msg.type) {
    try {
      sendResponse({ success: false, error: 'Invalid message: missing type' })
    } catch {
      /* channel closed */
    }
    return false
  }

  switch (msg.type) {
    case 'VAULT_HTTP_API': {
      // Relay vault HTTP API calls from content scripts (bypasses CSP)
      const { endpoint, body, vsbt } = msg

      // Resolve the effective VSBT: prefer the one sent by the content script,
      // fall back to the background-cached copy (survives content script reloads).
      const effectiveVsbt = vsbt || _cachedVsbt
      if (!vsbt && _cachedVsbt) {
      }

      const VAULT_API_URL = 'http://127.0.0.1:51248/api/vault'
      const fullUrl = `${VAULT_API_URL}${endpoint}`
      
      // Retry function with exponential backoff
      const retryFetch = async (url: string, options: RequestInit, retries = 3, delay = 500): Promise<Response> => {
        for (let i = 0; i < retries; i++) {
          try {
            const response = await fetch(url, options)
            // If successful, return immediately
            if (response.ok || i === retries - 1) {
              return response
            }
            // If not ok and not last retry, wait and retry
            if (i < retries - 1) {
              await new Promise(resolve => setTimeout(resolve, delay * Math.pow(2, i)))
            }
          } catch (error: any) {
            console.error(`[BG] Fetch attempt ${i + 1} failed:`, error.name, error.message)
            // Only retry network errors (TypeError, AbortError)
            if ((error.name === 'TypeError' || error.name === 'AbortError') && i < retries - 1) {
              await new Promise(resolve => setTimeout(resolve, delay * Math.pow(2, i)))
              continue
            }
            // For other errors or last retry, throw
            throw error
          }
        }
        throw new Error('Max retries exceeded')
      }
      
      // Determine HTTP method based on endpoint
      // Only /health uses GET, all others use POST
      const isGetRequest = endpoint === '/health'
      const method = isGetRequest ? 'GET' : 'POST'
      
      
      // Create abort controller for timeout
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 15000) // 15 second timeout
      
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (effectiveVsbt) {
        headers['X-Vault-Session'] = effectiveVsbt
      }
      if (_launchSecret) {
        headers['X-Launch-Secret'] = _launchSecret
      }

      const fetchOptions: RequestInit = {
        method,
        headers,
        signal: controller.signal,
      }
      
      if (body !== undefined && body !== null && method === 'POST') {
        fetchOptions.body = JSON.stringify(body)
      }
      
      // Wait for the launch secret like every other path to 127.0.0.1:51248: after a service-worker
      // restart it arrives with the WebSocket handshake, and a request without it is refused (401).
      ensureLaunchSecret(8000)
        .then(() => {
          if (_launchSecret) headers['X-Launch-Secret'] = _launchSecret
          return retryFetch(fullUrl, fetchOptions)
        })
        .then(response => {
          clearTimeout(timeoutId) // Clear timeout on successful response
          // Fail-closed: 401 means the session is no longer valid on the
          // Electron side.  Clear the VSBT immediately to prevent stale
          // session usage across the extension.
          if (response.status === 401) {
            _cacheVsbt(null)
          }
          if (!response.ok) {
            return response.text().then(text => {
              console.error('[BG] Vault API error response:', response.status, 'bodyLength=', text.length)
              throw new Error(`HTTP ${response.status}: ${text}`)
            })
          }
          return response.json()
        })
        .then(data => {

          // Cache VSBT from unlock/create responses so it survives content-script reloads
          if (data?.sessionToken) {
            _cacheVsbt(data.sessionToken)
          }
          // Clear VSBT cache when the vault is locked or deleted
          if (data?.success && (endpoint === '/lock' || endpoint === '/delete')) {
            _cacheVsbt(null)
          }

          // Check if sendResponse is still valid (service worker might have suspended)
          try {
            // Vault responses are never written to chrome.storage: they carry decrypted items,
            // session tokens and recovery keys.
            sendResponse(data)
          } catch (e: any) {
            console.error('[BG] Error sending response (service worker may have suspended):', e)
            // If sendResponse fails, try to notify via storage event
            chrome.storage.local.set({ 
              vault_last_error: { 
                error: 'Service worker suspended', 
                endpoint,
                timestamp: Date.now()
              }
            }).catch(() => {})
            // Try one more time
            try {
              sendResponse({ success: false, error: 'Service worker suspended - please retry', endpoint })
            } catch {}
          }
        })
        .catch(error => {
          clearTimeout(timeoutId) // Clear timeout on error
          console.error('[BG] Vault API fetch error after retries:', error)
          console.error('[BG] Error name:', error.name)
          console.error('[BG] Error message:', error.message)
          
          // Check if it's a network error
          if (error.name === 'TypeError' || error.message.includes('Failed to fetch') || error.name === 'AbortError') {
            console.error('[BG] Network error - server may not be running on port 51248')
            // Update connection state
            chrome.storage.local.set({ 
              vault_connection_state: { 
                connected: false, 
                last_error: error.message,
                timestamp: Date.now()
              }
            }).catch(() => {})
          }
          
          try {
            sendResponse({ 
              success: false, 
              error: error.name === 'AbortError' ? 'Request timeout - server may not be responding' : (error.message || String(error)),
              errorType: error.name,
              details: error.stack
            })
          } catch (e) {
            console.error('[BG] Error sending error response:', e)
            // Last resort: store in chrome.storage
            chrome.storage.local.set({ 
              vault_last_error: { 
                success: false,
                error: error.message || String(error),
                endpoint,
                timestamp: Date.now()
              }
            }).catch(() => {})
          }
        })
      
      return true // Keep channel open for async response
    }
    
    case 'CAPTURE_VISIBLE_TAB': {
      try {
        chrome.tabs.captureVisibleTab({ format: 'png' }, (dataUrl) => {
          try { sendResponse({ success: true, dataUrl }) } catch {}
        })
      } catch(e) { try { sendResponse({ success:false }) } catch {} }
      break
    }
    case 'ELECTRON_START_SELECTION': {
      try {
        console.log('[BG] ELECTRON_START_SELECTION received, WS readyState:', ws ? ws.readyState : 'no ws')
        const mergedOpts =
          typeof msg.options === 'object' && msg.options !== null ? { ...msg.options } : {}
        if (msg.createTrigger !== undefined) mergedOpts.createTrigger = msg.createTrigger
        if (msg.addCommand !== undefined) mergedOpts.addCommand = msg.addCommand
        if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
          console.log('[BG] Sending START_SELECTION over existing WS')
          const payload = {
            type: 'START_SELECTION',
            source: msg.source || 'browser',
            mode: msg.mode || 'area',
            options: mergedOpts,
          }
          try { ws.send(JSON.stringify(payload)) } catch {}
          try { sendResponse({ success: true }) } catch {}
        } else {
          console.warn('[BG] WS not OPEN â€” opening on-demand connection to ws://127.0.0.1:51247/')
          // Try to connect on-demand to 127.0.0.1:51247 and retry
          try {
            const url = 'ws://127.0.0.1:51247/'
            const temp = new WebSocket(url)
            temp.addEventListener('open', () => {
              console.log('[BG] On-demand WS opened â€” sending START_SELECTION')
              try { ws = temp as any } catch {}
              try {
                ws?.send(
                  JSON.stringify({
                    type: 'START_SELECTION',
                    source: msg.source || 'browser',
                    mode: msg.mode || 'area',
                    options: mergedOpts,
                  }),
                )
              } catch {}
              try { sendResponse({ success: true }) } catch {}
            })
            temp.addEventListener('error', (e) => {
              console.error('[BG] On-demand WS error:', e)
              try { sendResponse({ success:false, error:'WS not connected' }) } catch {}
            })
          } catch { try { sendResponse({ success:false, error:'WS not connected' }) } catch {} }
        }
      } catch { try { sendResponse({ success:false }) } catch {} }
      break
    }
    case 'ELECTRON_CANCEL_SELECTION': {
      try {
        if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
          const payload = { type: 'CANCEL_SELECTION', source: msg.source || 'browser' }
          try { ws.send(JSON.stringify(payload)) } catch {}
          try { sendResponse({ success: true }) } catch {}
        } else {
          try { sendResponse({ success: false, error: 'WS not connected' }) } catch {}
        }
      } catch { try { sendResponse({ success:false }) } catch {} }
      break
    }
    case 'ELECTRON_OPEN_ANALYSIS_DASHBOARD': {
      // Open the Electron Analysis Dashboard window
      (async () => {
        try {
          const themePayload: Record<string, unknown> = { type: 'OPEN_ANALYSIS_DASHBOARD' }
          if (msg.theme && ['standard', 'dark', 'pro'].includes(msg.theme)) themePayload.theme = msg.theme

          // 1) Prefer HTTP when we have X-Launch-Secret â€” Electron main sometimes does not
          //    run the WebSocket on('message') path even when the socket is OPEN; HTTP
          //    calls openDashboardWindow() directly and is reliable.
          if (_launchSecret) {
            try {
              const resp = await fetch(`${ELECTRON_BASE_URL}/api/dashboard/open`, {
                method: 'POST',
                headers: { ..._electronHeaders(), 'Content-Type': 'application/json' },
                body: '{}',
                signal: AbortSignal.timeout(8000),
              })
              if (resp.ok) {
                if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
                  try { ws.send(JSON.stringify(themePayload)) } catch {}
                }
                try { sendResponse({ success: true }) } catch {}
                return
              }
            } catch {
              // fall through to WebSocket / launch paths
            }
          }

          // 2) WebSocket path (when connected and HTTP was not available or failed)
          if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(themePayload)) } catch {}
            await new Promise((r) => setTimeout(r, 2000))
            if (_launchSecret) {
              try {
                const resp = await fetch(`${ELECTRON_BASE_URL}/api/dashboard/open`, {
                  method: 'POST',
                  headers: { ..._electronHeaders(), 'Content-Type': 'application/json' },
                  body: '{}',
                  signal: AbortSignal.timeout(8000),
                })
                if (resp.ok) {
                  try { sendResponse({ success: true }) } catch {}
                  return
                }
              } catch {
                /* fall through */
              }
            }
            try { sendResponse({ success: true }) } catch {}
            return
          }

          // 3) On-demand WebSocket + launch
          const url = 'ws://127.0.0.1:51247/'
          const temp = new WebSocket(url)

          const timeout = setTimeout(() => {
            temp.close()
            checkAndLaunchElectronApp(sendResponse, msg.theme)
          }, 2000)

          temp.addEventListener('open', () => {
            clearTimeout(timeout)
            try { ws = temp as any } catch {}
            const payload: Record<string, unknown> = { type: 'OPEN_ANALYSIS_DASHBOARD' }
            if (msg.theme && ['standard', 'dark', 'pro'].includes(msg.theme)) payload.theme = msg.theme
            try { ws?.send(JSON.stringify(payload)) } catch {}
            try { sendResponse({ success: true }) } catch {}
          })

          temp.addEventListener('error', () => {
            clearTimeout(timeout)
            checkAndLaunchElectronApp(sendResponse, msg.theme)
          })
        } catch (err) {
          checkAndLaunchElectronApp(sendResponse, msg.theme)
        }
      })()
      return true // Indicate async response
    }
    case 'ELECTRON_SAVE_TRIGGER': {
      const payload: Record<string, unknown> = {
        type: 'SAVE_TRIGGER',
        name: msg.name,
        mode: msg.mode,
        rect: msg.rect,
        displayId: msg.displayId,
        imageUrl: msg.imageUrl,
        videoUrl: msg.videoUrl,
      }
      if (typeof msg.command === 'string' && msg.command.trim().length > 0) {
        payload.command = msg.command.trim()
      }
      ;(async () => {
        try {
          if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(payload)) } catch {}
            try { sendResponse({ success: true }) } catch {}
            return
          }
          await ensureLaunchSecret(8000)
          const r = await fetch(`${ELECTRON_BASE_URL}/api/lmgtfy/save-trigger`, {
            method: 'POST',
            headers: _electronHeaders(),
            body: JSON.stringify({
              name: msg.name,
              mode: msg.mode,
              rect: msg.rect,
              displayId: msg.displayId,
              command: typeof msg.command === 'string' ? msg.command.trim() : undefined,
            }),
          })
          if (r.ok) {
            try { sendResponse({ success: true }) } catch {}
          } else {
            try { sendResponse({ success: false, error: `HTTP ${r.status}` }) } catch {}
          }
        } catch {
          try { sendResponse({ success: false, error: 'save-trigger failed' }) } catch {}
        }
      })()
      return true
    }
    case 'EXTENSION_SAVE_TRIGGER': {
      const payload: Record<string, unknown> = {
        type: 'SAVE_TRIGGER',
        name: msg.name,
        mode: msg.mode,
        rect: msg.rect,
        displayId: undefined,
        imageUrl: msg.imageUrl,
        videoUrl: msg.videoUrl,
      }
      if (typeof msg.command === 'string' && msg.command.trim().length > 0) {
        payload.command = msg.command.trim()
      }
      ;(async () => {
        try {
          if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(payload)) } catch {}
            try { sendResponse({ success: true }) } catch {}
            return
          }
          await ensureLaunchSecret(8000)
          const r = await fetch(`${ELECTRON_BASE_URL}/api/lmgtfy/save-trigger`, {
            method: 'POST',
            headers: _electronHeaders(),
            body: JSON.stringify({
              name: msg.name,
              mode: msg.mode,
              rect: msg.rect,
              command: typeof msg.command === 'string' ? msg.command.trim() : undefined,
            }),
          })
          if (r.ok) {
            try { sendResponse({ success: true }) } catch {}
          } else {
            try { sendResponse({ success: false, error: `HTTP ${r.status}` }) } catch {}
          }
        } catch {
          try { sendResponse({ success: false, error: 'save-trigger failed' }) } catch {}
        }
      })()
      return true
    }
    case 'ELECTRON_EXECUTE_TRIGGER': {
      const targetSurface =
        msg.targetSurface === 'popup' || msg.targetSurface === 'dashboard' || msg.targetSurface === 'sidepanel'
          ? msg.targetSurface
          : 'sidepanel'
      ;(async () => {
        try {
          // Always use HTTP for ELECTRON_EXECUTE_TRIGGER â€” the HTTP path writes the
          // dataUrl to chrome.storage (storage-fallback), which is the only reliable
          // delivery to the popup/sidepanel. WS is fire-and-forget with no storage write.
          await ensureLaunchSecret(8000)
          const r = await fetch(`${ELECTRON_BASE_URL}/api/lmgtfy/execute-trigger`, {
            method: 'POST',
            headers: _electronHeaders(),
            body: JSON.stringify({ trigger: msg.trigger, targetSurface }),
          })
          if (r.ok) {
            // When no WebSocket client is connected, Electron returns the capture in JSON so WR Chat popup/sidepanel still receive ELECTRON_SELECTION_RESULT.
            try {
              const j = (await r.json()) as {
                ok?: boolean
                dataUrl?: string
                promptContext?: string
                kind?: string
              }
              if (typeof j.dataUrl === 'string' && j.dataUrl.length > 0) {
                // Compress large screenshots before writing to chrome.storage to avoid quota errors.
                let storageDataUrl = j.dataUrl
                try {
                  const compressed = await compressDataUrlForStorage(j.dataUrl, 1280)
                  if (compressed) storageDataUrl = compressed
                } catch {
                  /* compression failed â€” store original, may hit quota */
                }
                const selectionPayload = {
                  type: 'ELECTRON_SELECTION_RESULT' as const,
                  kind: j.kind || 'image',
                  dataUrl: j.dataUrl,        // full-res for runtime sendMessage (same process, no quota)
                  promptContext: j.promptContext,
                  ts: Date.now(),            // TTL field â€” consumers reject entries older than 30 s
                }
                try {
                  chrome.runtime.sendMessage(selectionPayload)
                } catch {
                  /* no listener */
                }
                // ALWAYS write to storage as fallback â€” not only when sendMessage might fail.
                // Use the compressed dataUrl to stay within chrome.storage quota limits.
                const storagePayload = { ...selectionPayload, dataUrl: storageDataUrl }
                try {
                  await chrome.storage.local.set({
                    'optimando-wrchat-selection-fallback': storagePayload,
                  })
                } catch {
                  /* quota exceeded even after compression â€” runtime sendMessage is the only path */
                  console.warn('[BG] execute-trigger: storage write failed (quota), relying on sendMessage only')
                }
              }
            } catch {
              /* non-JSON or empty body */
            }
            try { sendResponse({ success: true }) } catch {}
          } else {
            try { sendResponse({ success: false, error: `HTTP ${r.status}` }) } catch {}
          }
        } catch {
          try { sendResponse({ success: false, error: 'execute-trigger failed' }) } catch {}
        }
      })()
      return true
    }
    case 'REQUEST_START_SELECTION_POPUP': {
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          const tabId = tabs[0]?.id
          const winId = tabs[0]?.windowId
          if (!tabId) { try { sendResponse({ success:false }) } catch {}; return }
          try { if (typeof winId === 'number') chrome.windows.update(winId, { focused: true }) } catch {}
          try { chrome.tabs.highlight({ tabs: tabs[0].index }, () => {}) } catch {}
          setTimeout(() => {
            try { chrome.tabs.sendMessage(tabId, { type: 'OG_BEGIN_SELECTION_FOR_POPUP' }, ()=>{ try { sendResponse({ success:true }) } catch {} }) } catch { try { sendResponse({ success:false }) } catch {} }
          }, 50)
        })
      } catch { try { sendResponse({ success:false }) } catch {} }
      break
    }
    case 'TEST_CONNECTION':
      connectToWebSocketServer();
      sendResponse({ success: true, message: 'Verbindung wird getestet' });
      break;

    case 'CONNECT':
      connectToWebSocketServer();
      sendResponse({ success: true, message: 'Verbindung wird hergestellt' });
      break;

    case 'DISCONNECT':
      if (ws) {
        ws.close();
        ws = null;
      }
      sendResponse({ success: true, message: 'Verbindung getrennt' });
      break;

    case 'GET_STATUS':
      const status = {
        isConnected: ws && ws.readyState === WebSocket.OPEN,
        readyState: ws ? ws.readyState : null
      };
      
      sendResponse({ success: true, data: status });
      chrome.runtime.sendMessage({ type: 'STATUS_UPDATE', data: status });
      break;

    case 'LAUNCH_ELECTRON_APP': {
      // Launch Electron app - try multiple approaches with improved feedback
      (async () => {
        try {
          // First check if already running
          if (await isElectronRunning()) {
            connectToWebSocketServer();
            sendResponse({ success: true });
            return;
          }
          
          // Try the improved multi-method launcher
          const launched = await launchElectronAppDirect();
          
          if (launched) {
            setTimeout(() => {
              connectToWebSocketServer();
              setTimeout(() => {
                const newStatus = {
                  isConnected: ws && ws.readyState === WebSocket.OPEN,
                  readyState: ws ? ws.readyState : null
                };
                chrome.runtime.sendMessage({ type: 'STATUS_UPDATE', data: newStatus });
              }, 1500);
            }, 500);
            sendResponse({ success: true });
            return;
          }
          
          // All launch methods failed - show manual instructions immediately
          
          // Show a clickable notification with clear instructions
          chrome.notifications.create('wrdesk-launch-help', {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icon-128.png'),
            title: 'Optirando Dashboard',
            message: 'Please start "Optirando" from the Start Menu or desktop shortcut, then click Retry Connection.',
            priority: 2,
            requireInteraction: true
          });
          
          // Always show manual instructions when launch fails
          sendResponse({ 
            success: false, 
            error: 'Please start "Optirando" from the Start Menu or desktop shortcut.',
            showManualInstructions: true
          });
        } catch (err) {
          console.error('[BG] Failed to launch Electron:', err);
          sendResponse({ 
            success: false, 
            error: 'Please start the Optirando Dashboard manually from the Start Menu.',
            showManualInstructions: true
          });
        }
      })();
      return true; // Keep channel open for async response
    }

    // ===== MAILGUARD MESSAGE HANDLERS =====
    case 'MAILGUARD_ACTIVATE': {
      
      // Store state for auto-restore after reconnection
      mailGuardShouldBeActive = true;
      lastMailGuardWindowInfo = msg.windowInfo;
      lastMailGuardTheme = msg.theme || 'default';
      
      // Track which tab has MailGuard active (for hide/show on tab switch)
      mailGuardActiveTabId = sender.tab?.id ?? null;
      
      if (!WS_ENABLED) {
        try { sendResponse({ success: false, error: 'WebSocket disabled' }) } catch {}
        break
      }
      
      // Use robust connection with retries
      ensureConnection(5).then((connected) => {
        if (connected && ws && ws.readyState === WebSocket.OPEN) {
          try { 
            ws.send(JSON.stringify({ 
              type: 'MAILGUARD_ACTIVATE', 
              windowInfo: msg.windowInfo, 
              theme: msg.theme || 'default' 
            })) 
            try { sendResponse({ success: true }) } catch {}
          } catch (e) {
            console.error('[BG] ðŸ›¡ï¸ Error sending MAILGUARD_ACTIVATE:', e)
            try { sendResponse({ success: false, error: 'Failed to send message' }) } catch {}
          }
        } else {
          try { 
            sendResponse({ 
              success: false, 
              error: 'Could not connect to Optirando™. Make sure the Electron app is running.' 
            }) 
          } catch {}
        }
      })
      
      return true // Keep channel open for async response
    }
    
    case 'MAILGUARD_DEACTIVATE': {
      // Clear the stored state so it doesn't auto-restore
      mailGuardShouldBeActive = false;
      lastMailGuardWindowInfo = null;
      mailGuardActiveTabId = null;  // Clear active tab tracking
      
      if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_DEACTIVATE' })) } catch {}
        try { sendResponse({ success: true }) } catch {}
      } else {
        try { sendResponse({ success: false, error: 'Electron not connected' }) } catch {}
      }
      break
    }
    
    case 'MAILGUARD_UPDATE_ROWS': {
      // Content script sends email row positions to forward to Electron
      if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_UPDATE_ROWS', rows: msg.rows, provider: msg.provider || 'gmail' })) } catch {}
      }
      break
    }
    
    case 'MAILGUARD_CHECK_STATUS': {
      // Content script wants to verify overlay is still active
      if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_STATUS' })) } catch {}
        try { sendResponse({ connected: true }) } catch {}
      } else {
        // WebSocket not connected - overlay might have disappeared
        try { sendResponse({ connected: false }) } catch {}
      }
      break
    }
    
    case 'MAILGUARD_UPDATE_BOUNDS': {
      // Content script sends email list container bounds to forward to Electron
      // This is used to position the overlay only over the email list area (not sidebar)
      if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_UPDATE_BOUNDS', bounds: msg.bounds })) } catch {}
      }
      break
    }
    
    case 'MAILGUARD_WINDOW_POSITION': {
      // Content script sends browser window position updates for overlay anchoring
      // This keeps the overlay locked to the browser window when it moves
      if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_WINDOW_POSITION', windowInfo: msg.windowInfo })) } catch {}
      }
      break
    }
    
    case 'MAILGUARD_HIDE_FOR_LIGHTBOX': {
      // Hide overlay when a lightbox is opened from sidepanel
      // Click blocking remains active in the content script
      if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_HIDE' })) } catch {}
      }
      break
    }
    
    case 'MAILGUARD_SHOW_AFTER_LIGHTBOX': {
      // Show overlay after lightbox is closed
      if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_SHOW' })) } catch {}
      }
      break
    }
    
    case 'MAILGUARD_EMAIL_CONTENT': {
      // Content script sends sanitized email content to forward to Electron
      if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_EMAIL_CONTENT', email: msg.email })) } catch {}
      }
      break
    }
    
    case 'MAILGUARD_STATUS': {
      // Check if MailGuard is active
      if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_STATUS' })) } catch {}
        try { sendResponse({ success: true }) } catch {}
      } else {
        try { sendResponse({ success: false, active: false }) } catch {}
      }
      break
    }
    
    case 'MAILGUARD_CLOSE_LIGHTBOX': {
      // Forward close lightbox command to Electron
      if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'MAILGUARD_CLOSE_LIGHTBOX' })) } catch {}
      }
      break
    }
    
    // ===== EMAIL GATEWAY MESSAGE HANDLERS (using HTTP API with auto-start) =====
    // ===== EMAIL GATEWAY MESSAGE HANDLERS (using robust HTTP client) =====
    case 'EMAIL_LIST_ACCOUNTS': {
      
      electronRequest('/api/email/accounts')
        .then(result => {
          if (result.ok) {
            sendResponse({
              ok: true,
              data: result.data,
              ...(result.persistence !== undefined ? { persistence: result.persistence } : {}),
            })
          } else {
            sendResponse({ ok: false, error: result.error, errorCode: result.errorCode })
          }
        })
      
      return true // Keep channel open for async response
    }
    
    case 'EMAIL_CONNECT_GMAIL': {
      
      // Use OAuth-specific request with health check
      electronOAuthRequest('/api/email/accounts/connect/gmail', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: msg.displayName || 'Gmail Account',
          ...(typeof msg.syncWindowDays === 'number' && Number.isInteger(msg.syncWindowDays) && msg.syncWindowDays >= 0
            ? { syncWindowDays: msg.syncWindowDays }
            : {}),
          ...(msg.gmailOAuthCredentialSource === 'builtin_public' ||
          msg.gmailOAuthCredentialSource === 'developer_saved'
            ? { gmailOAuthCredentialSource: msg.gmailOAuthCredentialSource }
            : {}),
        })
      })
        .then(result => {
          if (result.ok) {
            sendResponse({ ok: true, data: result.data })
          } else {
            sendResponse({
              ok: false,
              error: result.error,
              errorCode: result.errorCode,
              ...(result.debug != null ? { debug: result.debug } : {}),
              ...(result.data != null ? { data: result.data } : {}),
              ...(result.needsReconnect === true ? { needsReconnect: true } : {}),
            })
          }
        })
      
      return true // Keep channel open for async response
    }
    
    case 'EMAIL_CONNECT_OUTLOOK': {
      
      // Use OAuth-specific request with health check
      electronOAuthRequest('/api/email/accounts/connect/outlook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: msg.displayName || 'Outlook Account',
          ...(typeof msg.syncWindowDays === 'number' && Number.isInteger(msg.syncWindowDays) && msg.syncWindowDays >= 0
            ? { syncWindowDays: msg.syncWindowDays }
            : {}),
        })
      })
        .then(result => {
          if (result.ok) {
            sendResponse({ ok: true, data: result.data })
          } else {
            sendResponse({
              ok: false,
              error: result.error,
              errorCode: result.errorCode,
              ...(result.debug != null ? { debug: result.debug } : {}),
              ...(result.data != null ? { data: result.data } : {}),
              ...(result.needsReconnect === true ? { needsReconnect: true } : {}),
            })
          }
        })
      
      return true // Keep channel open for async response
    }

    case 'EMAIL_CONNECT_ZOHO': {
      electronOAuthRequest('/api/email/accounts/connect/zoho', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: msg.displayName || 'Zoho Mail',
          ...(typeof msg.syncWindowDays === 'number' && Number.isInteger(msg.syncWindowDays) && msg.syncWindowDays >= 0
            ? { syncWindowDays: msg.syncWindowDays }
            : {}),
        }),
      })
        .then((result) => {
          if (result.ok) {
            sendResponse({ ok: true, data: result.data })
          } else {
            sendResponse({
              ok: false,
              error: result.error,
              errorCode: result.errorCode,
              ...(result.debug != null ? { debug: result.debug } : {}),
              ...(result.data != null ? { data: result.data } : {}),
              ...(result.needsReconnect === true ? { needsReconnect: true } : {}),
            })
          }
        })
      return true
    }
    
    case 'EMAIL_CONNECT_IMAP': {
      
      electronRequest('/api/email/accounts/connect/imap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: msg.displayName,
          email: msg.email,
          host: msg.host,
          port: msg.port,
          username: msg.username,
          password: msg.password,
          security: msg.security
        })
      })
        .then(result => {
          if (result.ok) {
            sendResponse(result.data)
          } else {
            sendResponse({ ok: false, error: result.error, errorCode: result.errorCode })
          }
        })
      
      return true // Keep channel open for async response
    }

    case 'EMAIL_CONNECT_CUSTOM_MAILBOX': {
      electronRequest('/api/email/accounts/connect/custom-mailbox', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: msg.displayName,
          email: msg.email,
          imapHost: msg.imapHost,
          imapPort: msg.imapPort,
          imapSecurity: msg.imapSecurity,
          imapUsername: msg.imapUsername,
          imapPassword: msg.imapPassword,
          smtpHost: msg.smtpHost,
          smtpPort: msg.smtpPort,
          smtpSecurity: msg.smtpSecurity,
          smtpUseSameCredentials: msg.smtpUseSameCredentials,
          smtpUsername: msg.smtpUsername,
          smtpPassword: msg.smtpPassword,
          ...(typeof msg.syncWindowDays === 'number' && Number.isInteger(msg.syncWindowDays) && msg.syncWindowDays >= 0
            ? { syncWindowDays: msg.syncWindowDays }
            : {}),
        })
      })
        .then(result => {
          if (result.ok) {
            sendResponse(result.data)
          } else {
            sendResponse({ ok: false, error: result.error, errorCode: result.errorCode })
          }
        })
      return true
    }
    
    case 'EMAIL_DELETE_ACCOUNT': {
      
      electronRequest(`/api/email/accounts/${msg.accountId}`, {
        method: 'DELETE'
      })
        .then(result => {
          if (result.ok) {
            sendResponse(result.data)
          } else {
            sendResponse({ ok: false, error: result.error, errorCode: result.errorCode })
          }
        })
      
      return true // Keep channel open for async response
    }

    case 'EMAIL_SET_PROCESSING_PAUSED': {
      const accountId = typeof msg.accountId === 'string' ? msg.accountId : ''
      const paused = msg.paused
      if (!accountId || typeof paused !== 'boolean') {
        sendResponse({ ok: false, error: 'accountId and paused (boolean) required' })
        return false
      }
      electronRequest(`/api/email/accounts/${encodeURIComponent(accountId)}/processing-pause`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused }),
      })
        .then((result) => {
          if (result.ok && result.data) {
            sendResponse(result.data)
          } else {
            sendResponse({ ok: false, error: result.error, errorCode: result.errorCode })
          }
        })
        .catch((err) => {
          console.error('[BG] EMAIL_SET_PROCESSING_PAUSED error:', err)
          sendResponse({ ok: false, error: String(err?.message ?? err) })
        })
      return true
    }
    
    case 'EMAIL_SEND': {
      
      electronRequest('/api/email/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: msg.accountId,
          to: msg.to,
          subject: msg.subject || '(No subject)',
          bodyText: msg.bodyText || '',
          attachments: msg.attachments || []
        })
      })
        .then(result => {
          if (result.ok) {
            sendResponse({ ok: true, data: result.data })
          } else {
            sendResponse({ ok: false, error: result.error, errorCode: result.errorCode })
          }
        })
      
      return true
    }
    
    case 'BEAP_GENERATE_DRAFT': {
      electronRequest('/api/llm/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [{ role: 'user', content: msg.prompt || '' }]
        })
      })
        .then(result => {
          if (result.ok && result.data?.content != null) {
            sendResponse({
              ok: true,
              data: {
                content: result.data.content,
                ...(result.data.provenance ? { provenance: result.data.provenance } : {}),
              },
            })
          } else {
            sendResponse({ ok: false, error: result.error || 'Draft generation failed' })
          }
        })
        .catch(err => {
          sendResponse({ ok: false, error: err?.message || 'Draft generation failed' })
        })
      return true
    }

    case 'ART50_LOG_EDITORIAL': {
      electronRequest('/api/art50/editorial-responsibility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provenance: msg.provenance }),
      })
        .then(result => {
          if (result.ok) sendResponse({ ok: true, provenance: result.provenance ?? result.data?.provenance })
          else sendResponse({ ok: false, error: result.error || 'editorial_log_failed' })
        })
        .catch(err => {
          sendResponse({ ok: false, error: err?.message || 'editorial_log_failed' })
        })
      return true
    }
    
    case 'EMAIL_SEND_BEAP': {
      
      electronRequest('/api/email/send-beap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: msg.to,
          subject: msg.subject || 'BEAPâ„¢ Secure Message',
          body: msg.body || '',
          attachments: msg.attachments || []
        })
      })
        .then(result => {
          if (result.ok) {
            sendResponse({ ok: true, data: result.data })
          } else {
            sendResponse({ ok: false, error: result.error, errorCode: result.errorCode })
          }
        })
        .catch(err => {
          console.error('[BG] EMAIL_SEND_BEAP error:', err)
          sendResponse({ ok: false, error: err?.message || 'Failed to send email' })
        })
      
      return true
    }
    
    case 'EMAIL_CHECK_GMAIL_CREDENTIALS': {
      
      electronRequest('/api/email/credentials/gmail')
        .then(result => {
          sendResponse(result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error })
        })
      
      return true
    }
    
    case 'EMAIL_SAVE_GMAIL_CREDENTIALS': {
      
      electronRequest('/api/email/credentials/gmail', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: msg.clientId, clientSecret: msg.clientSecret, storeInVault: msg.storeInVault !== false })
      })
        .then(result => {
          sendResponse(
            result.ok
              ? { ok: true, savedToVault: (result as { savedToVault?: boolean }).savedToVault }
              : { ok: false, error: result.error },
          )
        })
      
      return true
    }
    
    case 'EMAIL_SAVE_BUILTIN_GOOGLE_OAUTH_SUPPLEMENT': {
      electronRequest('/api/email/credentials/gmail/builtin-supplement', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientSecret: msg.clientSecret }),
      })
        .then((result) => {
          sendResponse(result.ok ? { ok: true } : { ok: false, error: result.error })
        })
        .catch((err) => {
          console.error('[BG] EMAIL_SAVE_BUILTIN_GOOGLE_OAUTH_SUPPLEMENT error:', err)
          sendResponse({ ok: false, error: err?.message || 'Failed to save supplement' })
        })
      return true
    }

    case 'EMAIL_CHECK_OUTLOOK_CREDENTIALS': {
      
      electronRequest('/api/email/credentials/outlook')
        .then(result => {
          sendResponse(result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error })
        })
      
      return true
    }
    
    case 'EMAIL_SAVE_OUTLOOK_CREDENTIALS': {
      
      electronRequest('/api/email/credentials/outlook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: msg.clientId, clientSecret: msg.clientSecret, tenantId: msg.tenantId, storeInVault: msg.storeInVault !== false })
      })
        .then(result => {
          sendResponse(
            result.ok
              ? { ok: true, savedToVault: (result as { savedToVault?: boolean }).savedToVault }
              : { ok: false, error: result.error },
          )
        })
      
      return true
    }

    case 'EMAIL_CHECK_ZOHO_CREDENTIALS': {
      electronRequest('/api/email/credentials/zoho')
        .then((result) => {
          sendResponse(result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error })
        })
      return true
    }

    case 'EMAIL_SAVE_ZOHO_CREDENTIALS': {
      electronRequest('/api/email/credentials/zoho', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: msg.clientId,
          clientSecret: msg.clientSecret,
          datacenter: msg.datacenter === 'eu' ? 'eu' : 'com',
          storeInVault: msg.storeInVault !== false,
        }),
      })
        .then((result) => {
          sendResponse(
            result.ok
              ? { ok: true, savedToVault: (result as { savedToVault?: boolean }).savedToVault }
              : { ok: false, error: result.error },
          )
        })
      return true
    }
    
    case 'EMAIL_GET_PRESETS': {
      
      fetch('http://127.0.0.1:51248/api/email/presets', { headers: _electronHeaders() })
        .then(res => res.json())
        .then(data => {
          sendResponse(data)
        })
        .catch(err => {
          console.error('[BG] ðŸ“§ IMAP presets error:', err)
          sendResponse({ ok: false, error: err.message || 'Failed to fetch presets' })
        })
      
      return true // Keep channel open for async response
    }
    
    case 'EMAIL_GET_MESSAGE': {
      
      fetch(`http://127.0.0.1:51248/api/email/accounts/${msg.accountId}/messages/${msg.messageId}`, { headers: _electronHeaders() })
        .then(res => res.json())
        .then(data => {
          sendResponse(data)
        })
        .catch(err => {
          console.error('[BG] ðŸ“§ Get message error:', err)
          sendResponse({ ok: false, error: err.message || 'Failed to fetch message' })
        })
      
      return true // Keep channel open for async response
    }
    
    case 'EMAIL_LIST_MESSAGES': {
      
      const params = new URLSearchParams()
      if (msg.folder) params.append('folder', msg.folder)
      if (msg.limit) params.append('limit', String(msg.limit))
      if (msg.from) params.append('from', msg.from)
      if (msg.subject) params.append('subject', msg.subject)
      
      fetch(`http://127.0.0.1:51248/api/email/accounts/${msg.accountId}/messages?${params}`, { headers: _electronHeaders() })
        .then(res => res.json())
        .then(data => {
          sendResponse(data)
        })
        .catch(err => {
          console.error('[BG] ðŸ“§ List messages error:', err)
          sendResponse({ ok: false, error: err.message || 'Failed to list messages' })
        })
      
      return true // Keep channel open for async response
    }

    case 'DISPLAY_GRIDS_OPENED': {
      // Display grids were opened - minimize sidepanel (only on display grid tabs, not master tabs)
      if (sender.tab?.id && sender.tab?.url) {
        const tabId = sender.tab.id;
        
        // Check if this is a master tab (has hybrid_master_id in URL)
        try {
          const url = new URL(sender.tab.url);
          const hybridMasterId = url.searchParams.get('hybrid_master_id');
          
          if (hybridMasterId !== null) {
            // This is a master tab - DO NOT disable sidepanel
            try { sendResponse({ success: true, isMasterTab: true }) } catch {}
            break;
          }
        } catch (e) {
          console.error('Error checking if tab is master tab:', e);
        }
        
        // This is a display grid tab - just track it (sidepanel controls its own width now)
        tabDisplayGridsActive.set(tabId, true);
      }
      try { sendResponse({ success: true }) } catch {}
      break;
    }
    case 'DISPLAY_GRIDS_CLOSED': {
      // Display grids were closed - sidepanel will auto-adjust width
      if (sender.tab?.id) {
        const tabId = sender.tab.id;
        tabDisplayGridsActive.set(tabId, false);
      }
      try { sendResponse({ success: true }) } catch {}
      break;
    }
    case 'DELETE_DISPLAY_GRID_AGENT_BOX': {
      // Delete agent box from display grid - remove from SQLite database
      const { sessionKey, identifier } = msg;
      
      if (!sessionKey || !identifier) {
        console.error('âŒ BG: Missing sessionKey or identifier');
        try { sendResponse({ success: false, error: 'Missing sessionKey or identifier' }) } catch {}
        break;
      }
      
      // Use HTTP API to get session from SQLite
      fetch(`http://127.0.0.1:51248/api/orchestrator/get?key=${encodeURIComponent(sessionKey)}`, { headers: _electronHeaders() })
        .then(response => {
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`)
          }
          return response.json()
        })
        .then((result: any) => {
          const session = result.data || {}
          
          if (session.agentBoxes && Array.isArray(session.agentBoxes)) {
            const beforeCount = session.agentBoxes.length;
            session.agentBoxes = session.agentBoxes.filter((box: any) => box.identifier !== identifier);
            const afterCount = session.agentBoxes.length;
            
            
            // Save back to SQLite
            return fetch('http://127.0.0.1:51248/api/orchestrator/set', {
              method: 'POST',
              headers: _electronHeaders(),
              body: JSON.stringify({ key: sessionKey, value: session })
            })
          } else {
            console.warn('âš ï¸ BG: No agentBoxes array in session');
            throw new Error('No agentBoxes in session')
          }
        })
        .then(response => {
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`)
          }
          return response.json()
        })
        .then(() => {
          try { sendResponse({ success: true }) } catch {}
        })
        .catch(error => {
          console.error('âŒ BG: Error deleting from SQLite:', error);
          try { sendResponse({ success: false, error: String(error) }) } catch {}
        })
      
      return true; // Keep channel open for async response
    }
    
    case 'DELETE_AGENT_BOX_FROM_SQLITE': {
      // Delete agent box from master tab - remove from SQLite database
      const { sessionKey, agentId, identifier } = msg;
      
      if (!sessionKey) {
        console.error('âŒ BG: Missing sessionKey');
        try { sendResponse({ success: false, error: 'Missing sessionKey' }) } catch {}
        return true;
      }
      
      if (!agentId && !identifier) {
        console.error('âŒ BG: Missing both agentId and identifier');
        try { sendResponse({ success: false, error: 'Missing both agentId and identifier' }) } catch {}
        return true;
      }
      
      // Use HTTP API to get session from SQLite
      fetch(`http://127.0.0.1:51248/api/orchestrator/get?key=${encodeURIComponent(sessionKey)}`, { headers: _electronHeaders() })
        .then(response => {
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`)
          }
          return response.json()
        })
        .then((result: any) => {
          const session = result.data || {}
          
          
          if (session.agentBoxes && Array.isArray(session.agentBoxes)) {
            const beforeCount = session.agentBoxes.length;
            
            // Log all agent boxes for debugging
            session.agentBoxes.forEach((box: any, index: number) => {
            });
            
            // Remove by EITHER identifier OR id (master tab boxes use 'id', display grid boxes use 'identifier')
            session.agentBoxes = session.agentBoxes.filter((box: any) => {
              const matchesIdentifier = identifier && box.identifier === identifier;
              const matchesId = agentId && box.id === agentId;
              const shouldRemove = matchesIdentifier || matchesId;
              
              if (shouldRemove) {
              }
              
              return !shouldRemove;
            });
            
            const afterCount = session.agentBoxes.length;
            const removedCount = beforeCount - afterCount;
            
            
            if (removedCount === 0) {
              console.warn('âš ï¸ BG: No agent boxes were removed! Check if id/identifier match.');
            }
            
            // Save back to SQLite
            return fetch('http://127.0.0.1:51248/api/orchestrator/set', {
              method: 'POST',
              headers: _electronHeaders(),
              body: JSON.stringify({ key: sessionKey, value: session })
            })
          } else {
            console.warn('âš ï¸ BG: No agentBoxes array in session');
            throw new Error('No agentBoxes in session')
          }
        })
        .then(response => {
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`)
          }
          return response.json()
        })
        .then(() => {
          try { sendResponse({ success: true }) } catch {}
        })
        .catch(error => {
          console.error('âŒ BG: Error deleting from SQLite:', error);
          try { sendResponse({ success: false, error: String(error) }) } catch {}
        })
      
      return true; // Keep channel open for async response
    }
    case 'REOPEN_SIDEPANEL': {
      // Expand sidepanel (sidepanel will adjust width automatically)
      if (sender.tab?.id) {
        const tabId = sender.tab.id;
        tabDisplayGridsActive.set(tabId, false);
        try { sendResponse({ success: true }) } catch {}
      } else {
        try { sendResponse({ success: false, error: 'No tab ID' }) } catch {}
      }
      break;
    }
    case 'LAUNCH_DBEAVER': {
      // Forward to Electron app to launch DBeaver via WebSocket
      if (WS_ENABLED && ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'LAUNCH_DBEAVER' }));
          // Wait for response
          const wsRef = ws;
          const responseHandler = (event: MessageEvent) => {
            try {
              const data = JSON.parse(event.data);
              if (data.type === 'LAUNCH_DBEAVER_RESULT') {
                wsRef.removeEventListener('message', responseHandler);
                try { sendResponse({ success: data.ok, message: data.message }) } catch {}
              }
            } catch {}
          };
          wsRef.addEventListener('message', responseHandler);
          setTimeout(() => {
            wsRef.removeEventListener('message', responseHandler);
            try { sendResponse({ success: false, error: 'Timeout waiting for response' }) } catch {}
          }, 5000);
        } catch (err) {
          console.error('Failed to send LAUNCH_DBEAVER message:', err);
          try { sendResponse({ success: false, error: 'WebSocket not connected' }) } catch {}
        }
      } else {
        // WebSocket not available - show helpful message
        try { sendResponse({ success: false, error: 'Electron app not connected. Please start the desktop app first.' }) } catch {}
      }
      return true; // Keep channel open for async response
    }

    case 'SAVE_GRID_CONFIG':
      sendResponse({ success: true, message: 'Config received' });
      break;
    case 'OG_TOGGLE_OVERLAY':
      // Forwarded from UI (gear icon) to broadcast or simply acknowledge
      sendResponse({ success: true })
      break;

    case 'OPEN_COMMAND_CENTER_POPUP': {
      const themeHint = typeof msg.theme === 'string' ? msg.theme : null
      const launchModeHint = typeof msg.launchMode === 'string' ? msg.launchMode : null
      const createPopup = (bounds: chrome.system.display.Bounds | null) => {
        const params: string[] = []
        if (themeHint) params.push('t=' + encodeURIComponent(themeHint))
        if (launchModeHint) params.push('launchMode=' + encodeURIComponent(launchModeHint))
        const query = params.length ? '?' + params.join('&') : ''
        const url = chrome.runtime.getURL('src/popup-chat.html' + query)
        const opts: chrome.windows.CreateData = {
          url,
          type: 'popup',
          width: 520,
          height: 720
        }
        if (bounds) {
          opts.left = Math.max(0, bounds.left + 40)
          opts.top = Math.max(0, bounds.top + 40)
        }
        const focusOrNavigateExisting = (windowId: number) => {
          chrome.windows.get(windowId, { populate: true }, (win) => {
            const tab = win?.tabs?.[0]
            const done = () => {
              try {
                chrome.windows.update(windowId, { focused: true })
              } catch {}
              try { sendResponse({ success: true }) } catch {}
            }
            if (tab?.id && commandCenterPopupUrlsDiffer(tab.url, url)) {
              chrome.tabs.update(tab.id, { url }, done)
            } else {
              done()
            }
          })
        }
        try {
          chrome.windows.getAll({ populate: false, windowTypes: ['popup', 'normal'] }, (wins) => {
            let existingId: number | null = null
            if (dashboardPopupWindowId !== null) {
              const tracked = wins.find(w => w.id === dashboardPopupWindowId)
              if (tracked && tracked.type === 'popup' && typeof tracked.id === 'number') {
                existingId = tracked.id
              }
            }
            if (existingId === null) {
              const first = wins.find(w => w.type === 'popup' && typeof w.id === 'number')
              if (first?.id != null) existingId = first.id
            }
            if (existingId !== null) {
              dashboardPopupWindowId = existingId
              focusOrNavigateExisting(existingId)
            } else {
              chrome.windows.create(opts, (newWin) => {
                if (newWin?.id) dashboardPopupWindowId = newWin.id
                try { sendResponse({ success: true }) } catch {}
              })
            }
          })
        } catch {
          chrome.windows.create(opts, (newWin) => {
            if (newWin?.id) dashboardPopupWindowId = newWin.id
            try { sendResponse({ success: true }) } catch {}
          })
        }
      }

      if (chrome.system?.display) {
        chrome.system.display.getInfo((displays) => {
          const primary = displays.find(d => d.isPrimary)
          const secondary = displays.find(d => !d.isPrimary)
          createPopup((secondary?.workArea || primary?.workArea) || null)
        })
      } else {
        createPopup(null)
      }
      return true
    }

    case 'COMMAND_POPUP_APPEND': {
      try {
        // Forward to popup page to append media
        chrome.runtime.sendMessage({
          type: 'COMMAND_POPUP_APPEND',
          kind: msg.kind,
          url: msg.url,
          ...(typeof msg.promptContext === 'string' ? { promptContext: msg.promptContext } : {}),
        })
      } catch {}
      try { sendResponse({ success: true }) } catch {}
      break
    }

    case 'LAUNCH_LMGTFY': {
      // Disable silent popup launcher to avoid extra UI
      try { sendResponse({ success: true }) } catch {}
      break
    }
    case 'OG_CAPTURE_SAVED_TAG': {
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          const tabId = tabs[0]?.id
          if (!tabId) { try { sendResponse({ success:false }) } catch {}; return }
          try { chrome.tabs.sendMessage(tabId, { type: 'OG_CAPTURE_SAVED_TAG', index: msg.index }, ()=>{ try { sendResponse({ success:true }) } catch {} }) } catch { try { sendResponse({ success:false }) } catch {} }
        })
      } catch { try { sendResponse({ success:false }) } catch {} }
      break
    }
    
    case 'PING': {
      // Simple ping-pong to wake up service worker
      try { sendResponse({ success: true }) } catch {}
      return true
    }
    
    // Removed DB_WEBSOCKET_MESSAGE handler - database operations now use HTTP API directly
    
    case 'GRID_SAVE': {
      const { payload } = msg
      
      
      if (!payload.sessionKey) {
        console.error('âŒ BG: No sessionKey provided')
        try { sendResponse({ success: false, error: 'No session key' }) } catch {}
        break
      }
      
      // Load current session using storage wrapper
      import('./storage/storageWrapper').then(({ storageGet, storageSet }) => {
        storageGet([payload.sessionKey], (result: any) => {
        const session = result[payload.sessionKey] || {}
        
        
        // Initialize arrays if needed
        if (!session.displayGrids) {
          session.displayGrids = []
        }
        if (!session.agentBoxes) {
          session.agentBoxes = []
        }
        
        // Find or create grid entry
        let gridEntry = session.displayGrids.find((g: any) => g.sessionId === payload.sessionId)
        if (!gridEntry) {
          gridEntry = {
            layout: payload.layout,
            sessionId: payload.sessionId,
            config: payload.config || { slots: {} },
            agentBoxes: payload.agentBoxes || []
          }
          session.displayGrids.push(gridEntry)
        } else {
          gridEntry.config = payload.config || gridEntry.config
          gridEntry.agentBoxes = payload.agentBoxes || []
        }
        
        // Merge agent boxes into session (deduplicating by identifier)
        if (payload.agentBoxes && payload.agentBoxes.length > 0) {
          
          payload.agentBoxes.forEach((newBox: any) => {
            const existingIndex = findAgentBoxIndexByStableKey(session.agentBoxes, newBox)
            if (existingIndex !== -1) {
              session.agentBoxes[existingIndex] = newBox
            } else {
              session.agentBoxes.push(newBox)
            }
          })
          session.agentBoxes = dedupeAgentBoxesByStableKey(session.agentBoxes)
        }
        
        
        // Save updated session using storage wrapper
        storageSet({ [payload.sessionKey]: session }, () => {
          try { sendResponse({ success: true }) } catch {}
        })
      });
      });
      
      return true  // Keep message channel open for async response
    }
    
    case 'GET_SESSION_FROM_SQLITE': {
      
      if (!msg.sessionKey) {
        console.error('âŒ BG: No sessionKey provided')
        try { sendResponse({ success: false, error: 'No session key' }) } catch (e) {
          console.error('âŒ BG: Failed to send error response:', e)
        }
        return true
      }
      
      // Use direct HTTP API call to avoid document access issues (correct format: ?key= not ?keys=)
      fetch(`http://127.0.0.1:51248/api/orchestrator/get?key=${encodeURIComponent(msg.sessionKey)}`, { headers: _electronHeaders() })
        .then(response => {
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`)
          }
          return response.json()
        })
        .then((result: any) => {
          const session = result.data || null
          if (session && Array.isArray(session.agentBoxes)) {
            session.agentBoxes = dedupeAgentBoxesByStableKey(session.agentBoxes)
          }
          try { 
            sendResponse({ 
              success: true, 
              session: session 
            }) 
          } catch (e) {
            console.error('âŒ BG: Failed to send response:', e)
          }
        })
        .catch((error: any) => {
          console.error('âŒ BG: Error loading session via HTTP:', error)
          // Fallback to Chrome Storage
          chrome.storage.local.get([msg.sessionKey], (result: any) => {
            const session = result[msg.sessionKey] || null
            if (session && Array.isArray(session.agentBoxes)) {
              session.agentBoxes = dedupeAgentBoxesByStableKey(session.agentBoxes)
            }
            try {
              sendResponse({ success: true, session: session })
            } catch (e) {
              console.error('âŒ BG: Failed to send fallback response:', e)
            }
          })
        })
      
      return true  // Keep message channel open for async response
    }
    
    case 'SAVE_SESSION_TO_SQLITE': {
      // Save full session data to SQLite (single source of truth)
      const { sessionKey, session } = msg
      
      if (!sessionKey || !session) {
        console.error('âŒ BG: Missing sessionKey or session data')
        try { sendResponse({ success: false, error: 'Missing data' }) } catch {}
        return true
      }
      
      // GET existing session first so we can preserve agent-box-level displayGrids edits.
      // SAVE_AGENT_BOX_TO_SQLITE writes the most authoritative displayGrids (with correct
      // agentNumber). SAVE_SESSION_TO_SQLITE is called later with in-memory data that may
      // still have the old displayGrids â€” we must not let it silently overwrite them.
      fetch(`http://127.0.0.1:51248/api/orchestrator/get?key=${encodeURIComponent(sessionKey)}`, { headers: _electronHeaders() })
        .then(r => r.ok ? r.json() : Promise.resolve({ data: {} }))
        .then((existingResult: any) => {
          const existingGrids: any[] = (existingResult.data || {}).displayGrids || []
          const incomingGrids: any[] = session.displayGrids || []

          const gridMergeKey = (g: any) =>
            g && g.sessionId && String(g.sessionId).length
              ? `sid:${g.sessionId}`
              : `layout:${g.layout || 'default'}`

          const sameGrid = (a: any, b: any) => {
            if (a.sessionId && b.sessionId) return a.sessionId === b.sessionId
            if (!a.sessionId && !b.sessionId) return a.layout === b.layout
            return false
          }

          // Merge: match by sessionId when both have it; never collapse two grids that share a layout.
          const merged = [...existingGrids]
          incomingGrids.forEach((inGrid: any) => {
            const idx = merged.findIndex((g: any) => sameGrid(g, inGrid))
            if (idx === -1) {
              merged.push(inGrid)
            } else {
              const existTs = new Date((merged[idx] as any).timestamp || 0).getTime()
              const inTs = new Date((inGrid as any).timestamp || 0).getTime()
              if (inTs > existTs) merged[idx] = inGrid
            }
          })
          session.displayGrids = merged

          // Dedupe by sessionId (or layout for legacy entries without sessionId)
          const mergeLayoutMap = new Map<string, any>()
          merged.forEach((g: any) => {
            const key = gridMergeKey(g)
            const existing = mergeLayoutMap.get(key)
            const existTs = existing ? new Date(existing.timestamp || 0).getTime() : -1
            const currTs = new Date(g.timestamp || 0).getTime()
            if (!existing || currTs >= existTs) mergeLayoutMap.set(key, g)
          })
          session.displayGrids = Array.from(mergeLayoutMap.values())

          if (session.agentBoxes && Array.isArray(session.agentBoxes)) {
            session.agentBoxes = dedupeAgentBoxesByStableKey(session.agentBoxes)
          }

          // Save to SQLite via HTTP API
          return fetch('http://127.0.0.1:51248/api/orchestrator/set', {
            method: 'POST',
            headers: _electronHeaders(),
            body: JSON.stringify({ key: sessionKey, value: session })
          })
        })
        .then(response => {
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`)
          }
          return response.json()
        })
        .then(() => {
          // Mirror to Chrome Storage so fallback reads stay fresh
          chrome.storage.local.set({ [sessionKey]: session }, () => {
            if (chrome.runtime.lastError) {
              console.warn('âš ï¸ BG: Chrome mirror write failed (non-fatal):', chrome.runtime.lastError.message)
            }
          })
          void maybePresentOrchestratorDisplayGridSession(sessionKey, session as Record<string, unknown>)
          try { sendResponse({ success: true }) } catch {}
        })
        .catch((error: any) => {
          console.error('âŒ BG: Error saving session to SQLite:', error)
          try { sendResponse({ success: false, error: String(error) }) } catch {}
        })
      
      return true  // Keep message channel open for async response
    }

    case 'GET_ALL_SESSIONS_FROM_SQLITE': {
      
      const chromeStorageFallback = () => {
        chrome.storage.local.get(null, (allData: any) => {
          const chromeSessions: Record<string, any> = {}
          Object.entries(allData || {}).forEach(([k, v]) => {
            if (k.startsWith('session_') || k.startsWith('archive_session_')) chromeSessions[k] = v
          })
          try { sendResponse({ success: true, sessions: chromeSessions }) } catch (e) {}
        })
      }

      // Use /api/orchestrator/get-all which returns ALL key-value pairs at once
      // Then filter for session_ keys â€” no /keys endpoint exists on the server
      fetch('http://127.0.0.1:51248/api/orchestrator/get-all', { headers: _electronHeaders() })
        .then(response => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          return response.json()
        })
        .then((result: any) => {
          const allData: Record<string, any> = result.data || {}
          const sessionsMap: Record<string, any> = {}
          Object.entries(allData).forEach(([k, v]) => {
            if ((k.startsWith('session_') || k.startsWith('archive_session_')) && v) sessionsMap[k] = v
          })
          

          if (Object.keys(sessionsMap).length > 0) {
            try { sendResponse({ success: true, sessions: sessionsMap }) } catch (e) {}
          } else {
            // SQLite returned zero sessions â€” fall back to Chrome Storage mirror
            console.warn('âš ï¸ BG: SQLite returned 0 sessions, falling back to Chrome Storage')
            chromeStorageFallback()
          }
        })
        .catch((error: any) => {
          console.error('âŒ BG: Error loading all sessions from SQLite:', error)
          // On any error (including 404), fall back to Chrome Storage
          chromeStorageFallback()
        })
      
      return true  // Keep message channel open for async response
    }

    case 'DELETE_SESSIONS_FROM_SQLITE': {
      const { sessionKeys } = msg

      if (!Array.isArray(sessionKeys) || sessionKeys.length === 0) {
        try { sendResponse({ success: false, error: 'No keys provided' }) } catch {}
        return true
      }

      // Remove from SQLite via HTTP
      fetch('http://127.0.0.1:51248/api/orchestrator/remove', {
        method: 'POST',
        headers: _electronHeaders(),
        body: JSON.stringify({ keys: sessionKeys })
      })
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() })
        .then(() => {
          // Also remove from Chrome Storage (mirror cleanup)
          chrome.storage.local.remove(sessionKeys, () => {
            try { sendResponse({ success: true }) } catch {}
          })
        })
        .catch((error: any) => {
          console.error('âŒ BG: Error deleting sessions from SQLite:', error)
          // Still try Chrome Storage cleanup
          chrome.storage.local.remove(sessionKeys, () => {
            try { sendResponse({ success: false, error: String(error) }) } catch {}
          })
        })

      return true  // Keep message channel open for async response
    }

    case 'SAVE_AGENT_BOX_TO_SQLITE': {
      
      if (!msg.sessionKey || !msg.agentBox) {
        console.error('âŒ BG: Missing sessionKey or agentBox')
        try { sendResponse({ success: false, error: 'Missing required data' }) } catch (e) {
          console.error('âŒ BG: Failed to send error response:', e)
        }
        return true
      }
      
      // Use direct HTTP API call to avoid document access issues (correct format: ?key= not ?keys=)
      fetch(`http://127.0.0.1:51248/api/orchestrator/get?key=${encodeURIComponent(msg.sessionKey)}`, { headers: _electronHeaders() })
        .then(response => {
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`)
          }
          return response.json()
        })
        .then((result: any) => {
          const session = result.data || {}
          
          
          // Initialize arrays if needed
          if (!session.agentBoxes) session.agentBoxes = []
          if (!session.displayGrids) session.displayGrids = []
          
          // Upsert by stable location/id â€” not by identifier (AB{box}{agent} changes with AI agent)
          const existingIndex = findAgentBoxIndexByStableKey(session.agentBoxes, msg.agentBox)
          if (existingIndex !== -1) {
            session.agentBoxes[existingIndex] = msg.agentBox
          } else {
            session.agentBoxes.push(msg.agentBox)
          }
          session.agentBoxes = dedupeAgentBoxesByStableKey(session.agentBoxes)
          
          // session.agents is intentionally NOT modified here.
          // Agent records must only be created when the user explicitly saves an agent
          // configuration via the sidepanel form (ensureSessionInHistory / saveAgentConfig).
          // Auto-creating shells from box data caused box titles to appear as "AI Agents"
          // in Sessions History.  The canonical session.agents array is preserved as-is.
          if (!session.agents) session.agents = []
          
          // ðŸ” DEBUG: Log the agentBox being saved
          
          // Update or add grid metadata if provided
          if (msg.gridMetadata) {
            // Match by sessionId first; fall back to layout so we never create
            // duplicate entries for the same layout (which causes loadSavedConfig
            // to always pick the first/old entry and show the wrong agentNumber).
            let gridIndex = session.displayGrids.findIndex(
              (g: any) => g.sessionId === msg.gridMetadata.sessionId
            )
            if (gridIndex === -1) {
              gridIndex = session.displayGrids.findIndex(
                (g: any) => g.layout === msg.gridMetadata.layout
              )
            }
            if (gridIndex !== -1) {
              session.displayGrids[gridIndex] = msg.gridMetadata
            } else {
              session.displayGrids.push(msg.gridMetadata)
            }

            // Deduplicate: keep only the most-recent entry per layout so that
            // grid-display-v2.html's .find(g => g.layout === layout) always
            // returns the correct (latest) configuration.
            const layoutMap = new Map<string, any>()
            session.displayGrids.forEach((g: any) => {
              const key =
                g.sessionId && String(g.sessionId).length
                  ? `sid:${g.sessionId}`
                  : `layout:${g.layout || 'default'}`
              const existing = layoutMap.get(key)
              const existTs = existing ? new Date(existing.timestamp || 0).getTime() : -1
              const currTs = new Date(g.timestamp || 0).getTime()
              if (!existing || currTs >= existTs) layoutMap.set(key, g)
            })
            session.displayGrids = Array.from(layoutMap.values())
          }
          
          
          // ðŸ” DEBUG: Log all agentBoxes being saved
          session.agentBoxes.forEach((box: any, index: number) => {
          })
          
          // Save updated session using direct HTTP API (correct format: {key, value})
          return fetch('http://127.0.0.1:51248/api/orchestrator/set', {
            method: 'POST',
            headers: _electronHeaders(),
            body: JSON.stringify({ key: msg.sessionKey, value: session })
          })
        })
        .then(response => {
          if (!response.ok) {
            // Get error details from response
            return response.text().then(errorText => {
              console.error('âŒ BG: SQLite HTTP error:', response.status, 'bodyLength=', errorText.length)
              throw new Error(`HTTP ${response.status}: ${errorText}`)
            })
          }
          return response.json()
        })
        .then((result: any) => {
          // Get updated session to count boxes
          return fetch(`http://127.0.0.1:51248/api/orchestrator/get?key=${encodeURIComponent(msg.sessionKey)}`, { headers: _electronHeaders() })
        })
        .then(response => response.json())
        .then((result: any) => {
          const session = result.data || {}
          const totalBoxes = session.agentBoxes?.length || 0
          
          // Mirror to chrome.storage.local so grid-display-v2.html reads fresh data on reload
          chrome.storage.local.set({ [msg.sessionKey]: session }, () => {
            if (chrome.runtime.lastError) {
              console.warn('âš ï¸ BG: Chrome mirror write failed (non-fatal):', chrome.runtime.lastError.message)
            }
          })
          
          try { 
            sendResponse({ 
              success: true, 
              totalBoxes: totalBoxes
            }) 
          } catch (e) {
            console.error('âŒ BG: Failed to send response:', e)
          }
        })
        .catch((error: any) => {
          console.error('âŒ BG: Error saving to SQLite via HTTP:', error)
          console.error('âŒ BG: Error details:', error.message)
          console.error('âŒ BG: SQLite is the only backend - fix the Electron app!')
          
          try {
            sendResponse({ success: false, error: 'Failed to save to SQLite: ' + String(error) })
          } catch (e) {
            console.error('âŒ BG: Failed to send error response:', e)
          }
        })
      
      return true  // Keep message channel open for async response
    }

    case 'UPDATE_BOX_OUTPUT_SQLITE': {
      
      if (!msg.sessionKey || !msg.agentBoxId || msg.output === undefined) {
        console.error('âŒ BG: Missing required data for UPDATE_BOX_OUTPUT_SQLITE')
        try { sendResponse({ success: false, error: 'Missing required data' }) } catch (e) {
          console.error('âŒ BG: Failed to send error response:', e)
        }
        return true
      }
      
      fetch(`http://127.0.0.1:51248/api/orchestrator/get?key=${encodeURIComponent(msg.sessionKey)}`, { headers: _electronHeaders() })
        .then(response => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          return response.json()
        })
        .then((result: any) => {
          const session = result.data || {}
          if (!session.agentBoxes || !Array.isArray(session.agentBoxes)) {
            throw new Error('No agentBoxes array in session')
          }
          
          // Match by id OR identifier (sidepanel boxes use id, grid boxes use identifier)
          const boxIndex = session.agentBoxes.findIndex(
            (b: any) => b.id === msg.agentBoxId || b.identifier === msg.agentBoxId
          )
          
          if (boxIndex === -1) {
            console.warn('âš ï¸ BG: Box not found for output update:', msg.agentBoxId)
            console.warn('âš ï¸ BG: Available boxes:', session.agentBoxes.map((b: any) => ({ id: b.id, identifier: b.identifier })))
            throw new Error('Box not found: ' + msg.agentBoxId)
          }
          
          session.agentBoxes[boxIndex].output = msg.output
          session.agentBoxes[boxIndex].lastUpdated = new Date().toISOString()
          
          
          return fetch('http://127.0.0.1:51248/api/orchestrator/set', {
            method: 'POST',
            headers: _electronHeaders(),
            body: JSON.stringify({ key: msg.sessionKey, value: session })
          }).then(saveResponse => {
            if (!saveResponse.ok) throw new Error(`Save HTTP ${saveResponse.status}`)
            return session
          })
        })
        .then((session: any) => {
          
          // Resolve canonical identifier for the box that was updated.
          // master-tab boxes have id=UUID and identifier="AB0101"; grid boxes have id=identifier="AB0592".
          // Grid listeners match on cfg.id/cfg.identifier (always the short AB-code), so we must
          // broadcast with the identifier, not just the raw msg.agentBoxId (which may be a UUID).
          const updatedBox = session.agentBoxes.find(
            (b: any) => b.id === msg.agentBoxId || b.identifier === msg.agentBoxId
          )
          const canonicalId = updatedBox?.identifier || updatedBox?.id || msg.agentBoxId
          
          // Broadcast UPDATE_AGENT_BOX_OUTPUT to all extension pages (sidepanel + grid pages)
          // Include both the original agentBoxId (for sidepanel UUID matching) and the canonical
          // identifier (for grid slot matching via data-slot-config).
          chrome.runtime.sendMessage({
            type: 'UPDATE_AGENT_BOX_OUTPUT',
            data: {
              agentBoxId: canonicalId,
              agentBoxUuid: msg.agentBoxId,
              output: msg.output,
              allBoxes: session.agentBoxes,
              ...(typeof (msg as { sourceSurface?: string }).sourceSurface === 'string'
                ? { sourceSurface: (msg as { sourceSurface: string }).sourceSurface }
                : {}),
            }
          }).catch(() => {
            // Ignore errors from no listeners
          })
          
          try { sendResponse({ success: true }) } catch (e) {
            console.error('âŒ BG: Failed to send success response:', e)
          }
        })
        .catch((error: any) => {
          console.error('âŒ BG: Error in UPDATE_BOX_OUTPUT_SQLITE:', error.message)
          try { sendResponse({ success: false, error: String(error) }) } catch (e) {
            console.error('âŒ BG: Failed to send error response:', e)
          }
        })
      
      return true
    }

    default: {
      console.warn('[BG] Unhandled message type:', msg.type)
      try {
        sendResponse({ success: false, error: `Unhandled message type: ${String(msg.type)}` })
      } catch {
        /* channel closed */
      }
      return false
    }
  }

  // Cases that used `break` (sync sendResponse) do not return above; keep channel semantics.
  return true
});
