/**
 * Redacted handshake view: the only shape in which a handshake record leaves the main process
 * (handshake.get / handshake.list / handshake.queryStatus over IPC, WebSocket and VAULT_RPC, and
 * GET /api/handshake/status/:id and /api/handshake/list).
 *
 * HandshakeView has no secret members at all, so returning a raw HandshakeRecord where a view is
 * expected is a compile error, and toHandshakeView copies everything except the secrets. Private
 * keys and P2P bearer tokens stay in main; the hybrid seeds never leave hybridKeyStore.ts.
 */
import type { HandshakeRecord } from './types'
import { getHandshakeStepIssue, type HandshakeStepIssue } from './handshakeStepIssues'
import { getHandshakePrivacyBlocks, type HandshakePrivacyBlocks } from './privacyRecord'

/** Members of HandshakeRecord that must never cross the main-process boundary. */
export const HANDSHAKE_SECRET_FIELDS = [
  'local_private_key',
  'local_x25519_private_key_b64',
  'local_mlkem768_secret_key_b64',
  'local_p2p_auth_token',
  'counterparty_p2p_token',
] as const satisfies ReadonlyArray<keyof HandshakeRecord>

type SecretField = (typeof HANDSHAKE_SECRET_FIELDS)[number]

/** A HandshakeRecord without its secret members; the secret keys are typed `never`. */
export type HandshakeView = Omit<HandshakeRecord, SecretField> & { readonly [K in SecretField]?: never } & {
  /** A background step of this handshake failed and nothing else reports it (see handshakeStepIssues). */
  step_issue?: HandshakeStepIssue | null
  /**
   * H3: the signed privacy blocks of both sides, read-only, as kept on the row (privacyRecord).
   * Present only when the caller passed the DB; absent blocks are null.
   */
  privacy_blocks?: HandshakePrivacyBlocks
}

export interface HandshakeViewOptions {
  /** Ledger DB: when given, the view carries privacy_blocks. */
  db?: unknown
}

export function toHandshakeView(record: HandshakeRecord, opts?: HandshakeViewOptions): HandshakeView
export function toHandshakeView(record: HandshakeRecord | null | undefined, opts?: HandshakeViewOptions): HandshakeView | null
export function toHandshakeView(record: HandshakeRecord | null | undefined, opts?: HandshakeViewOptions): HandshakeView | null {
  if (!record) return null
  const view: Record<string, unknown> = { ...record }
  for (const field of HANDSHAKE_SECRET_FIELDS) delete view[field]
  const issue = getHandshakeStepIssue(record.handshake_id)
  if (issue) view.step_issue = issue
  if (opts?.db) {
    try {
      view.privacy_blocks = getHandshakePrivacyBlocks(opts.db, record.handshake_id)
    } catch { /* a row the DB does not hold (a staged offer): no blocks */ }
  }
  return view as unknown as HandshakeView
}

export function toHandshakeViews(records: ReadonlyArray<HandshakeRecord>, opts?: HandshakeViewOptions): HandshakeView[] {
  return records.map((r) => toHandshakeView(r, opts))
}
