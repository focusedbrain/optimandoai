/**
 * Shim for extension-chromium handshakeRpc — routes through Electron IPC
 * instead of chrome.runtime.sendMessage.
 */

import type { PrivacySettingsResult, PrivacySettingsValues } from '@shared/handshake/privacySettings'
import {
  peerKeyMaterialFromBackendRow,
  type HandshakeRecord,
  type HandshakeInitiateResponse,
  type HandshakeAcceptResponse,
  type HandshakeRefreshResponse,
  type HandshakeBuildForDownloadResponse,
} from '@ext/handshake/rpcTypes'

type LedgerParty = { email: string; wrdesk_user_id: string }

/**
 * Main-process `handshake:list` returns full ledger `HandshakeRecord` rows (initiator/acceptor,
 * snake_case peer key fields). Map to extension `HandshakeRecord` for `RecipientHandshakeSelect`.
 */
export function mapLedgerHandshakeToRpc(raw: unknown): HandshakeRecord {
  /** Ledger sometimes returns rows already flattened (counterparty_*, no initiator/acceptor). Never cast through
   *  without merging `peerKeyMaterialFromBackendRow`, or only-`peer_*_b64` rows lose X25519/PQ on the DTO. */
  if (typeof raw === 'object' && raw !== null && 'counterparty_email' in raw && !('initiator' in raw)) {
    const r = raw as Record<string, unknown>
    const keyMat = peerKeyMaterialFromBackendRow(r)
    const p2p = r.p2p_endpoint ?? r.p2pEndpoint
    return {
      ...(raw as object as HandshakeRecord),
      ...keyMat,
      p2pEndpoint: p2p === undefined || p2p === null ? null : (p2p as string),
    } as HandshakeRecord
  }

  const r = raw as {
    handshake_id: string
    state: HandshakeRecord['state']
    local_role: 'initiator' | 'acceptor'
    initiator: LedgerParty
    acceptor: LedgerParty | null
    relationship_id: string
    sharing_mode?: 'receive-only' | 'reciprocal' | null
    created_at: string
    activated_at?: string | null
    expires_at?: string | null
    p2p_endpoint?: string | null
    receiver_email?: string | null
    peer_x25519_public_key_b64?: string | null
    peer_mlkem768_public_key_b64?: string | null
    local_x25519_public_key_b64?: string | null
    same_principal?: boolean | null
    initiator_device_name?: string | null
    acceptor_device_name?: string | null
    initiator_device_role?: 'host' | 'sandbox' | null
    acceptor_device_role?: 'host' | 'sandbox' | null
    initiator_coordination_device_id?: string | null
    acceptor_coordination_device_id?: string | null
    internal_peer_device_id?: string | null
    internal_peer_device_role?: 'host' | 'sandbox' | null
    internal_peer_computer_name?: string | null
    internal_peer_pairing_code?: string | null
    internal_routing_key?: string | null
    internal_coordination_identity_complete?: boolean
    internal_coordination_repair_needed?: boolean
  }

  let counterparty_email = ''
  let counterparty_user_id = ''
  if (r.local_role === 'initiator') {
    if (r.acceptor) {
      counterparty_email = r.acceptor.email ?? ''
      counterparty_user_id = r.acceptor.wrdesk_user_id ?? ''
    } else {
      counterparty_email = (r.receiver_email ?? '').trim()
    }
  } else {
    counterparty_email = r.initiator?.email ?? ''
    counterparty_user_id = r.initiator?.wrdesk_user_id ?? ''
  }

  const keyMat = peerKeyMaterialFromBackendRow(r as unknown as Record<string, unknown>)

  return {
    handshake_id: r.handshake_id,
    state: r.state,
    local_role: r.local_role,
    counterparty_email,
    counterparty_user_id,
    relationship_id: r.relationship_id,
    sharing_mode: r.sharing_mode ?? undefined,
    created_at: r.created_at,
    activated_at: r.activated_at ?? undefined,
    expires_at: r.expires_at ?? null,
    ...keyMat,
    p2pEndpoint: r.p2p_endpoint ?? null,
    same_principal: r.same_principal === true,
    initiator_device_name: r.initiator_device_name ?? null,
    acceptor_device_name: r.acceptor_device_name ?? null,
    initiator_device_role: r.initiator_device_role ?? null,
    acceptor_device_role: r.acceptor_device_role ?? null,
    initiator_coordination_device_id: r.initiator_coordination_device_id ?? null,
    acceptor_coordination_device_id: r.acceptor_coordination_device_id ?? null,
    internal_peer_device_id: r.internal_peer_device_id ?? null,
    internal_peer_device_role: r.internal_peer_device_role ?? null,
    internal_peer_computer_name: r.internal_peer_computer_name ?? null,
    internal_peer_pairing_code: r.internal_peer_pairing_code ?? null,
    internal_routing_key: r.internal_routing_key ?? null,
    internal_coordination_identity_complete: r.internal_coordination_identity_complete,
    internal_coordination_repair_needed: r.internal_coordination_repair_needed,
  }
}

/**
 * Same filter mapping as extension `handshakeRpc.listHandshakes` (lines 88–99).
 * Preload passes this object to `ipcRenderer.invoke('handshake:list', arg)`; main wraps it as
 * `handleHandshakeRPC('handshake.list', { filter: arg }, db)` — so `arg` must be `{ state: 'ACTIVE' }`
 * (uppercase), not `{ state: 'active' }`, and "all" must omit state (undefined), not `{ state: 'all' }`.
 */
export async function listHandshakes(
  _filter?: 'active' | 'pending' | 'all',
): Promise<HandshakeRecord[]> {
  if (!window.handshakeView?.listHandshakes) return []

  const stateMap: Record<string, string | undefined> = {
    active: 'ACTIVE',
    pending: 'PENDING_ACCEPT',
    all: undefined,
  }
  const state = _filter ? stateMap[_filter] : undefined
  const ipcFilter = state !== undefined ? { state } : undefined

  const rows = await window.handshakeView.listHandshakes(ipcFilter)
  if (!Array.isArray(rows)) return []
  return rows.map(mapLedgerHandshakeToRpc)
}

export async function getHandshake(_handshakeId: string): Promise<HandshakeRecord> {
  throw new Error('getHandshake not available in Electron')
}

export async function initiateHandshake(
  receiverUserId: string,
  receiverEmail: string,
  fromAccountId: string,
  options?: {
    skipVaultContext?: boolean
    message?: string
    context_blocks?: Array<{ block_id: string; block_hash: string; type: string; content: string | Record<string, unknown>; scope_id?: string }>
    policy_selections?: { cloud_ai?: boolean; internal_ai?: boolean }
    /** H1: "Attach privacy information" (mutual agreements; off by default). */
    attach_privacy?: boolean
  },
): Promise<HandshakeInitiateResponse> {
  if (window.handshakeView?.initiateHandshake) {
    return window.handshakeView.initiateHandshake(
      receiverEmail || receiverUserId,
      fromAccountId,
      options as any,
    )
  }
  throw new Error('Handshake IPC not available')
}

export async function buildHandshakeForDownload(
  receiverEmail: string,
  fromAccountId: string,
  options?: {
    skipVaultContext?: boolean
    message?: string
    context_blocks?: Array<{ block_id: string; block_hash: string; type: string; content: string | Record<string, unknown>; scope_id?: string }>
    policy_selections?: { cloud_ai?: boolean; internal_ai?: boolean }
    /** H1: "Attach privacy information" (mutual agreements; off by default). */
    attach_privacy?: boolean
  },
): Promise<HandshakeBuildForDownloadResponse> {
  if (window.handshakeView?.buildForDownload) {
    return window.handshakeView.buildForDownload(
      receiverEmail,
      options as any,
    )
  }
  throw new Error('Handshake IPC not available')
}

export async function acceptHandshake(
  handshakeId: string,
  sharingMode: 'receive-only' | 'reciprocal',
  fromAccountId: string,
  contextOpts?: {
    context_blocks?: Array<{ block_id: string; block_hash: string; type: string; content: string | Record<string, unknown>; scope_id?: string; policy_mode?: 'inherit' | 'override'; policy?: { cloud_ai?: boolean; internal_ai?: boolean } }>
    profile_ids?: string[]
    profile_items?: Array<{ profile_id: string; policy_mode?: 'inherit' | 'override'; policy?: { cloud_ai?: boolean; internal_ai?: boolean } }>
    policy_selections?: { cloud_ai?: boolean; internal_ai?: boolean }
    /**
     * UX for internal pairing in `AcceptHandshakeModal` (host/sandbox). This is a **hint only**;
     * whether the handshake is internal same-principal is **authoritative in main** via persisted
     * `record.same_principal`. The shim does not use `device_role` as the final security decision.
     */
    device_name?: string
    device_role?: 'host' | 'sandbox'
    /** Staged Connect offer: hash of the preview the dialog rendered (required by main). */
    expected_preview_hash?: string
    /** H2: the acceptor's "Attach privacy information" switch. */
    attach_privacy?: boolean
  },
): Promise<HandshakeAcceptResponse> {
  if (!window.handshakeView?.acceptHandshake) throw new Error('Handshake IPC not available')
  // Keys are generated and kept in Electron main (per-handshake key sets); the renderer sends none.
  return window.handshakeView.acceptHandshake(handshakeId, sharingMode, fromAccountId, contextOpts)
}

export async function refreshHandshake(
  _handshakeId: string,
  _fromAccountId: string,
  _contextBlockProofs?: Array<{ block_id: string; block_hash: string }>,
): Promise<HandshakeRefreshResponse> {
  throw new Error('refreshHandshake not available in Electron')
}

export async function revokeHandshake(_handshakeId: string): Promise<{ status: string }> {
  throw new Error('revokeHandshake not available in Electron')
}

async function dashboardHandshakeRpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
  const fn = (window.handshakeView as any)?.vaultRpc
  if (typeof fn !== 'function') throw new Error(`${method} not available (handshakeView bridge missing)`)
  return (await fn({ method, params })) as T
}

/** Item I: the privacy settings for this side's offerings (no vault needed). */
export async function getPrivacyOfferingSettings(): Promise<PrivacySettingsResult> {
  return dashboardHandshakeRpc<PrivacySettingsResult>('handshake.privacySettings.get', { skipVaultContext: true })
}

/** Item I: save the privacy settings; main validates and computes the hashes. */
export async function savePrivacyOfferingSettings(config: Partial<PrivacySettingsValues>): Promise<PrivacySettingsResult> {
  return dashboardHandshakeRpc<PrivacySettingsResult>('handshake.privacySettings.save', { config, skipVaultContext: true })
}

export async function deleteHandshake(handshakeId: string): Promise<{ success: boolean; error?: string }> {
  const res = await window.handshakeView?.deleteHandshake(handshakeId)
  return res ?? { success: false, error: 'Handshake IPC not available' }
}

export interface PendingP2PBeapEntry {
  id: number
  handshake_id: string
  package_json: string
  created_at: string
}

export async function getPendingP2PBeapMessages(): Promise<PendingP2PBeapEntry[]> {
  const fn = (window.handshakeView as any)?.getPendingP2PBeapMessages
  if (typeof fn === 'function') {
    const res = await fn()
    return res?.items ?? res ?? []
  }
  return []
}

export async function ackPendingP2PBeap(id: number): Promise<void> {
  const fn = (window.handshakeView as any)?.ackPendingP2PBeap
  if (typeof fn === 'function') await fn(id)
}

export interface PendingPlainEmailEntry {
  id: number
  message_json: string
  account_id: string
  email_message_id: string
  created_at: string
}

export async function getPendingPlainEmails(): Promise<PendingPlainEmailEntry[]> {
  const fn = (window.handshakeView as any)?.getPendingPlainEmails
  if (typeof fn === 'function') {
    const res = await fn()
    return res?.items ?? res ?? []
  }
  return []
}

export async function ackPendingPlainEmail(id: number): Promise<void> {
  const fn = (window.handshakeView as any)?.ackPendingPlainEmail
  if (typeof fn === 'function') await fn(id)
}

/** Step 9: main builds, seals, signs and delivers a BEAP v3 package (`beap.composeAndSend`). */
export async function composeAndSendBeap(params: Record<string, unknown>): Promise<Record<string, unknown> & { success: boolean }> {
  const fn = (window.handshakeView as any)?.composeAndSend
  if (typeof fn === 'function') return fn(params)
  throw new Error('composeAndSend not available (handshakeView bridge missing)')
}

/** Step 10: main verifies, opens and stores an imported package (`beap.importPackage`). */
export async function importBeapPackage(
  packageJson: string,
  source: string,
): Promise<{ success: boolean; rowId?: string; quarantined?: boolean; code?: string; error?: string }> {
  const fn = (window.handshakeView as any)?.importBeapPackage
  if (typeof fn === 'function') return fn(packageJson, source)
  throw new Error('importBeapPackage not available (handshakeView bridge missing)')
}

/** Preflight for P2P send — aligns with main `handshake.checkSendReady`. */
export async function checkHandshakeSendReady(
  handshakeId: string,
): Promise<{ ready: boolean; error?: string; localX25519PublicKey?: string; hasStoredPrivateKey?: boolean }> {
  const fn = (window.handshakeView as any)?.checkHandshakeSendReady
  if (typeof fn === 'function') return fn(handshakeId)
  throw new Error('checkHandshakeSendReady not available (handshakeView bridge missing)')
}

export { listHandshakes as _sendHandshakeRpc }
