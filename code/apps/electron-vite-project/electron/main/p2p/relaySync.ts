/**
 * Relay Sync — Register handshakes with remote relay or optirando.com Coordination Service.
 *
 * When use_coordination: register with coordination service (OIDC auth).
 * When relay_mode=remote: register with own relay (Bearer secret).
 */

import { getP2PConfig } from './p2pConfig'
import { getHandshakeRecord } from '../handshake/db'
import { logHandshakeKeyBinding } from '../handshake/keyBindingDebug'
import { requestCoordinationFlushQueued } from './coordinationFlushQueued'
import { relayWireContractRefusal } from './relayWireContractState'

/** Decode JWT payload for debug — returns aud value or null */
function decodeJwtAud(token: string): string | string[] | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const json = Buffer.from(parts[1], 'base64url').toString('utf8')
    const payload = JSON.parse(json) as Record<string, unknown>
    return (payload.aud as string | string[] | null) ?? null
  } catch {
    return null
  }
}

/** Decode JWT sub claim for diagnostics — never logs the full token */
function decodeJwtSub(token: string): string {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return 'MALFORMED'
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>
    return typeof payload.sub === 'string' ? payload.sub : 'NO_SUB'
  } catch {
    return 'DECODE_FAILED'
  }
}

export async function registerHandshakeWithRelay(
  db: any,
  handshakeId: string,
  expectedToken: string,
  counterpartyEmail: string,
  getOidcToken?: () => Promise<string | null>,
  handshakeDetails?: {
    initiator_user_id: string
    acceptor_user_id: string
    initiator_email?: string
    acceptor_email?: string
    /** Optional — same-user / internal relay routing; omit for cross-party (unchanged). */
    initiator_device_id?: string
    /** Optional — same-user / internal relay routing; omit for cross-party (unchanged). */
    acceptor_device_id?: string
    /** Profile-derived same-principal parameter (Q9) — emitted to the relay as the legacy wire field. */
    same_principal?: boolean
  },
): Promise<{ success: boolean; error?: string; wireContractMismatch?: boolean }> {
  if (!db) return { success: false, error: 'No database' }
  const wireRefusal = relayWireContractRefusal()
  if (wireRefusal) return { success: false, error: wireRefusal.message, wireContractMismatch: true }

  const config = getP2PConfig(db)
  if (config.relay_mode === 'disabled') {
    return { success: true }
  }

  if (config.use_coordination && getOidcToken && handshakeDetails) {
    const token = await getOidcToken()
    const coordUrl = config.coordination_url?.trim()
    if (!token?.trim() || !coordUrl) {
      return { success: false, error: !token ? 'No OIDC token' : 'Coordination URL not configured' }
    }
    const aud = decodeJwtAud(token)
    const tokenSub = decodeJwtSub(token)
    console.log('[RELAY-REG] Registering:', {
      handshakeId,
      initiator_user_id: handshakeDetails.initiator_user_id,
      acceptor_user_id: handshakeDetails.acceptor_user_id,
      token_sub: tokenSub,
      sub_matches_initiator: tokenSub === handshakeDetails.initiator_user_id,
      sub_matches_acceptor: tokenSub === handshakeDetails.acceptor_user_id,
      aud: aud ?? '(absent)',
      endpoint: `${coordUrl.replace(/\/$/, '')}/beap/register-handshake`,
    })
    console.log(
      '[RELAY_IDENTITY] register_handshake',
      JSON.stringify({
        initiator_user_id: handshakeDetails.initiator_user_id,
        acceptor_user_id: handshakeDetails.acceptor_user_id,
        initiator_device_id: handshakeDetails.initiator_device_id ?? null,
        acceptor_device_id: handshakeDetails.acceptor_device_id ?? null,
        same_principal: handshakeDetails.same_principal === true,
        token_sub: tokenSub,
      }),
    )
    const base = coordUrl.replace(/\/$/, '')
    const registerUrl = `${base}/beap/register-handshake`

    // Device ids are optional and only sent when ipc passes them (internal / same-user routing).
    // Cross-party registrations omit them — POST body matches previous behavior.

    const registrationBody: Record<string, unknown> = {
      handshake_id: handshakeId,
      initiator_user_id: handshakeDetails.initiator_user_id,
      acceptor_user_id: handshakeDetails.acceptor_user_id,
      initiator_email: handshakeDetails.initiator_email ?? undefined,
      acceptor_email: handshakeDetails.acceptor_email ?? undefined,
    }
    if (handshakeDetails.initiator_device_id) {
      registrationBody.initiator_device_id = handshakeDetails.initiator_device_id
    }
    if (handshakeDetails.acceptor_device_id) {
      registrationBody.acceptor_device_id = handshakeDetails.acceptor_device_id
    }
    if (handshakeDetails.same_principal === true) {
      // Legacy relay wire field (server compat) — derived from profile.
      registrationBody.handshake_type = 'internal'
    }
    try {
      console.log('[RELAY-REG] URL:', registerUrl)
      console.log('[RELAY-REG] Body:', JSON.stringify(registrationBody, null, 2))
      const res = await fetch(registerUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(registrationBody),
      })
      const responseText = await res.text()
      console.log('[RELAY-REG] Response status:', res.status)
      console.log('[RELAY-REG] Response body length:', responseText.length)
      if (!res.ok) {
        console.error('[RELAY-REG] Failed:', { handshakeId, status: res.status, bodyLength: responseText.length })
        return { success: false, error: res.status === 401 ? 'Auth failed' : `HTTP ${res.status}` }
      }
      try {
        const row = getHandshakeRecord(db, handshakeId)
        logHandshakeKeyBinding({
          source_function: 'registerHandshakeWithRelay:coordination_http_200',
          handshake_id: handshakeId,
          local_role: row?.local_role,
          capsule_type: null,
          old_counterparty: row?.counterparty_public_key,
          new_counterparty: row?.counterparty_public_key,
          record: row,
        })
      } catch { /* read-only log */ }
      console.log('[RELAY-REG] Success:', { handshakeId, status: res.status })
      void requestCoordinationFlushQueued(coordUrl, token, 'post_register').then((fr) => {
        if (fr.ok && (fr.delivered ?? 0) > 0) {
          console.log(
            '[CLIENT-QUEUE-PULL] post_register flush delivered queued capsules',
            JSON.stringify({ handshakeId, delivered: fr.delivered }),
          )
        }
      })
      return { success: true }
    } catch (err: any) {
      const msg = err?.message ?? String(err)
      console.error('[RELAY-REG] Threw:', { handshakeId, error: msg })
      return { success: false, error: msg }
    }
  }

  if (config.relay_mode === 'local') {
    return { success: true }
  }

  const relayUrl = config.relay_url?.trim()
  const authSecret = config.relay_auth_secret?.trim()
  if (!relayUrl || !authSecret) {
    return { success: false, error: 'Relay URL or auth secret not configured' }
  }

  const registerUrl = relayUrl.replace(/\/ingest\/?$/, '/register-handshake')
  if (registerUrl === relayUrl) {
    return { success: false, error: 'relay_url must end with /ingest' }
  }

  const registrationBody = {
    handshake_id: handshakeId,
    expected_token: expectedToken,
    counterparty_email: counterpartyEmail,
  }
  try {
    console.log('[RELAY-REG] URL:', registerUrl)
    console.log('[RELAY-REG] Body:', JSON.stringify({ handshake_id: handshakeId, has_expected_token: !!expectedToken }))
    const res = await fetch(registerUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authSecret}`,
      },
      body: JSON.stringify(registrationBody),
    })

    const responseText = await res.text()
    console.log('[RELAY-REG] Response status:', res.status)
    console.log('[RELAY-REG] Response body length:', responseText.length)

    if (!res.ok) {
      console.error('[Relay] Register handshake failed:', res.status, 'bodyLength=', responseText.length)
      return { success: false, error: res.status === 401 ? 'Relay auth failed' : `HTTP ${res.status}` }
    }
    try {
      const row = getHandshakeRecord(db, handshakeId)
      logHandshakeKeyBinding({
        source_function: 'registerHandshakeWithRelay:remote_relay_http_200',
        handshake_id: handshakeId,
        local_role: row?.local_role,
        capsule_type: null,
        old_counterparty: row?.counterparty_public_key,
        new_counterparty: row?.counterparty_public_key,
        record: row,
      })
    } catch { /* read-only log */ }
    return { success: true }
  } catch (err: any) {
    const msg = err?.message ?? String(err)
    console.error('[Relay] Register handshake error:', msg)
    return { success: false, error: msg }
  }
}

const REGISTRY_DRIFT_P2P_SIGNAL_ERRORS = new Set([
  'RELAY_SENDER_UNAUTHORIZED',
  'RELAY_RECIPIENT_RESOLUTION_FAILED',
  'RELAY_RECEIVER_DEVICE_MISMATCH',
])

/** True when coordination `/beap/p2p-signal` returned 403 with a registry/routing code (stale register-handshake). */
export function coordinationP2pSignal403IsRegistryDrift(bodyText: string): boolean {
  const t = typeof bodyText === 'string' ? bodyText.trim() : ''
  if (!t) return false
  try {
    const o = JSON.parse(t) as { error?: string }
    return typeof o.error === 'string' && REGISTRY_DRIFT_P2P_SIGNAL_ERRORS.has(o.error)
  } catch {
    return false
  }
}

/**
 * Re-run `/beap/register-handshake` for an internal row so coordination `coordination_handshake_registry`
 * matches JWT `sub` and current coordination device ids (fixes `relay_post_403` on Host BEAP ads).
 */
export async function reregisterInternalHandshakeAfterCoordinationP2pSignal403(
  db: any,
  handshakeId: string,
): Promise<{ ok: boolean; reason?: string }> {
  const hid = String(handshakeId ?? '').trim()
  if (!db || !hid) return { ok: false, reason: 'no_db_or_handshake' }
  const record = getHandshakeRecord(db, hid)
  if (!record || record.same_principal !== true) {
    return { ok: false, reason: 'not_internal' }
  }
  const cfg = getP2PConfig(db)
  if (!cfg.use_coordination || !cfg.coordination_url?.trim()) {
    return { ok: false, reason: 'no_coordination' }
  }
  const { getCoordinationOidcToken, getCurrentSession } = await import('../handshake/ipc')
  const session = getCurrentSession()
  if (!session) return { ok: false, reason: 'no_session' }
  const token = await getCoordinationOidcToken()
  if (!token?.trim()) return { ok: false, reason: 'no_token' }

  const { coordinationRegistryUserIdsForSession } = await import('./relayIdentity')
  const regUserIds = coordinationRegistryUserIdsForSession(session, {
    same_principal: record.same_principal === true,
    initiator: record.initiator,
    acceptor: record.acceptor,
  })

  const reReg = await registerHandshakeWithRelay(db, hid, '', '', async () => token.trim(), {
    initiator_user_id: regUserIds.initiator_user_id,
    acceptor_user_id: regUserIds.acceptor_user_id,
    initiator_email: record.initiator?.email ?? '',
    acceptor_email: record.acceptor?.email ?? '',
    same_principal: true,
    ...(record.initiator_coordination_device_id?.trim()
      ? { initiator_device_id: record.initiator_coordination_device_id.trim() }
      : {}),
    ...(record.acceptor_coordination_device_id?.trim()
      ? { acceptor_device_id: record.acceptor_coordination_device_id.trim() }
      : {}),
  })
  if (!reReg.success) {
    return { ok: false, reason: reReg.error ?? 'reregister_failed' }
  }
  console.log(
    `[HOST_AI_COORDINATION_REGISTRY_REREG] ${JSON.stringify({
      handshakeId: hid,
      context: 'after_p2p_signal_403',
    })}`,
  )
  return { ok: true }
}
