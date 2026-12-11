/**
 * Validates a stored WR Chat Host AI selection against the handshakes that are active NOW.
 *
 * A host route id (`host-internal:<hid>:<model>`) names one internal handshake. When that handshake
 * is no longer active (re-paired, revoked, replaced), the id is stale: sending with it ends in
 * `NO_ACTIVE_INTERNAL_HOST_HANDSHAKE` ("No Host is paired for this account"), although another
 * handshake to the same Host may be active. Before a stored selection is used it is checked here:
 *   - its handshake is still listed           → keep it (model-level hygiene is `wrChatSelectionHygiene`);
 *   - another listed handshake reaches the same Host device → switch to that row;
 *   - otherwise                               → clear it and keep the real reason for the user.
 *
 * The rows come from the Electron `llm.status` list, which contains Host rows only for ACTIVE
 * internal handshakes. Until a list has been loaded (`noteWrChatSelectorRowsForSelectionCheck`),
 * nothing is known and selections are kept unchanged.
 */

import { parseAnyHostInferenceModelId } from './hostInferenceRouteIds'

export type WrChatStoredSelectionRow = {
  name: string
  hostAi?: boolean
  isHostActiveModel?: boolean
  /** Coordination device id of the Host the row reaches (host rows only). */
  hostDeviceId?: string
}

export type StoredHostSelectionCheck =
  | { action: 'keep' }
  | { action: 'switch'; modelId: string; hostDeviceId: string; fromHandshakeId: string; toHandshakeId: string }
  | { action: 'clear'; fromHandshakeId: string; message: string }

function shortHandshake(hid: string): string {
  return hid.length > 11 ? hid.slice(0, 11) : hid
}

function hostRows(rows: readonly WrChatStoredSelectionRow[]) {
  const out: Array<{ row: WrChatStoredSelectionRow; handshakeId: string; model: string | undefined }> = []
  for (const row of rows) {
    const parsed = parseAnyHostInferenceModelId(row.name)
    if (!parsed) continue
    out.push({ row, handshakeId: parsed.handshakeId, model: parsed.model })
  }
  return out
}

/** Pure check of one stored selection against the current selector rows. */
export function checkStoredHostSelection(args: {
  surface: string
  storedId: string
  rows: readonly WrChatStoredSelectionRow[]
  /** The Host device the selection was made for, when it was recorded. */
  storedHostDeviceId?: string | null
}): StoredHostSelectionCheck {
  const storedId = String(args.storedId ?? '').trim()
  const parsed = parseAnyHostInferenceModelId(storedId)
  if (!parsed) return { action: 'keep' }

  const hosts = hostRows(args.rows)
  if (hosts.some((h) => h.handshakeId === parsed.handshakeId)) return { action: 'keep' }

  const device = String(args.storedHostDeviceId ?? '').trim()
  if (device) {
    const sameDevice = hosts.filter((h) => String(h.row.hostDeviceId ?? '').trim() === device)
    if (sameDevice.length > 0) {
      const pick =
        (parsed.model ? sameDevice.find((h) => h.model === parsed.model) : undefined) ??
        sameDevice.find((h) => h.row.isHostActiveModel === true) ??
        sameDevice[0]!
      console.log(
        `[WRCHAT_SELECTION_STALE_HANDSHAKE] ${JSON.stringify({
          surface: args.surface,
          action: 'switch',
          stored_handshake: parsed.handshakeId,
          to_handshake: pick.handshakeId,
          host_device: device,
        })}`,
      )
      return {
        action: 'switch',
        modelId: pick.row.name,
        hostDeviceId: device,
        fromHandshakeId: parsed.handshakeId,
        toHandshakeId: pick.handshakeId,
      }
    }
  }

  const hs = shortHandshake(parsed.handshakeId)
  const message =
    hosts.length === 0
      ? `The selected Host AI model belongs to handshake ${hs}, which is no longer active, and no active internal handshake with a Host is available on this device. Pair the Host again, then select Host AI in the model menu.`
      : `The selected Host AI model belongs to handshake ${hs}, which is no longer active. Select Host AI again in the model menu.`
  console.log(
    `[WRCHAT_SELECTION_STALE_HANDSHAKE] ${JSON.stringify({
      surface: args.surface,
      action: 'clear',
      stored_handshake: parsed.handshakeId,
      host_device_known: device.length > 0,
      active_host_rows: hosts.length,
    })}`,
  )
  return { action: 'clear', fromHandshakeId: parsed.handshakeId, message }
}

// ── Last loaded list + the reason a selection was cleared (per extension page) ──

let knownRows: WrChatStoredSelectionRow[] | null = null
let staleReason: string | null = null

/** Record the selector rows of the last successful `llm.status` load. */
export function noteWrChatSelectorRowsForSelectionCheck(rows: readonly WrChatStoredSelectionRow[]): void {
  knownRows = rows.map((r) => ({ ...r }))
}

/**
 * Check a stored selection against the last loaded list. Returns the id to use (the same id, or the
 * switched row), or `null` when it was cleared — the reason is then available from
 * {@link peekStaleHostSelectionReason}. Without a loaded list the id is returned unchanged.
 */
export function validateStoredHostSelection(
  surface: string,
  storedId: string,
  storedHostDeviceId?: string | null,
): { modelId: string; hostDeviceId?: string } | null {
  const id = String(storedId ?? '').trim()
  if (!id || knownRows === null) return { modelId: id }
  const r = checkStoredHostSelection({ surface, storedId: id, rows: knownRows, storedHostDeviceId })
  if (r.action === 'keep') return { modelId: id }
  if (r.action === 'switch') {
    staleReason = null
    return { modelId: r.modelId, hostDeviceId: r.hostDeviceId }
  }
  staleReason = r.message
  return null
}

/** Host device id of a listed row (used when a selection is persisted). */
export function hostDeviceIdForRow(modelId: string): string | undefined {
  const row = knownRows?.find((r) => r.name === modelId)
  const d = String(row?.hostDeviceId ?? '').trim()
  return d || undefined
}

export function noteStaleHostSelectionReason(message: string | null): void {
  staleReason = message
}

/** Why the last stored Host selection was cleared, if it was (shown instead of "no model"). */
export function peekStaleHostSelectionReason(): string | null {
  return staleReason
}

export function resetWrChatStoredHostSelectionForTests(): void {
  knownRows = null
  staleReason = null
}
