/**
 * context_sync content sealing (handshake v4, design 3.6): E2E encryption of
 * `context_blocks[].content` before it reaches any relay.
 *
 * The capsule's `context_blocks` stay content-free (proof-only: block_id/block_hash/type/
 * scope_id), and `core.context_blocks_sealed` is `{kem, nonce, ct}`: WR-KEM/1 to the peer's
 * pinned KEM set, context "context-sync/1|<handshake_id>|<seq>", label "context",
 * AAD = canonical {handshake_id, seq, capsule_type, kem}, AES-256-GCM over the block array.
 * The signature covers the ciphertext. The receiver verifies the signed wire against the
 * pinned signer BEFORE opening it (unsealContextSyncCapsuleIfNeeded) and checks every opened
 * block against its signed proof hash; the full enforcement then runs on the opened view
 * (processHandshakeCapsule is synchronous, AEAD open is not).
 *
 * Fail-closed: sealing/unsealing errors never fall back to plaintext.
 */

import { createCipheriv, randomBytes } from 'node:crypto'
import {
  b64uEncode,
  canonicalJsonBytes,
  decodeKemPublicKeys,
  kemEncapsulate,
  type KemBlockJson,
  type KemPublicKeysJson,
} from '@repo/wr-crypto'
import type { HandshakeRecord } from './types'
import { computeBlockHash, type ContextBlockForCommitment } from './contextCommitment'
import { verifyWireV4 } from './coreV4'
import { getHandshakePins } from './peerKeyPins'
import { openItemForHandshake } from './hybridKeyStore'
export type OpenContextSyncResult =
  | { readonly ok: true; readonly blocks: ReadonlyArray<{ block_id: string; content: Record<string, unknown> | string | null }> }
  | { readonly ok: false; readonly code: string; readonly message: string }

// ── Handshake v4 (WR-KEM/1) ───────────────────────────────────────────────────

export interface SealedContextV4 {
  kem: KemBlockJson
  nonce: string
  ct: string
}

export const CONTEXT_SYNC_KEM_LABEL = 'context'
export function contextSyncKemContext(handshakeId: string, seq: number): string {
  return `context-sync/1|${handshakeId}|${seq}`
}

function contextSyncAad(handshakeId: string, seq: number, kem: KemBlockJson): Record<string, unknown> {
  return { handshake_id: handshakeId, seq, capsule_type: 'context_sync', kem }
}

/**
 * Seal the content-bearing block list of a v4 context_sync to the peer's pinned KEM set.
 * Synchronous (emission runs inside synchronous enqueue paths): the KEM step is wr-crypto's,
 * the AEAD is AES-256-GCM from node:crypto with the format wr-crypto's openItem reads
 * (12-byte nonce, ciphertext || 16-byte tag, base64url).
 */
export function sealContextSyncV4(
  peerKem: KemPublicKeysJson,
  handshakeId: string,
  seq: number,
  blocks: ReadonlyArray<ContextBlockForCommitment>,
): SealedContextV4 {
  const plaintext = Buffer.from(
    JSON.stringify(
      blocks.map((b) => ({ block_id: b.block_id, block_hash: b.block_hash, type: b.type, scope_id: b.scope_id ?? null, content: b.content })),
    ),
    'utf8',
  )
  const { block, schedule } = kemEncapsulate(decodeKemPublicKeys(peerKem), contextSyncKemContext(handshakeId, seq))
  const aad = canonicalJsonBytes(contextSyncAad(handshakeId, seq, block) as any)
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', schedule.key(CONTEXT_SYNC_KEM_LABEL), nonce, { authTagLength: 16 })
  cipher.setAAD(aad)
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  return { kem: block, nonce: b64uEncode(new Uint8Array(nonce)), ct: b64uEncode(new Uint8Array(ct)) }
}

/** Open a v4 sealed block list with this side's KEM set; the AAD is rebuilt from the core. */
export async function openContextSyncV4(
  db: any,
  handshakeId: string,
  seq: number,
  sealed: SealedContextV4,
): Promise<OpenContextSyncResult> {
  let plaintext: Uint8Array
  try {
    const opened = await openItemForHandshake(
      db,
      handshakeId,
      { header: contextSyncAad(handshakeId, seq, sealed.kem), nonce: sealed.nonce, ct: sealed.ct },
      contextSyncKemContext(handshakeId, seq),
      CONTEXT_SYNC_KEM_LABEL,
    )
    plaintext = opened.plaintext
  } catch (err: any) {
    return { ok: false, code: 'E_CONTEXT_SYNC_OPEN', message: err?.code ?? 'cannot open sealed context' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(plaintext).toString('utf8'))
  } catch {
    return { ok: false, code: 'E_CONTEXT_SYNC_SEALED_PAYLOAD_MALFORMED', message: 'sealed context_sync payload is not valid JSON' }
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, code: 'E_CONTEXT_SYNC_SEALED_PAYLOAD_MALFORMED', message: 'sealed context_sync payload is not an array' }
  }
  const blocks: Array<{ block_id: string; content: Record<string, unknown> | string | null }> = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || typeof (item as any).block_id !== 'string') {
      return { ok: false, code: 'E_CONTEXT_SYNC_SEALED_PAYLOAD_MALFORMED', message: 'sealed context_sync block missing block_id' }
    }
    const content = (item as any).content
    blocks.push({ block_id: (item as any).block_id, content: content === null || content === undefined ? null : content })
  }
  return { ok: true, blocks }
}

/**
 * v4 receive gate: the wire must verify against the pinned signer before anything is opened.
 * Then every opened block must match a signed proof (same block_id and block_hash).
 */
async function unsealContextSyncV4(
  db: any,
  capsule: Record<string, unknown>,
  rawBlocks: Array<Record<string, unknown>>,
): Promise<
  | { readonly ok: true; readonly capsule: Record<string, unknown> }
  | { readonly ok: false; readonly code: 'CONTEXT_SYNC_UNSEAL_FAILED'; readonly message: string }
> {
  const fail = (message: string) => ({ ok: false as const, code: 'CONTEXT_SYNC_UNSEAL_FAILED' as const, message })
  const handshakeId = typeof capsule.handshake_id === 'string' ? capsule.handshake_id : ''
  const pins = handshakeId ? getHandshakePins(db, handshakeId) : null
  if (!pins?.peer_sig_kid || !pins.peer_sig_keys) return fail('no pinned peer signer: sealed context is not opened')
  const v = verifyWireV4(capsule.wire_v4, { sig_kid: pins.peer_sig_kid, sig_keys: pins.peer_sig_keys })
  if (!v.ok) return fail(`signature not verified (${v.reason}): sealed context is not opened`)
  const core = v.core as unknown as Record<string, unknown>
  if (core.capsule_type !== 'context_sync' || core.handshake_id !== handshakeId) return fail('core does not match the capsule')
  const sealed = core.context_blocks_sealed as SealedContextV4 | undefined
  if (!sealed) return fail('no sealed context in the signed core')
  const opened = await openContextSyncV4(db, handshakeId, core.seq as number, sealed)
  if (!opened.ok) return fail(`${opened.code}: ${opened.message}`)

  const proofs = new Map(rawBlocks.map((b) => [b.block_id as string, b.block_hash as string]))
  for (const b of opened.blocks) {
    const proof = proofs.get(b.block_id)
    if (!proof) return fail(`sealed block ${b.block_id} has no signed proof`)
    if (b.content !== null && computeBlockHash(b.content) !== proof) return fail(`sealed block ${b.block_id} does not match its proof`)
  }
  const contentByBlockId = new Map(opened.blocks.map((b) => [b.block_id, b.content]))
  const mergedBlocks = rawBlocks.map((b) => ({ ...b, content: contentByBlockId.get(b.block_id as string) ?? null }))
  return { ok: true, capsule: { ...capsule, context_blocks: mergedBlocks } }
}

/**
 * Shared receive-side gate: given a canonically-rebuilt `context_sync` capsule
 * (post Gate-2 `canonicalRebuild`), verify no plaintext content slipped through,
 * unseal `context_blocks_sealed` when present, and merge the recovered content
 * back into `context_blocks` (matched by `block_id`) for downstream
 * `ingestContextBlocks`. Fail-closed on any violation — never returns a capsule
 * with unverified content.
 *
 * No-op (returns the capsule unchanged) for every other `capsule_type`.
 */
export async function unsealContextSyncCapsuleIfNeeded(
  db: any,
  _getHandshakeRecordFn: (db: any, handshakeId: string) => HandshakeRecord | null,
  capsule: Record<string, unknown>,
): Promise<
  | { readonly ok: true; readonly capsule: Record<string, unknown> }
  | { readonly ok: false; readonly code: 'CONTEXT_SYNC_UNSEALED_REJECTED' | 'CONTEXT_SYNC_UNSEAL_FAILED'; readonly message: string }
> {
  if (capsule.capsule_type !== 'context_sync') {
    return { ok: true, capsule }
  }

  const rawBlocks = Array.isArray(capsule.context_blocks) ? (capsule.context_blocks as Array<Record<string, unknown>>) : []
  const hasPlaintextContent = rawBlocks.some((b) => b && b.content !== null && b.content !== undefined)
  if (hasPlaintextContent) {
    return {
      ok: false,
      code: 'CONTEXT_SYNC_UNSEALED_REJECTED',
      message: 'context_sync capsule carries plaintext context_blocks[].content — rejected (blind-courier invariant)',
    }
  }

  if (!('wire_v4' in capsule)) {
    return { ok: false, code: 'CONTEXT_SYNC_UNSEAL_FAILED', message: 'context_sync must be a v4 capsule' }
  }
  // No plaintext content (checked above) and nothing sealed: a proof-only context_sync.
  if (!capsule.context_blocks_sealed) return { ok: true, capsule }
  return unsealContextSyncV4(db, capsule, rawBlocks)
}
