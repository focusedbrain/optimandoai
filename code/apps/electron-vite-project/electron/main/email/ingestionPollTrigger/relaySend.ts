/**
 * Sealed service-RPC send via the coordination relay (all flows, both directions).
 * The signed v3 envelope is the capsule body, unchanged (sealedServiceRpc.ts).
 * INV-ENCRYPT: inner JSON sealed before POST; relay sees routing + ciphertext only.
 * INV-RELAY-BLIND: no decryption on this path — structure + identity routing only.
 */

import type { HandshakeRecord } from '../../handshake/types'
import { sendCapsuleViaCoordination, type SendCapsuleResult } from '../../handshake/p2pTransport'
import { getCoordinationOidcToken } from '../../handshake/ipc'
import { getP2PConfig } from '../../p2p/p2pConfig'
import { normalizeCoordinationUrlForLocalDial } from '../../p2p/coordinationUrlLocalDial'
import type { SealedServiceRpcEnvelope } from '../../serviceRpc/sealedServiceRpc'

export type SealedRelaySendResult = { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string }

export type SealedRelayCapsuleSender = (
  capsule: object,
  coordinationUrl: string,
  oidcToken: string,
  queueHandshakeId: string,
  db?: unknown,
) => Promise<SendCapsuleResult>

export type CoordinationOidcTokenProvider = () => Promise<string | null>

export async function sendSealedServiceRpcViaCoordinationRelay(
  db: unknown,
  record: HandshakeRecord,
  envelope: SealedServiceRpcEnvelope,
  deps: {
    sendCapsule?: SealedRelayCapsuleSender
    getOidcToken?: CoordinationOidcTokenProvider
  } = {},
): Promise<SealedRelaySendResult> {
  const sendCapsule = deps.sendCapsule ?? sendCapsuleViaCoordination
  const getOidcToken = deps.getOidcToken ?? getCoordinationOidcToken

  const cfg = getP2PConfig(db as never)
  const coordUrl = normalizeCoordinationUrlForLocalDial(cfg.coordination_url?.trim() ?? '')
  if (!cfg.use_coordination || !coordUrl) {
    return {
      ok: false,
      code: 'E_INGESTION_POLL_RELAY_UNAVAILABLE',
      message: 'coordination relay not configured — cannot send sealed service RPC',
    }
  }

  const token = await getOidcToken()
  if (!token?.trim()) {
    return {
      ok: false,
      code: 'E_INGESTION_POLL_AUTH',
      message: 'coordination OIDC token missing — cannot send sealed service RPC',
    }
  }

  const result = await sendCapsule(envelope, coordUrl, token.trim(), record.handshake_id, db)

  if (result.localRelayValidationFailed) {
    return {
      ok: false,
      code: 'E_INGESTION_POLL_PROTOCOL',
      message: result.localRelayValidation?.message ?? 'local relay validation blocked sealed send',
    }
  }

  if (!result.success) {
    const status = result.statusCode
    if (status === 401 || status === 403) {
      return {
        ok: false,
        code: 'E_INGESTION_POLL_AUTH',
        message: result.error ?? `relay rejected sealed send (HTTP ${String(status)})`,
      }
    }
    return {
      ok: false,
      code: 'E_INGESTION_POLL_LINK_DOWN',
      message: result.error ?? 'relay POST failed for sealed service RPC',
    }
  }

  return { ok: true }
}
