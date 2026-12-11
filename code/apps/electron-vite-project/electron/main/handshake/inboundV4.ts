/**
 * Handshake v4 receipt in enforcement (design 4.2): the checks that replace the legacy capsule
 * hash, Ed25519 signature, countersignature and v3 envelope for a v4 capsule.
 *
 *  1. The validated object carries the original wire (`wire_v4`) and schema_version 4.
 *  2. Signature: initiate and accept under their own published key set (kid bound), every later
 *     capsule under the peer signer set pinned on the row. A capsule of this side's own (the
 *     acceptor self-ingests its accept) is recognised by its kid and never pinned as the peer.
 *  3. capsule_hash is the core hash, and every field of the validated view equals the rebuild of
 *     the signed core (only context_blocks[].content may differ: it is filled in by unsealing).
 *  4. Accept: initiate_core_hash equals the initiate hash stored on this row.
 *  5. Accept from the peer: an existing peer pin must hold the same kid (no silent re-pin).
 *  6. Nonce freshness: a known nonce with a different core hash is a replay.
 */
import { checkAndRecordNonce, WR_CORE_NONCE_SCOPE } from './nonceStore'
import { canonicalRebuild } from './canonicalRebuild'
import { verifyWireV4, type PeerKeysV4 } from './coreV4'
import { checkAcceptPrivacy, checkOfferingPrivacy, type HandshakeKindForPrivacy } from './privacyBlock'
import { getHandshakePrivacyBlocks } from './privacyRecord'
import { getHandshakePins, type HandshakePins } from './peerKeyPins'
import { ReasonCode, type HandshakeRecord, type VerifiedCapsuleInput } from './types'
import type { KemPublicKeysJson, SignerPublicKeysJson } from '@repo/wr-crypto'

export type InboundV4Result =
  | {
      ok: true
      coreHash: string
      /** The capsule is this side's own (acceptor self-ingest of its accept). */
      own: boolean
      /** First contact from the peer: key sets to pin. */
      peerKeys: PeerKeysV4 | null
      nextSig: { sig_kid: string; sig_keys: SignerPublicKeysJson } | null
      newKem: { kem_kid: string; kem_keys: KemPublicKeysJson } | null
      pinnedSigKid: string | null
    }
  | { ok: false; reason: ReasonCode; step: string; detail: string }

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v)
}

function withoutContent(blocks: unknown): unknown {
  if (!Array.isArray(blocks)) return blocks
  return blocks.map((b) => {
    if (!b || typeof b !== 'object') return b
    const { content: _c, ...rest } = b as Record<string, unknown>
    return rest
  })
}

/** Every field of `capsuleObj` equals the rebuild of the signed core (context content aside). */
function viewMatchesWire(capsuleObj: Record<string, unknown>, wire: unknown): string | null {
  const rebuilt = canonicalRebuild({ wire_v4: wire })
  if (!rebuilt.ok) return `rebuild:${rebuilt.reason}`
  const expected = rebuilt.capsule as unknown as Record<string, unknown>
  const keys = new Set([...Object.keys(expected), ...Object.keys(capsuleObj)])
  for (const k of keys) {
    if (k === 'wire_v4') continue
    const a = k === 'context_blocks' ? withoutContent(capsuleObj[k]) : capsuleObj[k]
    const b = k === 'context_blocks' ? withoutContent(expected[k]) : expected[k]
    if (stable(a) !== stable(b)) return `field:${k}`
  }
  return null
}

/** Kind of the initiate a row was formed from: recorded at formation; same_principal as fallback. */
function initiateKindForRow(db: any, handshakeId: string, record: HandshakeRecord | null): HandshakeKindForPrivacy {
  if (record?.same_principal === true) return 'internal'
  try {
    const kind = getHandshakePrivacyBlocks(db, handshakeId).offering_kind
    if (kind) return kind
  } catch { /* rows without the columns: mutual */ }
  return 'mutual'
}

export function verifyInboundV4(
  db: any,
  input: VerifiedCapsuleInput,
  capsuleObj: Record<string, unknown>,
  record: HandshakeRecord | null,
): InboundV4Result {
  const fail = (reason: ReasonCode, step: string, detail: string): InboundV4Result => ({ ok: false, reason, step, detail })
  const wire = capsuleObj?.wire_v4
  if (input.schema_version !== 4 || !wire) return fail(ReasonCode.SIGNATURE_INVALID, 'v4_wire', 'schema 4 requires the signed wire')

  const pins: HandshakePins | null = record ? getHandshakePins(db, input.handshake_id) : null
  const type = input.capsuleType
  const firstContact = type === 'handshake-initiate' || type === 'handshake-accept'
  const pinned = pins?.peer_sig_kid && pins.peer_sig_keys ? { sig_kid: pins.peer_sig_kid, sig_keys: pins.peer_sig_keys } : null

  const v = verifyWireV4(wire, firstContact ? null : pinned)
  if (!v.ok) return fail(ReasonCode.SIGNATURE_INVALID, 'v4_signature', v.reason)
  if (v.coreHash !== input.capsule_hash) return fail(ReasonCode.HASH_INTEGRITY_FAILURE, 'v4_core_hash', 'capsule_hash is not the core hash')
  const mismatch = viewMatchesWire(capsuleObj, wire)
  if (mismatch) return fail(ReasonCode.SIGNATURE_INVALID, 'v4_view', mismatch)

  const own = !!pins?.local_sig_kid && v.core.sig_kid === pins.local_sig_kid

  if (type === 'handshake-initiate') {
    const privacy = checkOfferingPrivacy(v.core as unknown as Record<string, unknown>)
    if (!privacy.ok) return fail(ReasonCode.PRIVACY_BLOCK_INVALID, 'v4_privacy_block', privacy.reason)
  }

  if (type === 'handshake-accept') {
    const expected = pins?.initiate_core_hash
    if (!expected || v.core.initiate_core_hash !== expected) {
      return fail(ReasonCode.COUNTERSIGNATURE_INVALID, 'v4_initiate_binding', 'accept does not bind the initiate on this row')
    }
    if (!own && pins?.peer_sig_kid && v.peerKeys && pins.peer_sig_kid !== v.peerKeys.sig_kid) {
      return fail(ReasonCode.SIGNATURE_INVALID, 'v4_pin_conflict', 'peer key set differs from the pinned one')
    }
    // H2: the acceptor's optional block, by the kind of the initiate this row was formed from.
    const privacy = checkAcceptPrivacy(v.core as unknown as Record<string, unknown>, initiateKindForRow(db, input.handshake_id, record))
    if (!privacy.ok) return fail(ReasonCode.PRIVACY_BLOCK_INVALID, 'v4_accept_privacy_block', privacy.reason)
  }

  const nonce = checkAndRecordNonce(db, WR_CORE_NONCE_SCOPE, input.nonce, v.coreHash)
  if (!nonce.ok) return fail(ReasonCode.NONCE_REPLAY, 'core_nonce_replay', 'nonce seen with another core')

  return {
    ok: true,
    coreHash: v.coreHash,
    own,
    peerKeys: own ? null : v.peerKeys,
    nextSig: v.nextSig,
    newKem: v.newKem,
    pinnedSigKid: pinned?.sig_kid ?? null,
  }
}
