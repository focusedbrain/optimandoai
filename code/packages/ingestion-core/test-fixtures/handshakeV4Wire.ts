/**
 * Test fixture: wrap a flat handshake test capsule into a STRUCTURALLY valid handshake v4 wire
 * (random, well-formed key sets and signatures). Relays only check structure; nothing here
 * verifies. For relay and routing tests only, never for signature tests.
 */
import { randomBytes } from 'node:crypto'

const b64u = (n: number) => randomBytes(n).toString('base64url')
const hex32 = () => randomBytes(32).toString('hex')

const LEGACY = new Set([
  'capsule_hash',
  'sender_signature',
  'countersigned_hash',
  'sender_public_key',
  'sender_x25519_public_key_b64',
  'sender_mlkem768_public_key_b64',
  'wr_canonical_v3',
  'prev_hash',
  'schema_version',
])

export function toV4Wire(flat: Record<string, unknown>): Record<string, unknown> {
  const type = String(flat.capsule_type)
  const first = type === 'initiate' || type === 'accept'
  const core: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(flat)) if (!LEGACY.has(k) && v !== undefined) core[k] = v
  Object.assign(core, {
    version: 4,
    capsule_type: type,
    relationship_id: typeof flat.relationship_id === 'string' ? flat.relationship_id : 'rel-test',
    sender_id: typeof flat.sender_id === 'string' ? flat.sender_id : 'user-test',
    seq: first ? 0 : typeof flat.seq === 'number' && flat.seq > 0 ? flat.seq : 1,
    timestamp: typeof flat.timestamp === 'string' ? flat.timestamp : new Date().toISOString(),
    nonce: hex32(),
    prev_core_hash: first ? null : hex32(),
    sig_suite: 'WR-SIG-ED25519-MLDSA65-v1',
    sig_kid: b64u(16),
    ...(first
      ? { sig_keys: { ed25519: b64u(32), mldsa65: b64u(1952) }, kem_keys: { x25519: b64u(32), mlkem768: b64u(1184) } }
      : {}),
    ...(type === 'accept' ? { initiate_core_hash: hex32() } : {}),
  })
  return { capsule_type: type, core, sig: { ed25519: b64u(64), mldsa65: b64u(3309) } }
}

/** JSON string variant for tests that post bodies. */
export function toV4WireJson(flatJson: string): string {
  return JSON.stringify(toV4Wire(JSON.parse(flatJson) as Record<string, unknown>))
}
