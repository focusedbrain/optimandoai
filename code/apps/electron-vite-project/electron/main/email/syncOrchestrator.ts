/**
 * Sync Orchestrator — Pulls emails from connected providers and routes through message detection.
 *
 * **Model (Smart Sync)**
 * - **First run** (no `last_sync_at`): pull up to `maxMessagesPerPull` (default 500) within `syncWindowDays` (default 30; **0** = all time, same cap).
 * - **Bootstrap or incremental with 0 listed / 0 new** (and not Pull More): do **not** advance `last_sync_at` so the next pull retries the same window (avoids anchor drift when the provider list is empty but mail exists — e.g. IMAP SEARCH/folder quirks).
 * - **Auto-sync / manual Pull** (after first sync): incremental from `last_sync_at` only (new mail).
 * - **Pull More** (`pullMore: true`): next batch older than `MIN(received_at)` in DB, capped at `maxMessagesPerPull`.
 * - Providers paginate list APIs (Gmail `pageToken`, Graph `@odata.nextLink`, IMAP SEARCH + fetch chunks).
 * - **`syncPullLock`** during list+fetch prevents remote-queue moves for the same account (see `REMOTE_ORCHESTRATOR_SYNC.md`).
 *
 * @version 1.1.0
 */

import { assertExternalMailNotParked } from './externalMailPark'
import { isRemoteMailChangesEnabled } from './mailSafetySwitch'
import { processPendingP2PBeapEmails } from './beapEmailIngestion'
import { notifyBeapInboxDashboard } from './beapInboxDashboardNotify'
// processPendingPlainEmails removed — plain_email_inbox was dropped in schema
// v65 (Phase B, PR B-3).  Plain emails are now handled inline by
// detectAndRouteMessage (Phase B, PR B-3, Amendment 1).
import {
  drainOrchestratorRemoteQueueBounded,
  enqueueRemoteOpsForLocalLifecycleState,
  scheduleOrchestratorRemoteDrain,
} from './inboxOrchestratorRemoteQueue'
import { emailGateway } from './gateway'
import { detectAndRouteMessage, type RawEmailMessage } from './messageRouter'
import { isOpaqueIngestionActive } from './opaqueIngestion'
import { resolveIngestionOwnershipWithLedger, assertHostMayReadPoll, isDedicatedSandboxFetchNode, INGESTION_HOST_TRIGGERED_ONLY_SKIP } from './ingestionOwnership'
import { sendDedicatedSandboxIngestionPollTrigger, shouldHostTriggerDedicatedSandboxPoll } from './ingestionPollTrigger/hostTrigger'
import { mapIngestionTriggerFailureSkipReason } from './ipcSyncResultShape'
import type { SSOSession } from '../handshake/types'
import { emailDebugLog, emailDebugWarn } from './emailDebug'
import {
  IMAP_SYNC_FOLDER_EXPAND_MS,
  IMAP_SYNC_LIST_MESSAGES_MS,
  setImapSyncProgress,
  clearImapSyncProgress,
  getImapSyncProgressSnapshot,
  formatImapSyncPhaseLine,
} from './imapSyncTelemetry'
import { isPullActive, markPullActive, markPullInactive } from './syncPullLock'

/** Re-export for callers that already import sync orchestrator (Sync Remote clears locks via ipc → syncPullLock). */
export { clearAllPullActiveLocks } from './syncPullLock'
import { ImapProvider } from './providers/imap'
import { resolveImapPullFolders } from './domain/imapPullFolders'
import type { MessageSearchOptions, SanitizedMessage, SanitizedMessageDetail } from './types'
import { getEffectiveSyncWindowDays, getMaxMessagesPerPull } from './domain/smartSyncPrefs'
import { shouldSkipAdvancingLastSyncAt } from './domain/syncLastSyncAnchorPolicy'
import { isLikelyEmailAuthError } from './emailAuthErrors'
import { BrowserWindow } from 'electron'

function broadcastImapCredentialError(accountId: string, message: string): void {
  BrowserWindow.getAllWindows().forEach((w) => {
    try {
      if (!w.isDestroyed() && w.webContents) {
        w.webContents.send('email:credentialError', {
          accountId,
          provider: 'imap' as const,
          message,
        })
      }
    } catch {
      /* ignore */
    }
  })
}

// ── Types ──

export interface SyncAccountOptions {
  accountId: string
  limit?: number
  /**
   * Fetch the next batch of messages **older** than the oldest `inbox_messages.received_at` for this account.
   * @see `domain/smartSyncPrefs` for batch size.
   */
  pullMore?: boolean
  /**
   * @deprecated No longer used — manual Pull is incremental after the first Smart Sync bootstrap.
   */
  fullSync?: boolean
  /**
   * Prompt 1: SSO session used to resolve the paired sandbox for the depackage
   * seam when inert ingestion is active. When omitted, the orchestrator falls
   * back to `handshake/ipc.getCurrentSession()`; if still null, the seam fails
   * closed (HELD) — it never downgrades to inline parsing.
   */
  session?: SSOSession | null
}

export interface SyncResult {
  ok: boolean
  newMessages: number
  beapMessages: number
  plainMessages: number
  errors: string[]
  /** `inbox_messages.id` for rows ingested in this run (for remote lifecycle mirror). */
  newInboxMessageIds: string[]
  /** Messages returned from provider list API in this run (before dedupe / per-message fetch). */
  listedFromProvider?: number
  /** Skipped during ingest — `email_message_id` already in `inbox_messages` for this account. */
  skippedDuplicate?: number
  /**
   * Set when no provider work ran:
   *  - `processing_paused`: user paused processing for this account row.
   *  - `ingestion_delegated_to_sandbox`: Prompt 3 (A2) — a linked sandbox owns
   *    email ingestion, so the host did NOT read-poll/parse (it keeps its send
   *    client for outbound). The sandbox node fetches + depackages + returns BEAP.
   *  - `ingestion_host_triggered_only`: dedicated sandbox — no self-initiated pull;
   *    host trigger (PROMPT 2+) is the only allowed fetch path.
   *  - `ingestion_triggered_to_sandbox`: legacy synchronous direct trigger ack (A6 removal).
   *  - `ingestion_trigger_pending`: sealed relay trigger sent; async result pending (A3/A5).
   *  - `ingestion_trigger_unreachable`: dedicated host trigger could not reach sandbox.
   *  - `ingestion_trigger_rejected`: sandbox reached but rejected trigger (auth/protocol).
   *  - `ingestion_trigger_failed`: legacy alias for unreachable trigger failures.
   */
  skipReason?:
    | 'processing_paused'
    | 'ingestion_delegated_to_sandbox'
    | typeof INGESTION_HOST_TRIGGERED_ONLY_SKIP
    | 'ingestion_triggered_to_sandbox'
    | 'ingestion_trigger_pending'
    | 'ingestion_trigger_unreachable'
    | 'ingestion_trigger_rejected'
    | 'ingestion_trigger_failed'
  /** Present when a dedicated host sent an ingestion poll trigger (counts only, INV-5). */
  ingestionPollTrigger?: {
    requestId: string
    pollStatus: string
    fetched: number
    depackaged: number
    delivered: number
    held: number
  }
}

export interface EmailSyncStateUpdates {
  last_sync_at?: string
  last_uid?: string
  sync_cursor?: string
  total_synced?: number
  last_error?: string
  last_error_at?: string
  auto_sync_enabled?: number
  sync_interval_ms?: number
}

// ── Helpers ──

/**
 * Upsert email_sync_state row for an account.
 */
export function updateSyncState(db: any, accountId: string, updates: EmailSyncStateUpdates): void {
  if (!db) return
  try {
    const now = new Date().toISOString()
    const row = db.prepare('SELECT * FROM email_sync_state WHERE account_id = ?').get(accountId) as Record<string, unknown> | undefined

    const merged = {
      account_id: accountId,
      last_sync_at: updates.last_sync_at ?? row?.last_sync_at ?? null,
      last_uid: updates.last_uid ?? row?.last_uid ?? null,
      sync_cursor: updates.sync_cursor ?? row?.sync_cursor ?? null,
      auto_sync_enabled: updates.auto_sync_enabled ?? row?.auto_sync_enabled ?? 0,
      sync_interval_ms: updates.sync_interval_ms ?? row?.sync_interval_ms ?? 300_000,
      total_synced: updates.total_synced ?? row?.total_synced ?? 0,
      last_error: updates.last_error ?? row?.last_error ?? null,
      last_error_at: updates.last_error_at ?? row?.last_error_at ?? null,
    }

    db.prepare(
      `INSERT INTO email_sync_state (account_id, last_sync_at, last_uid, sync_cursor, auto_sync_enabled, sync_interval_ms, total_synced, last_error, last_error_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
         last_sync_at = excluded.last_sync_at,
         last_uid = excluded.last_uid,
         sync_cursor = excluded.sync_cursor,
         auto_sync_enabled = excluded.auto_sync_enabled,
         sync_interval_ms = excluded.sync_interval_ms,
         total_synced = excluded.total_synced,
         last_error = excluded.last_error,
         last_error_at = excluded.last_error_at`
    ).run(
      merged.account_id,
      merged.last_sync_at,
      merged.last_uid,
      merged.sync_cursor,
      merged.auto_sync_enabled,
      merged.sync_interval_ms,
      merged.total_synced,
      merged.last_error,
      merged.last_error_at,
    )
  } catch (e) {
    console.error('[SyncOrchestrator] updateSyncState error:', (e as Error)?.message)
  }
}

function getExistingEmailMessageIds(db: any, accountId: string): Set<string> {
  if (!db) return new Set()
  try {
    const rows = db.prepare(
      'SELECT email_message_id FROM inbox_messages WHERE account_id = ? AND email_message_id IS NOT NULL'
    ).all(accountId) as Array<{ email_message_id: string }>
    return new Set(rows.map((r) => r.email_message_id))
  } catch {
    return new Set()
  }
}

/** Oldest message timestamp in local inbox for this account (for Pull More upper bound). */
function getOldestInboxReceivedAtIso(db: any, accountId: string): string | null {
  if (!db) return null
  try {
    const row = db
      .prepare(
        `SELECT MIN(datetime(COALESCE(received_at, ingested_at))) AS oldest
         FROM inbox_messages WHERE account_id = ?`,
      )
      .get(accountId) as { oldest?: string | null }
    const o = row?.oldest
    if (o == null || String(o).trim() === '') return null
    return String(o)
  } catch {
    return null
  }
}

/**
 * One-time per account: move messages out of legacy WRDesk-* / typo lifecycle folders into canonical names.
 * Sets `email_sync_state.imap_folders_consolidated` after a successful run (connect + consolidate).
 */
const consolidationDryRunDone = new Set<string>()

async function maybeRunImapLegacyFolderConsolidation(db: any, accountId: string): Promise<void> {
  if (!db) return
  try {
    const row = db
      .prepare('SELECT imap_folders_consolidated FROM email_sync_state WHERE account_id = ?')
      .get(accountId) as { imap_folders_consolidated?: number } | undefined
    if (row?.imap_folders_consolidated === 1) return
  } catch {
    return
  }

  const cfg = emailGateway.getAccountConfig(accountId)
  if (!cfg || cfg.provider !== 'imap') return

  if (!isRemoteMailChangesEnabled()) {
    // Mail safety switch off: compute and log the moves once per run; do not mark as consolidated.
    if (consolidationDryRunDone.has(accountId)) return
    consolidationDryRunDone.add(accountId)
    const dry = new ImapProvider()
    try {
      await dry.connect(cfg)
      await dry.consolidateLifecycleFolders({ dryRun: true })
    } catch (e: any) {
      console.warn('[SyncOrchestrator] IMAP consolidation dry run failed:', e?.message || e)
    } finally {
      try {
        await dry.disconnect()
      } catch {
        /* ignore */
      }
    }
    return
  }

  const p = new ImapProvider()
  try {
    console.log('[SyncOrchestrator] IMAP legacy folder consolidation (one-time) starting for account', accountId)
    await p.connect(cfg)
    await p.consolidateLifecycleFolders()
    try {
      db.prepare(
        `INSERT INTO email_sync_state (account_id, imap_folders_consolidated)
         VALUES (?, 1)
         ON CONFLICT(account_id) DO UPDATE SET imap_folders_consolidated = 1`,
      ).run(accountId)
    } catch (e: any) {
      console.warn('[SyncOrchestrator] Could not persist imap_folders_consolidated:', e?.message)
    }
    console.log('[SyncOrchestrator] IMAP legacy folder consolidation done for account', accountId)
  } catch (e: any) {
    console.warn(
      '[SyncOrchestrator] IMAP legacy folder consolidation failed (will retry on next sync):',
      e?.message || e,
    )
  } finally {
    try {
      await p.disconnect()
    } catch {
      /* ignore */
    }
  }
}

function mapToRawEmailMessage(
  detail: SanitizedMessageDetail,
  attachments: Array<{ id: string; filename: string; mimeType: string; size: number; contentId?: string; content?: Buffer }>,
  opts?: { provider?: string },
): RawEmailMessage {
  const id = detail.id
  const headerBlock =
    detail.headers?.messageId ||
    detail.headers?.inReplyTo ||
    detail.headers?.references ||
    detail.headers?.authenticationResults
      ? {
          ...(detail.headers.messageId ? { messageId: detail.headers.messageId } : {}),
          ...(detail.headers.inReplyTo ? { inReplyTo: detail.headers.inReplyTo } : {}),
          ...(detail.headers.references ? { references: detail.headers.references } : {}),
          // CPR material [IX.3.1] — consumed by the producer and discarded.
          ...(detail.headers.authenticationResults
            ? { authenticationResults: detail.headers.authenticationResults }
            : {}),
        }
      : undefined

  const base = {
    from: { address: detail.from.email, name: detail.from.name },
    to: detail.to.map((r) => ({ address: r.email, name: r.name })),
    cc: detail.cc?.map((r) => ({ address: r.email, name: r.name })),
    subject: detail.subject ?? '',
    text: detail.bodyText,
    html: detail.bodySafeHtml,
    date: detail.date ?? new Date(detail.timestamp).toISOString(),
    folder: detail.folder || 'INBOX',
    headers: headerBlock,
    // B2 byte-courier (R2): opaque raw payload for the depackage seam (flag-gated
    // at the provider; absent when the flag is off). The orchestrator never parses it.
    rawRfc822: detail.rawRfc822,
    // B2.1 (D4): opaque provider-structured-json form (Outlook default).
    providerStructuredJson: detail.providerStructuredJson,
    attachments: attachments.map((a) => ({
      id: a.id,
      filename: a.filename,
      contentType: a.mimeType,
      size: a.size,
      contentId: a.contentId,
      content: a.content,
    })),
  }

  /**
   * IMAP: `SanitizedMessageDetail.id` is the UID from the provider. Do **not** set top-level
   * `messageId` here — it collides with RFC Message-ID semantics in `messageRouter` and breaks MOVE.
   * RFC header stays in `headers.messageId` → `imap_rfc_message_id`.
   */
  if (opts?.provider === 'imap') {
    return {
      ...base,
      uid: id,
      id,
    }
  }

  return {
    ...base,
    messageId: id,
    id,
  }
}

// ── Per-account sync serialization (manual Pull + auto-sync ticks share one queue) ──

const syncChains = new Map<string, Promise<unknown>>()
const syncChainTimestamps = new Map<string, number>()

/** Successful pulls that listed 0 messages and ingested 0 new (per account) — for stuck detection. */
const consecutiveZeroListingPulls = new Map<string, number>()

const MS_PER_DAY = 24 * 60 * 60 * 1000

/**
 * Hard cap for one full sync run (folder resolve + list + per-message fetch).
 * Must exceed inner races (e.g. 30s folder expand + 30s list) and allow slow IMAP bootstrap (web.de, large mailboxes).
 * A 45s cap caused false "timed out" failures while the server was still working.
 */
const SYNC_ACCOUNT_EMAILS_MAX_MS = 300_000

/** Call from `inbox:resetSyncState` so streak does not carry over after a manual reset. */
export function clearConsecutiveZeroListingPulls(accountId: string): void {
  const id = String(accountId ?? '').trim()
  if (!id) return
  consecutiveZeroListingPulls.delete(id)
}

function notePullOutcomeForStuckDetection(
  accountId: string,
  opts: {
    ok: boolean
    /** `last_sync_at` from DB at the start of this sync run (before any update). */
    lastSyncAtBeforeRun: string | undefined
    listedFromProvider: number
    newMessages: number
  },
): void {
  const id = String(accountId ?? '').trim()
  if (!id || !opts.ok) return

  const listed = opts.listedFromProvider
  const newM = opts.newMessages
  if (listed === 0 && newM === 0) {
    const next = (consecutiveZeroListingPulls.get(id) ?? 0) + 1
    consecutiveZeroListingPulls.set(id, next)

    const anchor = opts.lastSyncAtBeforeRun
    if (anchor) {
      const t = new Date(anchor).getTime()
      if (!Number.isNaN(t) && Date.now() - t > MS_PER_DAY && next >= 3) {
        emailDebugWarn('[SYNC-DEBUG] Account may be stuck — consider resetting sync state.', {
          accountId: id,
          last_sync_at_at_start_of_run: anchor,
          consecutive_zero_listing_pulls: next,
        })
      }
    }
  } else {
    consecutiveZeroListingPulls.set(id, 0)
  }
}

/**
 * Sync emails for an account: pull from provider, deduplicate, route through message detection.
 * Serialized per `accountId` so manual Pull and auto-sync never run concurrently for the same account.
 */
export async function syncAccountEmails(db: any, options: SyncAccountOptions): Promise<SyncResult> {
  assertExternalMailNotParked('mail sync')
  const accountId = options.accountId
  console.error('[SYNC] syncAccountEmails called:', accountId)

  // Clear any stuck chain older than 60 seconds
  const chainAge = syncChainTimestamps.get(accountId) ?? 0
  if (chainAge > 0 && Date.now() - chainAge > 60_000) {
    console.error('[SYNC] Clearing stuck syncChain for:', accountId)
    syncChains.delete(accountId)
    syncChainTimestamps.delete(accountId)
  }

  const prev = syncChains.get(accountId) ?? Promise.resolve()
  syncChainTimestamps.set(accountId, Date.now())

  const current = prev.then(
    () => syncAccountEmailsImpl(db, options),
    () => syncAccountEmailsImpl(db, options), // also run if previous REJECTED
  )

  const withTimeout = Promise.race([
    current,
    new Promise<SyncResult>((_, reject) =>
      setTimeout(() => {
        const snap = getImapSyncProgressSnapshot()
        const inFlight =
          snap && snap.accountId === accountId
            ? ` inFlight=${JSON.stringify({
                phase: snap.phase,
                folder: snap.folder ?? null,
                provider: snap.provider,
                detail: snap.detail ?? null,
                staleMs: Date.now() - snap.updatedAt,
              })}`
            : ''
        reject(
          new Error(
            `syncAccountEmails timed out after ${Math.round(SYNC_ACCOUNT_EMAILS_MAX_MS / 1000)}s${inFlight}`,
          ),
        )
      }, SYNC_ACCOUNT_EMAILS_MAX_MS),
    ),
  ]).finally(() => {
    syncChainTimestamps.delete(accountId)
  })

  syncChains.set(accountId, withTimeout.then(() => undefined, () => undefined))
  return withTimeout
}

async function syncAccountEmailsImpl(
  db: any,
  options: SyncAccountOptions,
): Promise<SyncResult> {
  const { accountId, pullMore = false } = options
  console.error('[SYNC-IMPL] syncAccountEmailsImpl ENTRY:', accountId)
  const result: SyncResult = {
    ok: true,
    newMessages: 0,
    beapMessages: 0,
    plainMessages: 0,
    errors: [],
    newInboxMessageIds: [],
  }

  const pausedCfg = emailGateway.getAccountConfig(accountId)
  if (pausedCfg?.processingPaused === true) {
    emailDebugLog('[SYNC-DEBUG] syncAccountEmailsImpl skipped — processingPaused', { accountId })
    return {
      ...result,
      listedFromProvider: 0,
      skippedDuplicate: 0,
      skipReason: 'processing_paused',
    }
  }

  // Prompt 3 (A2 multi-machine): fetch-ownership gate — the SINGLE source of
  // truth (`resolveIngestionOwnership`, derived from the same topology as
  // `isOpaqueIngestionActive`). When a linked sandbox owns email ingestion, the
  // host does NOT read-poll: it performs NO list, NO detail fetch, NO parse —
  // raw untrusted mail never touches the host. The host keeps its send client
  // for outbound (unaffected). The sandbox node runs the poll (sandboxIngestion).
  // This is explicit and logged (which node owns ingestion, and why).
  const ownership = await resolveIngestionOwnershipWithLedger()
  if (ownership.thisNodeRole === 'host' && !ownership.hostShouldReadPoll) {
    if (await shouldHostTriggerDedicatedSandboxPoll(db, ownership)) {
      const triggered = await sendDedicatedSandboxIngestionPollTrigger(db, {
        accountId,
        pullMore: options.pullMore,
      })
      if (!triggered.ok) {
        console.warn(
          `[SyncOrchestrator] dedicated host trigger failed — ${triggered.code}: ${triggered.message}. account=${accountId}`,
        )
        return {
          ...result,
          ok: false,
          listedFromProvider: 0,
          skippedDuplicate: 0,
          skipReason: mapIngestionTriggerFailureSkipReason(triggered.code),
          errors: [triggered.message],
        }
      }
      const isPending = triggered.trigger.pollStatus === 'pending'
      console.log(
        `[SyncOrchestrator] dedicated host trigger ${isPending ? 'pending (sealed relay)' : 'ack'} — host did NOT read-poll. account=${accountId} ` +
          `request_id=${triggered.trigger.requestId}` +
          (isPending ? '' : ` fetched=${triggered.trigger.fetched} delivered=${triggered.trigger.delivered}`),
      )
      return {
        ...result,
        ok: true,
        listedFromProvider: 0,
        skippedDuplicate: 0,
        skipReason: isPending ? 'ingestion_trigger_pending' : 'ingestion_triggered_to_sandbox',
        ingestionPollTrigger: triggered.trigger,
      }
    }
    console.log(
      `[SyncOrchestrator] read-poll DISABLED — ${ownership.reason}. account=${accountId} (host keeps send client only)`,
    )
    return {
      ...result,
      listedFromProvider: 0,
      skippedDuplicate: 0,
      skipReason: 'ingestion_delegated_to_sandbox',
    }
  }

  if (await isDedicatedSandboxFetchNode(db)) {
    console.log(
      `[SyncOrchestrator] dedicated sandbox — host-triggered ingestion only; skipping self pull. account=${accountId}`,
    )
    return {
      ...result,
      listedFromProvider: 0,
      skippedDuplicate: 0,
      skipReason: INGESTION_HOST_TRIGGERED_ONLY_SKIP,
    }
  }

  try {
    const accountInfo = await emailGateway.getAccount(accountId)
    if (accountInfo?.provider === 'imap') {
      await maybeRunImapLegacyFolderConsolidation(db, accountId)
    }
    const accountCfg = emailGateway.getAccountConfig(accountId)
    setImapSyncProgress({
      accountId,
      provider: accountCfg?.provider ?? accountInfo?.provider ?? 'unknown',
      phase: 'preflight',
    })
    const windowDays = getEffectiveSyncWindowDays(accountCfg?.sync)
    const maxPerPull = getMaxMessagesPerPull(accountCfg?.sync)

    let windowStartIso: string | undefined
    if (windowDays > 0) {
      const d = new Date()
      d.setUTCDate(d.getUTCDate() - windowDays)
      windowStartIso = d.toISOString()
    }

    const stateRow = db.prepare('SELECT * FROM email_sync_state WHERE account_id = ?').get(accountId) as Record<string, unknown> | undefined
    const lastSyncAt = stateRow?.last_sync_at as string | undefined
    const lastUid = stateRow?.last_uid as string | undefined
    const syncCursor = stateRow?.sync_cursor as string | undefined

    const hasPriorSync = Boolean(lastSyncAt)
    const bootstrap = !hasPriorSync && !pullMore

    emailDebugLog('[SYNC-DEBUG] sync prefs + DB sync state', {
      accountId,
      provider: accountCfg?.provider,
      rawAccountSync: accountCfg?.sync ?? null,
      windowDays,
      windowStartIsoForBootstrap: windowStartIso ?? '(none — all time)',
      maxPerPull,
      last_sync_at: lastSyncAt ?? null,
      hasPriorSync,
      bootstrap,
      pullMore,
    })

    let listOptions: MessageSearchOptions

    if (pullMore) {
      const oldestLocal = getOldestInboxReceivedAtIso(db, accountId)
      if (!oldestLocal) {
        emailDebugLog(
          '[SYNC-DEBUG] list fetch NOT attempted: Pull More aborted — no local messages (oldest received_at)',
          { accountId },
        )
        result.errors.push('Pull More: no local messages — run Pull first.')
        result.ok = false
        result.listedFromProvider = 0
        console.error('SYNC_RETURN_LINE_399', accountId)
        return result
      }
      const t = new Date(oldestLocal).getTime()
      if (Number.isNaN(t)) {
        result.errors.push('Pull More: invalid oldest message date in local DB.')
        result.ok = false
        result.listedFromProvider = 0
        console.error('SYNC_RETURN_LINE_407', accountId)
        return result
      }
      const beforeIso = new Date(t - 1).toISOString()
      listOptions = {
        limit: 200,
        syncFetchAllPages: true,
        syncMaxMessages: maxPerPull,
        toDate: beforeIso,
      }
    } else if (bootstrap) {
      listOptions = {
        limit: 200,
        syncFetchAllPages: true,
        syncMaxMessages: maxPerPull,
        ...(windowStartIso ? { fromDate: windowStartIso } : {}),
      }
    } else {
      /**
       * Incremental: start slightly before `last_sync_at` so IMAP SINCE / Graph `ge` / Gmail `after:`
       * do not drop mail on the same clock tick as the anchor. Overlap rows dedupe via `existingIds`.
       */
      const overlapMs = 60_000
      const anchorMs = new Date(lastSyncAt as string).getTime()
      const incrementalFrom = Number.isNaN(anchorMs)
        ? (lastSyncAt as string)
        : new Date(anchorMs - overlapMs).toISOString()
      listOptions = {
        limit: 200,
        syncFetchAllPages: true,
        fromDate: incrementalFrom,
      }
    }

    emailDebugLog('[SYNC-DEBUG] listOptions for provider listMessages', {
      accountId,
      mode: pullMore ? 'pullMore' : bootstrap ? 'bootstrap' : 'incremental',
      last_sync_at_anchor: !pullMore && !bootstrap ? (lastSyncAt as string) : null,
      fromDate: listOptions.fromDate ?? null,
      toDate: listOptions.toDate ?? null,
      syncMaxMessages: listOptions.syncMaxMessages,
    })

    /** Hold during list + per-message fetch so remote mirror cannot move mail out of INBOX mid-pull. */
    let messages: Awaited<ReturnType<typeof emailGateway.listMessages>> = []
    let skippedDuplicate = 0
    let newCount = 0
    let beapCount = 0
    let plainCount = 0
    let lastUidSeen = lastUid
    let cursorSeen = syncCursor
    /** For post-pull IMAP summary log (inner `try` scope does not expose `pullFolders`). */
    let pullFoldersResolved: string[] = []
    let detailFetchOk = 0
    let detailFetchMiss = 0
    let loggedFirstFetchOk = false
    let detailFetchPhaseStartedAt = 0

    emailDebugLog('[SYNC-DEBUG] SyncPullLock before list+fetch', {
      accountId,
      pullLockAlreadyActive: isPullActive(accountId),
      note: 'isPullActive only defers remote-queue moves; sync still runs',
    })
    markPullActive(accountId)
    try {
      // Prompt 3 tripwire (defense-in-depth): if the ownership gate above is ever
      // bypassed by a regression, fail closed LOUDLY here — the host must never
      // list/fetch/parse untrusted mail while a linked sandbox owns ingestion.
      assertHostMayReadPoll('syncOrchestrator.list+fetch', ownership)
      const basePullLabels = accountCfg ? resolveImapPullFolders(accountCfg) : ['INBOX']
      let pullFolders: string[]
      if (accountCfg?.provider === 'imap') {
        const expandStarted = Date.now()
        setImapSyncProgress({
          accountId,
          provider: 'imap',
          phase: 'folder_expand',
          detail: `baseLabels=${basePullLabels.join(',')}`,
        })
        console.error(
          formatImapSyncPhaseLine('folder_expand_start', {
            accountId,
            provider: 'imap',
            timeoutMs: IMAP_SYNC_FOLDER_EXPAND_MS,
            basePullLabels,
          }),
        )
        const expandPromise = emailGateway.resolveImapPullFoldersExpanded(accountId, basePullLabels)
        const expandTimeout = new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `resolveImapPullFoldersExpanded timed out after ${IMAP_SYNC_FOLDER_EXPAND_MS / 1000}s (phase=folder_expand)`,
                ),
              ),
            IMAP_SYNC_FOLDER_EXPAND_MS,
          ),
        )
        try {
          pullFolders = await Promise.race([expandPromise, expandTimeout])
        } catch (e: any) {
          const expandMs = Date.now() - expandStarted
          const timedOut = /timed out/i.test(String(e?.message ?? ''))
          console.warn(
            formatImapSyncPhaseLine('folder_expand_fail', {
              accountId,
              expandMs,
              timedOut,
              error: String(e?.message ?? e),
            }),
          )
          console.warn('[SyncOrchestrator] resolveImapPullFoldersExpanded failed or timed out:', e?.message ?? e)
          pullFolders = basePullLabels
        }
        console.error(
          formatImapSyncPhaseLine('folder_expand_done', {
            accountId,
            expandMs: Date.now() - expandStarted,
            resolvedFolders: pullFolders,
            resolvedCount: pullFolders.length,
          }),
        )
      } else {
        pullFolders = basePullLabels
      }
      pullFoldersResolved = pullFolders
      emailDebugLog('[SYNC-DEBUG] resolved IMAP pull folder list (expanded)', {
        accountId,
        basePullLabels,
        pullFolders,
        provider: accountCfg?.provider ?? 'unknown',
      })
      if (accountCfg?.provider === 'imap' && pullFolders.length > 1) {
        const merged: SanitizedMessage[] = []
        const seen = new Set<string>()
        for (const folder of pullFolders) {
          try {
            const folderListStarted = Date.now()
            setImapSyncProgress({ accountId, provider: 'imap', phase: 'list_messages', folder })
            emailDebugLog('[SYNC-DEBUG] multi-folder listMessages fetch', { accountId, folder, listOptions })
            console.error('SYNC_LIST_CALL', accountId, folder)
            console.error('[SYNC-IMPL] about to call listMessages:', accountId)
            console.error(
              formatImapSyncPhaseLine('list_messages_start', {
                accountId,
                folder,
                timeoutMs: IMAP_SYNC_LIST_MESSAGES_MS,
              }),
            )
            const listPromise = emailGateway.listMessages(accountId, { ...listOptions, folder })
            const timeoutPromise = new Promise<never>((_, reject) =>
              setTimeout(
                () =>
                  reject(
                    new Error(
                      `listMessages timed out after ${IMAP_SYNC_LIST_MESSAGES_MS / 1000}s (phase=list_messages folder=${JSON.stringify(folder)})`,
                    ),
                  ),
                IMAP_SYNC_LIST_MESSAGES_MS,
              ),
            )
            const part = await Promise.race([listPromise, timeoutPromise])
            console.error(
              formatImapSyncPhaseLine('list_messages_done', {
                accountId,
                folder,
                listMs: Date.now() - folderListStarted,
                count: part.length,
              }),
            )
            for (const m of part) {
              const k = `${m.folder || folder}|${m.id}`
              if (seen.has(k)) continue
              seen.add(k)
              merged.push(m)
            }
            console.log(
              `[SyncOrchestrator] IMAP list folder=${JSON.stringify(folder)} → ${part.length} message(s) (merged ${merged.length} unique)`,
            )
          } catch (folderErr: any) {
            const msg = folderErr?.message ?? String(folderErr)
            const timedOut = /timed out/i.test(msg)
            console.warn(
              formatImapSyncPhaseLine('list_messages_fail', {
                accountId,
                folder,
                timedOut,
                error: msg,
              }),
            )
            result.errors.push(`listMessages ${folder}: ${msg}`)
            console.warn('[SyncOrchestrator] IMAP folder list failed:', folder, msg)
          }
        }
        messages = merged
      } else {
        const folder = pullFolders[0] || accountCfg?.folders?.inbox || accountInfo?.folders?.inbox || 'INBOX'
        const folderListStarted = Date.now()
        setImapSyncProgress({ accountId, provider: accountCfg?.provider ?? 'unknown', phase: 'list_messages', folder })
        emailDebugLog('[SYNC-DEBUG] single-folder listMessages fetch', { accountId, folder, listOptions })
        console.error('SYNC_LIST_CALL', accountId, folder)
        console.error('[SYNC-IMPL] about to call listMessages:', accountId)
        console.error(
          formatImapSyncPhaseLine('list_messages_start', {
            accountId,
            folder,
            timeoutMs: IMAP_SYNC_LIST_MESSAGES_MS,
          }),
        )
        const listPromise = emailGateway.listMessages(accountId, { ...listOptions, folder })
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `listMessages timed out after ${IMAP_SYNC_LIST_MESSAGES_MS / 1000}s (phase=list_messages folder=${JSON.stringify(folder)})`,
                ),
              ),
            IMAP_SYNC_LIST_MESSAGES_MS,
          ),
        )
        messages = await Promise.race([listPromise, timeoutPromise])
        console.error(
          formatImapSyncPhaseLine('list_messages_done', {
            accountId,
            folder,
            listMs: Date.now() - folderListStarted,
            count: messages.length,
          }),
        )
      }
      console.error('SYNC_LIST_RESULT', accountId, messages?.length)
      const existingIds = getExistingEmailMessageIds(db, accountId)
      skippedDuplicate = 0

      console.log(
        `[SyncOrchestrator] Provider returned ${messages.length} message(s) (bootstrap=${bootstrap}, pullMore=${pullMore}, fromDate=${listOptions.fromDate ?? 'none'}, toDate=${listOptions.toDate ?? 'none'}, pullFolders=${pullFolders.join(',')})`,
      )
      if (messages.length === 0) {
        emailDebugLog(
          '[SYNC-DEBUG] provider list returned 0 messages after fetch was attempted (not “skipped”) — check IMAP SEARCH/SINCE, folder path, or incremental last_sync_at window',
          { accountId, bootstrap, pullMore, last_sync_at_used: lastSyncAt ?? null },
        )
      }

      setImapSyncProgress({
        accountId,
        provider: accountCfg?.provider ?? 'unknown',
        phase: 'message_detail_fetch',
        detail: `toIngest=${messages.length}`,
      })
      detailFetchPhaseStartedAt = Date.now()

      // Prompt 1: resolve the host-inertness decision ONCE for this run, and the
      // session used to find the paired sandbox for the seam. When inert, the host
      // skips attachment pre-fetch and routes opaque bytes through the depackage
      // seam; without a session/sandbox the seam HELDs (fail closed), never parses.
      const opaqueIngestion = isOpaqueIngestionActive()
      let ingestionSession: SSOSession | null = options.session ?? null
      if (opaqueIngestion && !ingestionSession) {
        try {
          const hs = await import('../handshake/ipc')
          ingestionSession = (hs.getCurrentSession?.() as SSOSession | null) ?? null
        } catch {
          ingestionSession = null
        }
      }
      if (opaqueIngestion) {
        console.log(
          `[SyncOrchestrator] inert ingestion ACTIVE (blind courier) account=${accountId} sandboxSession=${ingestionSession ? 'present' : 'absent'}`,
        )
      }

      for (const msg of messages) {
        if (existingIds.has(msg.id)) {
          skippedDuplicate++
          continue
        }

        try {
          const detail = await emailGateway.getMessage(accountId, msg.id)
          if (!detail) {
            detailFetchMiss++
            result.errors.push(`Could not fetch message ${msg.id}`)
            continue
          }
          detailFetchOk++
          if (!loggedFirstFetchOk) {
            loggedFirstFetchOk = true
            emailDebugLog('[SYNC-DEBUG] first provider message body fetch succeeded', {
              accountId,
              messageId: msg.id,
            })
          }

          const attachments: Array<{ id: string; filename: string; mimeType: string; size: number; contentId?: string; content?: Buffer }> = []
          // Prompt 1 (host inertness): when inert ingestion is active, the host is a
          // blind courier — it does NOT list or download attachment bytes. The opaque
          // blob carries everything; the sandbox guest extracts attachments during
          // depackage. Only the legacy (no-sandbox / non-isolated) path pre-fetches.
          if (!opaqueIngestion) {
            // Always list attachments (Gmail/Outlook APIs). Empty list is harmless; IMAP may return [] until implemented.
            try {
              const attList = await emailGateway.listAttachments(accountId, msg.id)
              console.log(
                `[SyncOrchestrator] Attachments for ${msg.id}: ${attList.length} listed (detail flags hasAttachments=${detail.hasAttachments} count=${detail.attachmentCount})`,
              )
              for (const att of attList) {
                let content: Buffer | undefined
                try {
                  const buf = await emailGateway.fetchAttachmentBuffer(accountId, msg.id, att.id)
                  if (buf) content = buf
                } catch {
                  // Non-fatal: attachment without content still gets registered
                }
                attachments.push({
                  id: att.id,
                  filename: att.filename,
                  mimeType: att.mimeType,
                  size: att.size,
                  contentId: att.contentId,
                  content,
                })
              }
            } catch (attListErr: any) {
              console.warn(
                `[SyncOrchestrator] listAttachments failed for ${msg.id}:`,
                attListErr?.message ?? attListErr,
              )
            }
          }

          const rawMsg = mapToRawEmailMessage(detail, attachments, { provider: accountInfo?.provider })
          const routeResult = await detectAndRouteMessage(db, accountId, rawMsg, ingestionSession)

          newCount++
          result.newInboxMessageIds.push(routeResult.inboxMessageId)
          if (routeResult.type === 'beap') beapCount++
          else plainCount++

          if (newCount > 0 && newCount % 50 === 0) {
            console.log(
              `[SyncOrchestrator] Progress: ${newCount} ingested, ${skippedDuplicate} dupes, ${result.errors.length} errors, ${messages.length} listed`,
            )
          }

          if ((msg as any).uid) lastUidSeen = String((msg as any).uid)
        } catch (err: any) {
          result.errors.push(`${msg.id}: ${err?.message ?? 'Unknown error'}`)
          console.error('[SyncOrchestrator] Message processing error:', msg.id, err)
        }
      }
    } finally {
      markPullInactive(accountId)
    }

    result.newMessages = newCount
    result.beapMessages = beapCount
    result.plainMessages = plainCount
    result.listedFromProvider = messages.length
    result.skippedDuplicate = skippedDuplicate

    console.log(
      `[SyncOrchestrator] Ingested ${newCount} new message(s), skipped ${skippedDuplicate} duplicate id(s) already in inbox`,
    )

    const totalSynced = (stateRow?.total_synced as number | undefined) ?? 0
    const nextLastSyncAt = new Date().toISOString()
    const skipAdvanceLastSyncAt = shouldSkipAdvancingLastSyncAt({
      pullMore,
      listedFromProvider: messages.length,
      newIngestedCount: newCount,
    })

    if (accountCfg?.provider === 'imap') {
      const syncMode = pullMore ? 'pullMore' : bootstrap ? 'bootstrap' : 'incremental'
      console.error(
        '[IMAP-SYNC-SUMMARY]',
        JSON.stringify({
          accountId,
          provider: 'imap',
          folders: pullFoldersResolved,
          syncMode,
          windowDays,
          syncMaxMessages: listOptions.syncMaxMessages ?? null,
          fromDate: listOptions.fromDate ?? null,
          toDate: listOptions.toDate ?? null,
          last_sync_at_before: lastSyncAt ?? null,
          listed: messages.length,
          deduped: skippedDuplicate,
          fetch_ok: detailFetchOk,
          fetch_miss: detailFetchMiss,
          detail_fetch_ms: detailFetchPhaseStartedAt ? Date.now() - detailFetchPhaseStartedAt : 0,
          inserted: newCount,
          errorCount: result.errors.length,
          advance_last_sync_at: !skipAdvanceLastSyncAt,
        }),
      )
    }

    if (skipAdvanceLastSyncAt) {
      emailDebugWarn(
        '[SYNC-DEBUG] Sync returned 0 listed and 0 new — NOT advancing last_sync_at (retry same window on next pull).',
        { accountId, bootstrap, pullMore, listedFromProvider: messages.length, newMessagesIngested: newCount },
      )
    } else {
      emailDebugLog('[SYNC-DEBUG] updating last_sync_at after sync', {
        accountId,
        previous_last_sync_at: lastSyncAt ?? null,
        next_last_sync_at: nextLastSyncAt,
        listedFromProvider: messages.length,
        newMessagesIngested: newCount,
        bootstrap,
      })
    }

    const syncUpdates: EmailSyncStateUpdates = {
      ...(skipAdvanceLastSyncAt ? {} : { last_sync_at: nextLastSyncAt }),
      last_uid: lastUidSeen,
      sync_cursor: cursorSeen,
      total_synced: totalSynced + newCount,
      last_error: undefined,
      last_error_at: undefined,
    }
    updateSyncState(db, accountId, syncUpdates)

    notePullOutcomeForStuckDetection(accountId, {
      ok: true,
      lastSyncAtBeforeRun: lastSyncAt,
      listedFromProvider: messages.length,
      newMessages: newCount,
    })
  } catch (err: any) {
    result.ok = false
    const errMsg = err?.message ?? 'Sync failed'
    result.errors.push(errMsg)
    const snap = getImapSyncProgressSnapshot()
    if (snap?.accountId === accountId) {
      console.error(
        formatImapSyncPhaseLine('sync_impl_uncaught', {
          accountId,
          errMsg,
          timedOut: /timed out/i.test(errMsg),
          atPhase: snap.phase,
          folder: snap.folder ?? null,
        }),
      )
    }
    console.error('[SyncOrchestrator] syncAccountEmails error:', err)
    updateSyncState(db, accountId, {
      last_error: errMsg,
      last_error_at: new Date().toISOString(),
    })
    if (isLikelyEmailAuthError(errMsg)) {
      try {
        const accountCfg = emailGateway.getAccountConfig(accountId)
        const isImap = accountCfg?.provider === 'imap'
        const imapMsg = 'Authentication failed — check credentials'
        await emailGateway.updateAccount(accountId, {
          status: isImap ? 'auth_error' : 'error',
          lastError: isImap
            ? imapMsg
            : 'Not authenticated or session expired. Reconnect this account in Email settings.',
        })
        if (isImap) {
          broadcastImapCredentialError(accountId, imapMsg)
        }
      } catch (persistErr: any) {
        console.warn('[SyncOrchestrator] Could not persist account auth state:', persistErr?.message)
      }
    }
  } finally {
    clearImapSyncProgress()
  }

  const anyAuthErr = result.errors.some((e) => isLikelyEmailAuthError(e))
  if (anyAuthErr) {
    try {
      const accountCfg = emailGateway.getAccountConfig(accountId)
      const isImap = accountCfg?.provider === 'imap'
      const imapMsg = 'Authentication failed — check credentials'
      await emailGateway.updateAccount(accountId, {
        status: isImap ? 'auth_error' : 'error',
        lastError: isImap
          ? imapMsg
          : 'Not authenticated or session expired. Reconnect this account in Email settings.',
      })
      if (isImap) {
        broadcastImapCredentialError(accountId, imapMsg)
      }
    } catch (persistErr: any) {
      console.warn('[SyncOrchestrator] Could not persist account auth state (partial errors):', persistErr?.message)
    }
  } else if (result.ok) {
    try {
      const cfg = emailGateway.getAccountConfig(accountId)
      if (cfg?.status === 'auth_error') {
        await emailGateway.updateAccount(accountId, { status: 'active', lastError: undefined })
      }
    } catch {
      /* ignore */
    }
  }

  console.error('SYNC_RETURN_LINE_678', accountId)
  return result
}

/**
 * Start auto-sync polling loop for an account.
 */
export function startAutoSync(
  db: any,
  accountId: string,
  intervalMs: number = 300_000,
  /** Called after each tick (success or failure). On success: `result` is set; on throw/timeout: `err` set. */
  onSyncComplete?: (result: SyncResult | null, err?: unknown) => void,
  /** Resume background remote-queue drain when bounded inline drain does not finish. */
  getDbForRemoteDrain?: () => Promise<any> | any,
): { stop: () => void } {
  assertExternalMailNotParked('auto-sync loop')
  let timeoutId: ReturnType<typeof setTimeout> | null = null

  const tick = async () => {
    try {
      console.log('[AUTO_SYNC] Tick fired for account:', accountId)
      const row = db.prepare('SELECT auto_sync_enabled FROM email_sync_state WHERE account_id = ?').get(accountId) as { auto_sync_enabled?: number } | undefined
      if (row?.auto_sync_enabled !== 1) {
        scheduleNext()
        return
      }

      const accCfg = emailGateway.getAccountConfig(accountId)
      if (accCfg?.processingPaused === true) {
        scheduleNext()
        return
      }

      // Prompt 3 (A2): if THIS node is the sandbox that owns ingestion, run the
      // sandbox-side poll (its READ client fetches + depackages locally + returns
      // BEAP to the host) instead of the host gateway read-poll. Routed off the
      // SAME ownership single-source-of-truth as the host gate. Only engages under
      // a linked topology, so single-machine auto-sync is unchanged.
      const tickOwnership = await resolveIngestionOwnershipWithLedger()
      if (tickOwnership.sandboxShouldReadPoll) {
        if (await isDedicatedSandboxFetchNode(db)) {
          console.log(
            `[AUTO_SYNC] dedicated sandbox — host-triggered only; skipping self poll account=${accountId}`,
          )
          scheduleNext()
          return
        }
        try {
          const { runSandboxIngestionPoll } = await import('./sandboxIngestion')
          const { buildProductionSandboxIngestionDeps } = await import('./sandboxIngestionProduction')
          const sres = await runSandboxIngestionPoll({
            accountId,
            deps: buildProductionSandboxIngestionDeps(db),
          })
          console.log(
            `[AUTO_SYNC] sandbox-role poll account=${accountId} status=${sres.status} fetched=${sres.fetched} delivered=${sres.delivered} held=${sres.held}`,
          )
          if (onSyncComplete) onSyncComplete(null)
        } catch (err: any) {
          // Fail closed: a sandbox poll error NEVER falls back to host read-poll.
          console.warn('[AUTO_SYNC] sandbox-role poll error (fail closed):', err?.message)
          if (onSyncComplete) onSyncComplete(null, err)
        }
        scheduleNext()
        return
      }

      const result = await syncAccountEmails(db, { accountId })
      const beapDrained = await processPendingP2PBeapEmails(db)
      if (beapDrained > 0) notifyBeapInboxDashboard(null)
      try {
        if (result.newInboxMessageIds.length > 0) {
          enqueueRemoteOpsForLocalLifecycleState(db, result.newInboxMessageIds)
        }
        await drainOrchestratorRemoteQueueBounded(
          db,
          getDbForRemoteDrain ? { getDbForDrainContinue: getDbForRemoteDrain } : undefined,
        )
        if (getDbForRemoteDrain) scheduleOrchestratorRemoteDrain(getDbForRemoteDrain)
      } catch (e: any) {
        console.warn('[SyncOrchestrator] Post-sync remote drain:', e?.message)
        if (getDbForRemoteDrain) scheduleOrchestratorRemoteDrain(getDbForRemoteDrain)
      }
      if (onSyncComplete) onSyncComplete(result)
    } catch (err: any) {
      console.error('[SyncOrchestrator] Auto-sync tick error:', err?.message)
      if (onSyncComplete) onSyncComplete(null, err)
    }
    scheduleNext()
  }

  const scheduleNext = () => {
    timeoutId = setTimeout(tick, intervalMs)
  }

  tick()

  return {
    stop() {
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = null
      }
    },
  }
}
