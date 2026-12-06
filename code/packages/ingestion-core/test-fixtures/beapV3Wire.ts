/**
 * Synthetic BEAP v3 packages (shape only, no real signature or ciphertext) for relay and
 * ingestion-core structure tests. Real packages are built and opened in electron main beap/beapV3.ts.
 */
import { randomBytes } from 'node:crypto'

const b64u = (n: number) => randomBytes(n).toString('base64url')

export function syntheticQBeapV3(handshakeId: string, purpose: 'message' | 'sandbox_clone' = 'message'): Record<string, unknown> {
  return {
    header: {
      version: 3,
      encoding: 'qBEAP',
      package_id: b64u(16),
      created_at: 1765000000000,
      handshake_id: handshakeId,
      purpose,
      kem: { suite: 'WR-KEM-X25519-MLKEM768-v1', eph: b64u(32), ct: b64u(1088) },
      size_limits: { chunk_bytes: 262144, max_plain_bytes: 7340032 },
      template_hash: b64u(32),
      policy_hash: b64u(32),
    },
    payload: { chunks: [{ nonce: b64u(12), ct: b64u(40) }], ct_sha256: [b64u(32)], plain_bytes: 24 },
    artefacts: [],
    inner: { nonce: b64u(12), ct: b64u(40) },
    sig_suite: 'WR-SIG-ED25519-MLDSA65-v1',
    sig_kid: b64u(16),
    sig: { ed25519: b64u(64), mldsa65: b64u(3309) },
  }
}

export function syntheticPBeapV3(handshakeId: string): Record<string, unknown> {
  return {
    header: {
      version: 3,
      encoding: 'pBEAP',
      package_id: b64u(16),
      created_at: 1765000000000,
      signer: { kind: 'handshake', handshake_id: handshakeId },
      template_hash: b64u(32),
      policy_hash: b64u(32),
    },
    payload: { text: 'public text', processing_events: [] },
    artefacts: [],
    sig_suite: 'WR-SIG-ED25519-MLDSA65-v1',
    sig_kid: b64u(16),
    sig: { ed25519: b64u(64), mldsa65: b64u(3309) },
  }
}
