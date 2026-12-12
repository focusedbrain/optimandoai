/**
 * TEST-ONLY: the sealed service RPC v3 pair (serviceRpcV3Pair) with both ledger rows made an
 * eligible same-principal host/sandbox pair for the Host AI policy gates
 * (assertRecordForServiceRpc / isHostSandboxPairEligible), plus seal helpers for Host AI inners.
 * Real WR-KEM/1 + WR-SIG/1 keys; nothing in the crypto path is mocked.
 */
import {
  sealServiceRpc,
  type SealedServiceRpcEnvelope,
  type ServiceRpcPurpose,
} from '../../serviceRpc/sealedServiceRpc'
import {
  HOST_DEVICE,
  PAIR_HID,
  SANDBOX_DEVICE,
  makeServiceRpcV3Pair,
  type ServiceRpcV3Pair,
} from '../../serviceRpc/__tests__/serviceRpcV3Pair'

export { HOST_DEVICE, PAIR_HID, SANDBOX_DEVICE }

const SAME_PRINCIPAL = JSON.stringify({
  email: 'owner@wrdesk.test',
  wrdesk_user_id: 'owner-user-1',
  iss: 'https://auth.wrdesk.com',
  sub: 'sub-owner-1',
})

function makeEligible(db: any): void {
  db.prepare(
    `UPDATE handshakes
        SET initiator_json = ?, acceptor_json = ?, handshake_type = 'internal',
            internal_coordination_identity_complete = 1, internal_coordination_repair_needed = 0
      WHERE handshake_id = ?`,
  ).run(SAME_PRINCIPAL, SAME_PRINCIPAL, PAIR_HID)
}

/** Pair whose rows pass the Host AI service-RPC policy gates on both devices. */
export function makeEligibleHostAiPair(): ServiceRpcV3Pair {
  const pair = makeServiceRpcV3Pair()
  makeEligible(pair.hostDb)
  makeEligible(pair.sandboxDb)
  return pair
}

/** Seal `inner` from `db`'s side to the peer, throwing on failure (test setup only). */
export function sealOrThrow(
  db: any,
  purpose: ServiceRpcPurpose,
  from: string,
  to: string,
  inner: Record<string, unknown>,
  now: number = Date.now(),
): SealedServiceRpcEnvelope {
  const r = sealServiceRpc(
    db,
    { handshake_id: PAIR_HID, sender_device_id: from, receiver_device_id: to, purpose, plaintextJson: inner },
    now,
  )
  if (!r.ok) throw new Error(`seal failed: ${r.code} ${r.message}`)
  return r.envelope
}
