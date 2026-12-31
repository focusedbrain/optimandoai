/**
 * Coordination Service — HTTP + WebSocket server
 * Stateless relay: authoritative state in storage. Fail-close on auth/storage failure.
 */

import http from 'http'
import https from 'https'
import { readFile } from 'fs/promises'
import { WebSocketServer } from 'ws'
import { randomUUID } from 'crypto'
import {
  validateInput,
  isCoordinationRelayNativeBeap,
  classifySandboxOutboundCapsule,
  SANDBOX_CONTEXT_SYNC_MAX_BYTES,
  createSandboxContextSyncRateLimiter,
  handshakeRoutingView,
  relayHandshakeWireCheck,
  isBeapV3Package,
  beapV3HandshakeId,
  isBeapV3SandboxClone,
  SEALED_SERVICE_RPC_CAPSULE_TYPE,
} from '@repo/ingestion-core'
import type { CoordinationConfig } from './config.js'
import { createPostgresRelayStore, RelayStoreUnavailableError } from './postgresRelayStore.js'
import type { RelayStore } from './relayStore.js'
import { createAuth } from './auth.js'
import { looksLikeEmailAddress, normalizeEmailForRouting, routeForLog } from './emailRoute.js'
import { createRateLimiter, currentMonthKey, limitsForTier } from './rateLimiter.js'
import { hasSandboxEntitlement } from './entitlements.js'
import {
  type HandshakeEntry,
  senderAuthorized,
  recipientForSender,
  deviceRoleForSender,
  identityMatchesPrincipal,
  invitationClosed,
} from './handshakeRegistry.js'
import { createWsManager } from './wsManager.js'
import { logContainedFailure } from './containedFailure.js'
import { WS_LIMITS, closeConnection, createConnectionLog, endAfterCloseWait } from './wsConnections.js'
import { createHealth } from './health.js'
import {
  P2P_SIGNAL_MAX_BODY_BYTES,
  tryParseP2pSignalRequest,
  p2pSignalMessageId,
} from './p2pSignal.js'

/** WebSocket close code for a login token sent in the URL (decision D-B). */
export const WS_CLOSE_TOKEN_IN_URL = 4400

/**
 * Frame sent back to a receiver whose beap_ingest_ack names a capsule the relay no longer holds a
 * route for (the capsule was acknowledged and its forwarding stub is gone). Wire contract version 4.
 */
export const BEAP_INGEST_ACK_REFUSED_FRAME_TYPE = 'beap_ingest_ack_refused'
export const INGEST_ACK_ROUTE_GONE = 'ingest_ack_route_gone'

const log = {
  info(message: string, meta?: Record<string, unknown>): void {
    if (meta !== undefined) console.log(`[Coordination] ${message}`, meta)
    else console.log(`[Coordination] ${message}`)
  },
}

const MAX_BODY_BYTES = 15 * 1024 * 1024

// P2 sandbox-egress backstop: per-sandbox-device context_sync rate limiter (infra
// cap on the residual covert channel; see sandboxEgressClassification). Per-process.
const sandboxContextSyncLimiter = createSandboxContextSyncRateLimiter()

const STATUS_MESSAGES: Record<number, string> = {
  400: 'Bad request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not found',
  413: 'Payload too large',
  415: 'Unsupported media type',
  422: 'Capsule rejected',
  429: 'Too many requests',
  500: 'Internal server error',
  503: 'Service unavailable',
}

/**
 * U+0000 in a field the relay stores or looks up is refused with 400 (decision F6). PostgreSQL
 * text cannot hold it, so one fixed answer on every store keeps the wire contract identical.
 */
export function hasNul(...values: unknown[]): boolean {
  return values.some((v) => typeof v === 'string' && v.includes('\u0000'))
}

function getClientIp(req: http.IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string') return forwarded.split(',')[0].trim()
  return req.socket?.remoteAddress ?? '0.0.0.0'
}

function sendError(
  res: http.ServerResponse,
  status: number,
  body?: Record<string, unknown>,
): void {
  const msg = STATUS_MESSAGES[status] ?? 'Request rejected'
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body ?? { error: msg }))
}

async function readBody(req: http.IncomingMessage, maxBytes: number): Promise<{ body: string; ok: boolean }> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    total += (chunk as Buffer).length
    if (total > maxBytes) return { body: '', ok: false }
    chunks.push(chunk as Buffer)
  }
  return { body: Buffer.concat(chunks).toString('utf8'), ok: true }
}

/** Caller must already be authorized for the handshake (same user as initiator/acceptor). */
function validateReporterDeviceForHandshake(h: HandshakeEntry, userId: string, deviceId: string): boolean {
  const d = deviceId.trim()
  if (!d) return false
  if (h.initiator_user_id === h.acceptor_user_id) {
    const idI = (h.initiator_device_id ?? '').trim()
    const idA = (h.acceptor_device_id ?? '').trim()
    if (!idI || !idA) return false
    if (userId !== h.initiator_user_id) return false
    return d === idI || d === idA
  }
  if (userId === h.initiator_user_id) {
    return d === (h.initiator_device_id ?? '').trim()
  }
  if (userId === h.acceptor_user_id) {
    return d === (h.acceptor_device_id ?? '').trim()
  }
  return false
}

function peerDeviceIdForHealth(h: HandshakeEntry, userId: string, deviceId: string): string | null {
  const d = deviceId.trim()
  if (!d) return null
  if (h.initiator_user_id === h.acceptor_user_id) {
    const idI = (h.initiator_device_id ?? '').trim()
    const idA = (h.acceptor_device_id ?? '').trim()
    if (!idI || !idA) return null
    if (d === idI) return idA
    if (d === idA) return idI
    return null
  }
  if (userId === h.initiator_user_id) {
    const p = (h.acceptor_device_id ?? '').trim()
    return p || null
  }
  if (userId === h.acceptor_user_id) {
    const p = (h.initiator_device_id ?? '').trim()
    return p || null
  }
  return null
}

export interface RelayInstance {
  /** The relay's storage (PostgreSQL). All request handling goes through its asynchronous interface. */
  store: RelayStore
  auth: ReturnType<typeof createAuth>
  rateLimiter: ReturnType<typeof createRateLimiter>
  wsManager: ReturnType<typeof createWsManager>
  health: ReturnType<typeof createHealth>
}

function createRequestHandler(
  config: CoordinationConfig,
  relay: RelayInstance,
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  const { store, auth, rateLimiter, wsManager, health } = relay

  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    void (async () => {
      const url = req.url ?? ''
      const [path] = url.split('?')

      if (req.method === 'GET' && path === '/health') {
        const result = await health.check()
        res.writeHead(result.statusCode, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result.payload))
        return
      }

      /* ── POST /beap/system-event ──────────────────────────────── */
      if (req.method === 'POST' && path === '/beap/system-event') {
        const token = auth.extractBearerToken(req.headers.authorization)
        const identity = token ? await auth.validateOidcToken(token) : null
        if (!identity) {
          sendError(res, 401)
          return
        }
        const { body, ok } = await readBody(req, 64 * 1024)
        if (!ok) { sendError(res, 413); return }
        let parsed: Record<string, unknown>
        try { parsed = JSON.parse(body) as Record<string, unknown> }
        catch { sendError(res, 400, { error: 'Invalid JSON' }); return }
        const targetUserId = typeof parsed.target_user_id === 'string' ? parsed.target_user_id.trim() : ''
        const event = typeof parsed.event === 'string' ? parsed.event.trim() : ''
        if (!targetUserId || !event) {
          sendError(res, 400, { error: 'Missing required fields: target_user_id, event' })
          return
        }
        const { target_user_id: _, event: __, ...eventPayload } = parsed
        const pushed = wsManager.pushSystemEvent(targetUserId, event, eventPayload as Record<string, unknown>)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          delivered: pushed,
          target_user_id: targetUserId,
          event,
          message: pushed ? 'Event delivered to connected client' : 'Client offline — event not delivered',
        }))
        return
      }

      const token = auth.extractBearerToken(req.headers.authorization)
      const identity = token ? await auth.validateOidcToken(token) : null

      if (req.method === 'POST' && path === '/beap/register-handshake') {
        if (!identity) {
          sendError(res, 401)
          return
        }
        const { body, ok } = await readBody(req, MAX_BODY_BYTES)
        if (!ok) {
          sendError(res, 413)
          return
        }
        let handshakeId: string
        let initiatorUserId: string
        let acceptorUserId: string
        let initiatorEmail: string | undefined
        let acceptorEmail: string | undefined
        let initiatorDeviceId: string | undefined
        let acceptorDeviceId: string | undefined
        let initiatorDeviceRole: string | undefined
        let acceptorDeviceRole: string | undefined
        let initiatorDeviceName: string | undefined
        let acceptorDeviceName: string | undefined
        let renewInvitation = false
        let handshakeTypeForLog: string | null = null
        try {
          const parsed = JSON.parse(body) as Record<string, unknown>
          if (
            typeof parsed?.handshake_id !== 'string' ||
            typeof parsed?.initiator_user_id !== 'string' ||
            typeof parsed?.acceptor_user_id !== 'string'
          ) {
            sendError(res, 400)
            return
          }
          handshakeId = parsed.handshake_id
          initiatorUserId = parsed.initiator_user_id
          acceptorUserId = parsed.acceptor_user_id
          initiatorEmail = typeof parsed.initiator_email === 'string' ? parsed.initiator_email : undefined
          acceptorEmail = typeof parsed.acceptor_email === 'string' ? parsed.acceptor_email : undefined
          const idInit = parsed.initiator_device_id
          initiatorDeviceId =
            typeof idInit === 'string' && idInit.trim().length > 0 ? idInit.trim() : undefined
          const idAcc = parsed.acceptor_device_id
          acceptorDeviceId =
            typeof idAcc === 'string' && idAcc.trim().length > 0 ? idAcc.trim() : undefined
          const trimOpt = (k: string): string | undefined => {
            const v = parsed[k]
            return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
          }
          initiatorDeviceRole = trimOpt('initiator_device_role')
          acceptorDeviceRole = trimOpt('acceptor_device_role')
          initiatorDeviceName = trimOpt('initiator_device_name')
          acceptorDeviceName = trimOpt('acceptor_device_name')
          const htr = parsed.handshake_type
          handshakeTypeForLog = typeof htr === 'string' && htr.trim() ? htr.trim() : null
          // The initiator renews the invitation of the acceptor side (optional, boolean).
          const renew = parsed.renew_invitation
          if (renew !== undefined && typeof renew !== 'boolean') {
            sendError(res, 400)
            return
          }
          renewInvitation = renew === true
        } catch {
          sendError(res, 400)
          return
        }
        if (
          hasNul(
            handshakeId,
            initiatorUserId,
            acceptorUserId,
            initiatorEmail,
            acceptorEmail,
            initiatorDeviceId,
            acceptorDeviceId,
            initiatorDeviceRole,
            acceptorDeviceRole,
            initiatorDeviceName,
            acceptorDeviceName,
          )
        ) {
          sendError(res, 400)
          return
        }
        // D-A: the relay never stores an e-mail address. A side named by its address (the other
        // company's account id is not known yet) is stored as the address's fingerprint; the
        // address goes no further than this block. The e-mail fields are accepted and not kept.
        {
          const sides = [
            ['initiator_user_id', initiatorUserId],
            ['acceptor_user_id', acceptorUserId],
          ] as const
          const routed: string[] = []
          for (const [field, value] of sides) {
            if (!looksLikeEmailAddress(value)) {
              routed.push(value)
              continue
            }
            const n = normalizeEmailForRouting(value)
            if (!n.ok) {
              sendError(res, 400, { error: 'invalid_email_route', field, reason: n.reason })
              return
            }
            routed.push(config.routing_keys.fingerprint(n.value))
          }
          initiatorUserId = routed[0]!
          acceptorUserId = routed[1]!
        }
        // Bind the authenticated caller to at least one principal in the registry row.
        // This closes the attack where a third party asserts two victim user IDs in the
        // body and obtains registry-derived trust (e.g. the same-principal unmetered path
        // added in a subsequent PR). The relay's own validated JWT sub is the authority;
        // the body values are untrusted input until this check passes.
        //
        // Device-ID-to-user binding is out of scope here — it requires a per-user device
        // registry that does not yet exist and belongs in a dedicated follow-up.
        if (identity.userId !== initiatorUserId && identity.userId !== acceptorUserId) {
          log.info('register-handshake principal mismatch', {
            route: '/beap/register-handshake',
            authenticated_user: identity.userId,
            initiator_user_id: routeForLog(initiatorUserId),
            acceptor_user_id: routeForLog(acceptorUserId),
          })
          sendError(res, 403, { error: 'handshake_principal_mismatch' })
          return
        }

        const samePrincipalReg = initiatorUserId === acceptorUserId
        if (samePrincipalReg) {
          if (!initiatorDeviceId) {
            sendError(res, 400, {
              error: 'internal_routing',
              code: 'INTERNAL_RELAY_REGISTRATION_MISSING_INITIATOR_DEVICE_ID',
              detail: 'Same-principal handshakes require non-empty initiator_device_id',
              field: 'initiator_device_id',
            })
            return
          }
          if (!acceptorDeviceId) {
            sendError(res, 400, {
              error: 'internal_routing',
              code: 'INTERNAL_RELAY_REGISTRATION_MISSING_ACCEPTOR_DEVICE_ID',
              detail: 'Same-principal handshakes require non-empty acceptor_device_id',
              field: 'acceptor_device_id',
            })
            return
          }
          if (initiatorDeviceId === acceptorDeviceId) {
            sendError(res, 400, {
              error: 'internal_routing',
              code: 'INTERNAL_RELAY_REGISTRATION_DEVICE_IDS_NOT_DISTINCT',
              detail: 'initiator_device_id and acceptor_device_id must differ for same-principal routing',
              field: 'initiator_device_id',
            })
            return
          }
        }
        let stored: { initiatorUserId: string; acceptorUserId: string; ignored: string[]; invitationExpiresAt: string | null }
        try {
          if (samePrincipalReg) {
            log.info('register-handshake same-principal', {
              handshake_id: handshakeId,
              initiator_device_id: initiatorDeviceId,
              acceptor_device_id: acceptorDeviceId,
              initiator_device_role: initiatorDeviceRole ?? null,
              acceptor_device_role: acceptorDeviceRole ?? null,
              has_initiator_device_name: Boolean(initiatorDeviceName),
              has_acceptor_device_name: Boolean(acceptorDeviceName),
            })
          }
          const regResult = await store.registerHandshake(
            {
              handshakeId,
              initiatorUserId,
              acceptorUserId,
              initiatorDeviceId,
              acceptorDeviceId,
              initiatorDeviceRole,
              acceptorDeviceRole,
              initiatorDeviceName,
              acceptorDeviceName,
              renewInvitation,
            },
            {
              sub: identity.userId,
              iss: identity.iss,
              emailRoutes: identity.emailRoutes,
              emailVerified: identity.emailVerified,
            },
          )
          if (!regResult.ok) {
            log.info(`register-handshake refused: ${regResult.reason}`, {
              route: '/beap/register-handshake',
              handshake_id: handshakeId,
              authenticated_user: identity.userId,
            })
            // Typed refusals: only a party changes a row (handshake_not_party); an invited side is
            // taken only by the account whose verified address has its fingerprint (D-A), while the
            // invitation is open (invitation_expired); a closed id stays closed (handshake_closed).
            sendError(
              res,
              403,
              regResult.reason === 'issuer_mismatch'
                ? { error: 'handshake_principal_mismatch' }
                : regResult.reason === 'handshake_closed'
                  ? { error: 'handshake_closed', reason: regResult.closedReason ?? 'revoked' }
                  : { error: regResult.reason },
            )
            return
          }
          stored = regResult
        } catch {
          sendError(res, 503, { error: 'Storage unavailable' })
          return
        }
        console.log(
          '[RELAY_IDENTITY] register_handshake',
          JSON.stringify({
            handshake_id: handshakeId,
            initiator_user_id: routeForLog(initiatorUserId),
            acceptor_user_id: routeForLog(acceptorUserId),
            same_principal: samePrincipalReg,
            handshake_type: handshakeTypeForLog,
            initiator_device_id: initiatorDeviceId ?? null,
            acceptor_device_id: acceptorDeviceId ?? null,
          }),
        )
        if (stored.ignored.length > 0) {
          // What a party sent for the other side (or a renewal that does not apply) was not applied.
          log.info('register-handshake fields not applied', {
            route: '/beap/register-handshake',
            handshake_id: handshakeId,
            ignored_fields: stored.ignored,
          })
        }
        try {
          // Each connected socket is flushed with its own account's e-mail routes (wsManager). The
          // parties are the stored ones, not what the body named.
          const dInit = await wsManager.flushPendingToConnectedClientsForUser(stored.initiatorUserId, [], 'register_handshake')
          const dAcc = await wsManager.flushPendingToConnectedClientsForUser(stored.acceptorUserId, [], 'register_handshake')
          log.info('register-handshake post-flush', {
            handshake_id: handshakeId,
            initiator_user_id: routeForLog(initiatorUserId),
            acceptor_user_id: routeForLog(acceptorUserId),
            flush_initiator_delivered: dInit.delivered,
            flush_acceptor_delivered: dAcc.delivered,
          })
        } catch (flushErr: unknown) {
          const msg = flushErr instanceof Error ? flushErr.message : String(flushErr)
          log.info('register-handshake post-flush failed (non-fatal)', { error: msg })
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            registered: true,
            // Present only when set: the fields not applied, and the end of an open invitation.
            ...(stored.ignored.length > 0 ? { ignored_fields: stored.ignored } : {}),
            ...(stored.invitationExpiresAt ? { invitation_expires_at: stored.invitationExpiresAt } : {}),
          }),
        )
        return
      }

      if (req.method === 'POST' && path === '/beap/handshake-health-report') {
        if (!identity) {
          sendError(res, 401)
          return
        }
        const { body, ok } = await readBody(req, 32 * 1024)
        if (!ok) {
          sendError(res, 413)
          return
        }
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(body) as Record<string, unknown>
        } catch {
          sendError(res, 400)
          return
        }
        const handshakeId = typeof parsed.handshake_id === 'string' ? parsed.handshake_id.trim() : ''
        const deviceId = typeof parsed.device_id === 'string' ? parsed.device_id.trim() : ''
        const healthTier = typeof parsed.health_tier === 'string' ? parsed.health_tier.trim() : ''
        const reasonRaw = typeof parsed.reason === 'string' ? parsed.reason.trim() : ''
        const reason = reasonRaw.length > 0 ? reasonRaw : null
        const epRaw = typeof parsed.endpoint_kind === 'string' ? parsed.endpoint_kind.trim() : ''
        const endpointKind = epRaw.length > 0 ? epRaw : null
        if (!handshakeId || !deviceId || !healthTier) {
          sendError(res, 400)
          return
        }
        if (hasNul(handshakeId, deviceId, healthTier, reason, endpointKind)) {
          sendError(res, 400)
          return
        }
        const allowedTiers = new Set(['OK', 'BROKEN', 'DEGRADED', 'SUBOPTIMAL'])
        if (!allowedTiers.has(healthTier)) {
          sendError(res, 400)
          return
        }
        const hReg = await store.getHandshake(handshakeId)
        if (!hReg) {
          sendError(res, 404)
          return
        }
        if (!senderAuthorized(hReg, identity.userId, identity.iss)) {
          sendError(res, 403)
          return
        }
        if (!validateReporterDeviceForHandshake(hReg, identity.userId, deviceId)) {
          sendError(res, 403)
          return
        }
        try {
          await store.upsertHandshakeHealthReport(
            handshakeId,
            deviceId,
            identity.userId,
            healthTier,
            reason,
            endpointKind,
          )
        } catch {
          sendError(res, 503, { error: 'Storage unavailable' })
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (req.method === 'GET' && path === '/beap/handshake-health-peer') {
        if (!identity) {
          sendError(res, 401)
          return
        }
        const u = new URL(url, 'http://127.0.0.1')
        const handshakeId = (u.searchParams.get('handshake_id') ?? '').trim()
        const deviceId = (u.searchParams.get('device_id') ?? '').trim()
        if (!handshakeId || !deviceId || hasNul(handshakeId, deviceId)) {
          sendError(res, 400)
          return
        }
        const hReg = await store.getHandshake(handshakeId)
        if (!hReg) {
          sendError(res, 404)
          return
        }
        if (!senderAuthorized(hReg, identity.userId, identity.iss)) {
          sendError(res, 403)
          return
        }
        if (!validateReporterDeviceForHandshake(hReg, identity.userId, deviceId)) {
          sendError(res, 403)
          return
        }
        const peerDev = peerDeviceIdForHealth(hReg, identity.userId, deviceId)
        if (!peerDev?.trim()) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ peer: null }))
          return
        }
        const peerRow = await store.getHandshakeHealthReport(handshakeId, peerDev.trim())
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            peer: peerRow
              ? {
                  health_tier: peerRow.health_tier,
                  reason: peerRow.reason,
                  endpoint_kind: peerRow.endpoint_kind,
                  updated_at: peerRow.updated_at,
                }
              : null,
          }),
        )
        return
      }

      if (req.method === 'POST' && path === '/beap/flush-queued') {
        if (!identity) {
          sendError(res, 401)
          return
        }
        const out = await wsManager.flushPendingToConnectedClientsForUser(identity.userId, identity.emailRoutes, 'http_flush')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, delivered: out.delivered, user_id: identity.userId }))
        return
      }

      /* ── POST /api/coordination/register-pairing-code ───────────
       * Register or refresh a (user, pairing_code) → instance_id mapping.
       *
       * Body: { user_id, instance_id, pairing_code, device_name? }
       *   - JWT required; token.sub MUST equal user_id (cross-user writes
       *     are rejected with 403 even if the body would otherwise be valid).
       *   - 201 if newly inserted (and any prior code for this device removed).
       *   - 200 if (user_id, pairing_code) already maps to the same device.
       *   - 409 if (user_id, pairing_code) maps to a different device.
       */
      if (req.method === 'POST' && path === '/api/coordination/register-pairing-code') {
        if (!identity) { sendError(res, 401); return }
        const { body, ok } = await readBody(req, 64 * 1024)
        if (!ok) { sendError(res, 413); return }
        let parsed: Record<string, unknown>
        try { parsed = JSON.parse(body) as Record<string, unknown> }
        catch { sendError(res, 400, { error: 'Invalid JSON' }); return }
        const userId = typeof parsed.user_id === 'string' ? parsed.user_id.trim() : ''
        const instanceId = typeof parsed.instance_id === 'string' ? parsed.instance_id.trim() : ''
        const pairingCode = typeof parsed.pairing_code === 'string' ? parsed.pairing_code.trim() : ''
        const deviceName = typeof parsed.device_name === 'string' ? parsed.device_name.trim() : ''
        if (!userId || !instanceId || !/^[0-9]{6}$/.test(pairingCode)) {
          sendError(res, 400, {
            error: 'Missing or invalid fields: user_id, instance_id, pairing_code (6 digits)',
          })
          return
        }
        if (hasNul(userId, instanceId, deviceName)) {
          sendError(res, 400)
          return
        }
        if (userId !== identity.userId) {
          sendError(res, 403, { error: 'user_id must equal token.sub' })
          return
        }
        let result
        try {
          result = await store.registerPairingCode(userId, instanceId, pairingCode, deviceName || instanceId)
        } catch {
          sendError(res, 503, { error: 'Storage unavailable' })
          return
        }
        if (result.status === 'collision') {
          sendError(res, 409, { error: 'pairing_code already registered to a different device' })
          return
        }
        const status = result.status === 'inserted' ? 201 : 200
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: result.status }))
        return
      }

      /* ── GET /api/coordination/resolve-pairing-code?code=XXXXXX ──
       * Resolve a pairing code within the caller's account scope only.
       * Returns 404 for unknown codes AND for codes registered by other
       * users — never leaks instance_ids across accounts.
       */
      if (req.method === 'GET' && path === '/api/coordination/resolve-pairing-code') {
        if (!identity) { sendError(res, 401); return }
        const codeParam = new URL(url, 'http://x').searchParams.get('code') ?? ''
        const pairingCode = codeParam.trim()
        if (!/^[0-9]{6}$/.test(pairingCode)) {
          sendError(res, 400, { error: 'code must be 6 digits' })
          return
        }
        let entry
        try {
          entry = await store.resolvePairingCode(identity.userId, pairingCode)
        } catch {
          sendError(res, 503, { error: 'Storage unavailable' })
          return
        }
        if (!entry) {
          sendError(res, 404, { error: 'pairing_code not found in this account' })
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          instance_id: entry.instance_id,
          device_name: entry.device_name,
        }))
        return
      }

      /* ── POST /beap/p2p-signal — WebRTC inference signaling only (not BEAP capsules) ─ */
      if (req.method === 'POST' && path === '/beap/p2p-signal') {
        if (!identity) {
          sendError(res, 401)
          return
        }
        const contentType = (req.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendError(res, 415)
          return
        }
        const { body, ok: bodyOk } = await readBody(req, P2P_SIGNAL_MAX_BODY_BYTES)
        if (!bodyOk) {
          sendError(res, 413)
          return
        }
        const parsed = tryParseP2pSignalRequest(body, P2P_SIGNAL_MAX_BODY_BYTES)
        if (!parsed.ok) {
          console.log(
            `[P2P_SIGNAL] rejected handshake=(n/a) reason=${parsed.reason}`,
          )
          sendError(res, parsed.httpStatus, { error: 'P2P_SIGNAL_REJECTED', reason: parsed.reason })
          return
        }
        if (hasNul(parsed.handshakeId, parsed.senderDeviceId, parsed.receiverDeviceId)) {
          sendError(res, 400)
          return
        }
        // One read of the registry row; every decision below is made on it.
        const regEntryPre = await store.getHandshake(parsed.handshakeId)
        if (!senderAuthorized(regEntryPre, identity.userId, identity.iss)) {
          console.log(`[P2P_SIGNAL] rejected handshake=${parsed.handshakeId} reason=sender_unauthorized`)
          sendError(res, 403, { error: 'RELAY_SENDER_UNAUTHORIZED' })
          return
        }
        const samePrincipal =
          regEntryPre != null && regEntryPre.initiator_user_id === regEntryPre.acceptor_user_id
        const senderDeviceId = parsed.senderDeviceId
        const recipientRoute = recipientForSender(regEntryPre, identity.userId, senderDeviceId, identity.iss)
        if (!recipientRoute) {
          console.log(`[P2P_SIGNAL] rejected handshake=${parsed.handshakeId} reason=no_route`)
          sendError(res, 403, { error: 'RELAY_RECIPIENT_RESOLUTION_FAILED' })
          return
        }
        if (samePrincipal) {
          const expectedRecv = (recipientRoute.deviceId ?? '').trim()
          if (!expectedRecv || parsed.receiverDeviceId !== expectedRecv) {
            console.log(`[P2P_SIGNAL] rejected handshake=${parsed.handshakeId} reason=receiver_mismatch`)
            sendError(res, 403, { error: 'RELAY_RECEIVER_DEVICE_MISMATCH' })
            return
          }
        } else {
          const expected = (recipientRoute.deviceId ?? '').trim()
          if (expected && parsed.receiverDeviceId !== expected) {
            console.log(`[P2P_SIGNAL] rejected handshake=${parsed.handshakeId} reason=receiver_mismatch`)
            sendError(res, 403, { error: 'RELAY_RECEIVER_DEVICE_MISMATCH' })
            return
          }
        }
        const recipientUserId = recipientRoute.userId
        let recipientPending = 0
        try {
          recipientPending = await store.countPendingForRecipient(recipientUserId)
        } catch {
          sendError(res, 503, { error: 'Storage unavailable' })
          return
        }
        /** ICE bursts (many candidates/s) must not share BEAP capsule tier limits (429 → client backoff). */
        const skipCapsuleRateLimitForIce = parsed.signalType === 'p2p_inference_ice'
        /**
         * Same-principal signals are unmetered: both sides belong to the same wrdesk_user_id,
         * so this traffic cannot be abused across account boundaries. The samePrincipal flag is
         * derived purely from the registry row fetched above — the caller cannot influence it.
         * The two skip conditions are independent; either being true bypasses the limiter.
         */
        const skipRateLimitSignal = skipCapsuleRateLimitForIce || samePrincipal
        if (!skipRateLimitSignal) {
          const monthKey = currentMonthKey()
          let monthlyUsed: number
          try {
            monthlyUsed = await store.getMonthlyUsage(identity.userId, monthKey)
          } catch {
            sendError(res, 503, { error: 'Storage unavailable' })
            return
          }
          // Check and count the minute window in one step.
          const rateCheck = rateLimiter.tryReserve(identity.userId, identity, recipientPending, monthlyUsed)
          if (!rateCheck.ok) {
            sendError(res, 429, { error: 'Rate limit exceeded' })
            return
          }
          // The monthly quota is counted in the store, bound to its limit.
          let counted: boolean
          try {
            counted = await store.consumeMonthlyQuota(
              identity.userId,
              monthKey,
              limitsForTier(identity.tier).capsulesPerMonth,
            )
          } catch {
            rateCheck.release()
            sendError(res, 503, { error: 'Storage unavailable' })
            return
          }
          if (!counted) {
            rateCheck.release()
            sendError(res, 429, { error: 'Rate limit exceeded' })
            return
          }
        }
        const id = p2pSignalMessageId()
        const payload = { ...parsed.payload }
        const byteLen = Buffer.byteLength(body, 'utf8')
        console.log(
          `[P2P_SIGNAL] accepted handshake=${parsed.handshakeId} signal=${parsed.signalType} session=${parsed.sessionId} bytes=${byteLen}`,
        )
        const pushed = wsManager.pushP2pSignal(
          recipientUserId,
          recipientRoute.deviceId,
          id,
          payload,
        )
        if (pushed) {
          console.log(
            `[P2P_SIGNAL] delivered handshake=${parsed.handshakeId} signal=${parsed.signalType} session=${parsed.sessionId}`,
          )
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ status: 'p2p_signal delivered' }))
          return
        }
        console.log(
          `[P2P_SIGNAL] offline handshake=${parsed.handshakeId} signal=${parsed.signalType}`,
        )
        res.writeHead(202, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: 'recipient offline' }))
        return
      }

      if (req.method === 'POST' && path === '/beap/capsule') {
        if (!identity) {
          sendError(res, 401)
          return
        }
        const contentType = (req.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendError(res, 415)
          return
        }
        const { body, ok } = await readBody(req, MAX_BODY_BYTES)
        if (!ok) {
          sendError(res, 413)
          return
        }
        let handshakeId: string
        let parsed: Record<string, unknown>
        /** Routing fields: the core of a signed handshake v4 wire, else the object itself (advisory, unverified). */
        let route: Record<string, unknown>
        try {
          parsed = JSON.parse(body) as Record<string, unknown>
          route = handshakeRoutingView(parsed) ?? parsed
          handshakeId = typeof route?.handshake_id === 'string' ? route.handshake_id : ''
        } catch {
          sendError(res, 400)
          return
        }

        // Handshake v4 only (step 7e): a handshake-type capsule must be a structurally valid v4 wire.
        const hsWire = relayHandshakeWireCheck(parsed)
        if (!hsWire.ok) {
          sendError(res, 400, { error: 'handshake_v4_required', code: 'handshake_v4_required', detail: hsWire.reason })
          return
        }

        /** Native BEAP / qBEAP–pBEAP wire — structural + optional string header/metadata normalization (ingestion-core). */
        const isMessagePackage = isCoordinationRelayNativeBeap(parsed)

        if (isMessagePackage && isBeapV3Package(parsed)) {
          // v3: the package's own (signed) handshake id routes it.
          const v3Id = beapV3HandshakeId(parsed as Record<string, unknown>)
          if (v3Id) handshakeId = v3Id
        } else if (isMessagePackage) {
          const header = parsed?.header
          if (header && typeof header === 'object') {
            const rb = (header as Record<string, unknown>)?.receiver_binding
            if (rb && typeof rb === 'object' && 'handshake_id' in rb) {
              const id = (rb as Record<string, unknown>).handshake_id
              if (typeof id === 'string' && id.trim().length > 0) handshakeId = id.trim()
            }
          }
        }

        if (!handshakeId?.trim()) {
          sendError(res, 400)
          return
        }
        handshakeId = handshakeId.trim()
        if (hasNul(handshakeId, route?.sender_device_id, route?.receiver_device_id)) {
          sendError(res, 400)
          return
        }

        // One read of the registry row; every routing decision below is made on it.
        const regEntryPreRoute = await store.getHandshake(handshakeId)
        if (!regEntryPreRoute) {
          // A closed id (revoked, or a removed closed invitation) is answered as such.
          const closure = await store.getHandshakeClosure(handshakeId)
          if (closure) {
            sendError(res, 403, { error: 'handshake_closed', reason: closure.reason })
            return
          }
        }
        if (!senderAuthorized(regEntryPreRoute, identity.userId, identity.iss)) {
          sendError(res, 403, { error: 'RELAY_SENDER_UNAUTHORIZED' })
          return
        }
        if (invitationClosed(regEntryPreRoute)) {
          // The invited side was not taken while the invitation was open; the initiator can renew it.
          sendError(res, 403, { error: 'invitation_expired' })
          return
        }

        // ── P2 sandbox-egress backstop (deepest guard, defense-in-depth) ──────────
        // Resolve sender_device_id -> registry role. A sandbox-role device is
        // data-plane receive-only: it may emit ONLY the allowlist (handshake
        // lifecycle, context_sync, inference, sandbox_email_delivery, p2p_signal,
        // sealed_service_rpc, v3).
        // Any data-plane capsule (native BEAP message_package / non-allowlisted type)
        // from a sandbox device is refused here even if it forged past the app layer.
        // Discriminate by role+type — never blanket-reject sandbox traffic.
        {
          const senderDeviceId =
            typeof route?.sender_device_id === 'string' ? route.sender_device_id.trim() : ''
          const senderRole = senderDeviceId ? deviceRoleForSender(regEntryPreRoute, senderDeviceId) : null
          if (senderRole === 'sandbox') {
            const cls = classifySandboxOutboundCapsule(parsed)
            if (!cls.allowed) {
              log.info('sandbox_data_egress_forbidden', {
                route: '/beap/capsule',
                handshake_id: handshakeId,
                sender_device_id: senderDeviceId,
                capsule_type: cls.type,
                is_native_beap: cls.isNativeBeap,
              })
              sendError(res, 403, {
                error: 'sandbox_data_egress_forbidden',
                code: 'sandbox_data_egress_forbidden',
                detail:
                  'Sandbox-role devices are data-plane receive-only. Content-bearing capsules cannot egress from the sandbox.',
              })
              return
            }
            // context_sync is permitted but bounded at ingress (infra-only residual cap).
            if (cls.isContextSync) {
              const byteLen = Buffer.byteLength(body, 'utf8')
              if (byteLen > SANDBOX_CONTEXT_SYNC_MAX_BYTES) {
                log.info('sandbox_context_sync_over_cap', {
                  route: '/beap/capsule',
                  handshake_id: handshakeId,
                  sender_device_id: senderDeviceId,
                  bytes: byteLen,
                  cap: SANDBOX_CONTEXT_SYNC_MAX_BYTES,
                })
                sendError(res, 413, {
                  error: 'sandbox_context_sync_over_cap',
                  code: 'sandbox_context_sync_over_cap',
                  detail: `context_sync payload exceeds the sandbox ingress cap (${SANDBOX_CONTEXT_SYNC_MAX_BYTES} bytes).`,
                })
                return
              }
              const rl = sandboxContextSyncLimiter.check(senderDeviceId)
              if (!rl.ok) {
                log.info('sandbox_context_sync_throttled', {
                  route: '/beap/capsule',
                  handshake_id: handshakeId,
                  sender_device_id: senderDeviceId,
                  count: rl.count,
                  limit: rl.limit,
                })
                sendError(res, 429, {
                  error: 'sandbox_context_sync_throttled',
                  code: 'sandbox_context_sync_throttled',
                  detail: 'context_sync rate limit exceeded for this sandbox device.',
                })
                return
              }
            }
          }
        }

        // Capsule-type whitelist for non-message-package envelopes.
        // Source of truth: this constant. Mirrored on the client at
        // apps/electron-vite-project/electron/main/handshake/p2pTransport.ts —
        // both `RELAY_HANDSHAKE_CAPSULE_TYPES` and
        // `COORDINATION_RELAY_ALLOWED_CAPSULE_TYPES` must stay in sync with
        // this list. Message packages (qBEAP/pBEAP) bypass this check
        // entirely (`isMessagePackage` above).
        //
        // `initiate` is conditionally allowed: only for internal (same-principal)
        // handshakes, and only when both device ids are present and resolve to
        // a registered same-principal route. The initiate-specific guard
        // immediately below this whitelist enforces those preconditions and
        // produces dedicated error codes (`initiate_external_not_allowed`,
        // `initiate_missing_routing_fields`, `no_route_for_internal_initiate`)
        // so the client can distinguish them from generic post-route failures.
        // External (cross-user) initiates must still be delivered out-of-band
        // (file/email/USB) — they are rejected here with 400.
        if (!isMessagePackage) {
          const RELAY_ALLOWED_TYPES = ['accept', 'context_sync', 'refresh', 'revoke', 'inference:chat', 'inference:response', 'initiate', SEALED_SERVICE_RPC_CAPSULE_TYPE]
          const capsuleType = typeof parsed?.capsule_type === 'string' ? parsed.capsule_type : ''
          if (!RELAY_ALLOWED_TYPES.includes(capsuleType)) {
            sendError(res, 400, {
              error: 'capsule_type_not_allowed',
              detail: `Type '${capsuleType || 'unknown'}' must be delivered out-of-band (file, email, USB). Relay accepts: ${RELAY_ALLOWED_TYPES.join(', ')}`,
            })
            return
          }

          // ── Initiate-specific guard: only internal handshakes may relay ──
          if (capsuleType === 'initiate') {
            const handshakeType =
              typeof route?.handshake_type === 'string' ? route.handshake_type.trim() : ''
            if (handshakeType !== 'internal') {
              sendError(res, 400, {
                error: 'initiate_external_not_allowed',
                code: 'initiate_external_not_allowed',
                detail:
                  'External initiates must be delivered out-of-band (file, email, USB). Only internal handshakes may traverse the relay.',
              })
              return
            }

            // Require both routing ids non-empty and distinct. The client-side
            // resolver (resolvePairingCodeViaCoordination, ipc.ts) populates
            // sender_device_id and receiver_device_id on the wire before
            // enqueue; this catches any pre-resolver client path that slips
            // through. Reported field names match the wire keys verbatim so
            // the renderer can surface them directly.
            const initSenderIdRaw = route?.sender_device_id
            const initReceiverIdRaw = route?.receiver_device_id
            const initSenderId =
              typeof initSenderIdRaw === 'string' && initSenderIdRaw.trim().length > 0
                ? initSenderIdRaw.trim()
                : ''
            const initReceiverId =
              typeof initReceiverIdRaw === 'string' && initReceiverIdRaw.trim().length > 0
                ? initReceiverIdRaw.trim()
                : ''
            const initiateMissing: string[] = []
            if (!initSenderId) initiateMissing.push('sender_device_id')
            if (!initReceiverId) initiateMissing.push('receiver_device_id')
            if (initSenderId && initReceiverId && initSenderId === initReceiverId) {
              initiateMissing.push('sender_device_id_distinct_from_receiver_device_id')
            }
            if (initiateMissing.length > 0) {
              sendError(res, 400, {
                error: 'initiate_missing_routing_fields',
                code: 'initiate_missing_routing_fields',
                detail: initiateMissing,
              })
              return
            }

            // Resolve same-principal route here so we can emit the
            // initiate-specific 404 instead of the generic 403 the existing
            // post-whitelist path uses for accept/context_sync/etc. The
            // detail string deliberately does NOT identify which side of the
            // pair is missing from the registry — that distinction would
            // leak whether the peer device exists in the account, which is
            // pairing-code information the relay must not expose.
            const initRoute = recipientForSender(regEntryPreRoute, identity.userId, initSenderId, identity.iss)
            if (!initRoute) {
              sendError(res, 404, {
                error: 'no_route_for_internal_initiate',
                code: 'no_route_for_internal_initiate',
                detail:
                  'Neither device is registered in the coordination service for this account, or the pairing code was never resolved.',
              })
              return
            }
            // Fall through to the existing post-whitelist routing block, which
            // re-resolves the route (one indexed lookup) and applies the
            // same-principal device-id-match guard at lines 429-460. That
            // belt-and-suspenders re-check is intentional — every relay POST
            // converges on a single routing path regardless of capsule_type.
          }
        }

        const senderDeviceIdRaw = route.sender_device_id
        const senderDeviceId =
          typeof senderDeviceIdRaw === 'string' && senderDeviceIdRaw.trim().length > 0
            ? senderDeviceIdRaw.trim()
            : undefined
        const samePrincipalRelay =
          regEntryPreRoute != null &&
          regEntryPreRoute.initiator_user_id === regEntryPreRoute.acceptor_user_id

        // For same-principal non-package capsules, sender_device_id is required for routing.
        // Check this before getRecipientForSender so the caller receives a specific 400
        // (missing field) rather than the generic 403 (ambiguous routing) that fires when
        // the routing lookup returns null due to an empty sender device ID.
        if (samePrincipalRelay && !isMessagePackage && !senderDeviceId) {
          sendError(res, 400, {
            error: 'internal_capsule',
            code: 'INTERNAL_CAPSULE_MISSING_DEVICE_ID',
            detail: 'sender_device_id is required for same-principal relay capsules',
          })
          return
        }

        const recipientRoute = recipientForSender(regEntryPreRoute, identity.userId, senderDeviceId, identity.iss)
        if (!recipientRoute) {
          if (samePrincipalRelay && !isMessagePackage) {
            sendError(res, 403, {
              error: 'INTERNAL_RELAY_ROUTING_AMBIGUOUS',
              code: 'INTERNAL_RELAY_ROUTING_AMBIGUOUS',
              detail:
                'Same-principal relay requires both devices registered with distinct ids; sender_device_id must match the registered initiator or acceptor device for this handshake',
            })
          } else {
            sendError(res, 403, {
              error: 'RELAY_RECIPIENT_RESOLUTION_FAILED',
              code: 'RELAY_RECIPIENT_RESOLUTION_FAILED',
              detail: 'Could not resolve recipient for this handshake and authenticated sender',
            })
          }
          return
        }
        const recipientUserId = recipientRoute.userId

        if (samePrincipalRelay && !isMessagePackage) {
          if (!senderDeviceId) {
            sendError(res, 400, {
              error: 'internal_capsule',
              code: 'INTERNAL_CAPSULE_MISSING_DEVICE_ID',
              detail: 'sender_device_id is required for same-principal relay capsules',
            })
            return
          }
          const receiverDeviceIdRaw = route.receiver_device_id
          const receiverDeviceId =
            typeof receiverDeviceIdRaw === 'string' && receiverDeviceIdRaw.trim().length > 0
              ? receiverDeviceIdRaw.trim()
              : undefined
          if (!receiverDeviceId) {
            sendError(res, 400, {
              error: 'internal_capsule',
              code: 'INTERNAL_CAPSULE_MISSING_DEVICE_ID',
              detail: 'receiver_device_id is required for same-principal relay capsules',
            })
            return
          }
          const expectedPeerDeviceId = recipientRoute.deviceId?.trim() ?? ''
          if (!expectedPeerDeviceId || receiverDeviceId !== expectedPeerDeviceId) {
            sendError(res, 403, {
              error: 'RELAY_RECEIVER_DEVICE_MISMATCH',
              code: 'RELAY_RECEIVER_DEVICE_MISMATCH',
              detail: 'receiver_device_id does not match registry route for this sender (device-scoped routing)',
            })
            return
          }
        }

        let recipientPending: number
        try {
          recipientPending = await store.countPendingForRecipient(recipientUserId)
        } catch {
          sendError(res, 503, { error: 'Storage unavailable' })
          return
        }
        /**
         * Same-principal capsules are unmetered: both endpoints belong to the same
         * wrdesk_user_id, so this traffic is device-to-device sync for a single user
         * and cannot be abused cross-account. samePrincipalRelay is derived from the
         * registry row fetched above — the caller cannot influence it. isSenderAuthorized
         * (checked earlier) has already confirmed identity.userId is one of the principals.
         */
        // Check and count the minute window in one step; given back if the capsule is refused
        // further down. The monthly quota is read here and counted by the store with the insert.
        let reservation: { release(): void } | null = null
        const monthKey = currentMonthKey()
        if (!samePrincipalRelay) {
          let monthlyUsed: number
          try {
            monthlyUsed = await store.getMonthlyUsage(identity.userId, monthKey)
          } catch {
            sendError(res, 503, { error: 'Storage unavailable' })
            return
          }
          const rateCheck = rateLimiter.tryReserve(identity.userId, identity, recipientPending, monthlyUsed)
          if (!rateCheck.ok) {
            sendError(res, 429, {
              error: 'Rate limit exceeded',
              limit: rateCheck.limit,
              tier: rateCheck.tier,
              upgrade_url: 'https://optirando.com/pricing',
            })
            return
          }
          reservation = rateCheck
        }

        /**
         * Sandbox entitlement gate — authorization-at-the-boundary.
         *
         * Sandbox orchestration is the paid feature. This gate runs on every
         * capsule that carries metadata.inbox_response_path.sandbox_clone = true,
         * regardless of same-principal status: a free-tier user syncing their own
         * devices does not get sandbox access for free. The unmetered path (PR 3)
         * removes the transport charge; it does not waive feature entitlement.
         *
         * Position: after isSenderAuthorized and same-principal evaluation, but
         * before storeCapsule, so unentitled callers receive an immediate 403 with
         * an upgrade URL rather than a silent acceptance followed by server-side
         * failure.
         */
        {
          const metaMaybe = parsed?.metadata
          const irp =
            metaMaybe != null && typeof metaMaybe === 'object'
              ? (metaMaybe as Record<string, unknown>).inbox_response_path
              : undefined
          const isSandboxClone =
            (isBeapV3Package(parsed) && isBeapV3SandboxClone(parsed as Record<string, unknown>)) ||
            (irp != null &&
              typeof irp === 'object' &&
              (irp as Record<string, unknown>).sandbox_clone === true)
          if (isSandboxClone && !hasSandboxEntitlement(identity.tier)) {
            reservation?.release()
            sendError(res, 403, {
              error: 'sandbox_entitlement_required',
              upgrade_url: 'https://optirando.com/pricing',
            })
            return
          }
        }

        const rawInput = {
          body,
          mime_type: 'application/json' as const,
          headers: { 'content-type': req.headers['content-type'] ?? 'application/json' },
        }
        const transportMeta = { source_ip: getClientIp(req) }
        const result = validateInput(rawInput, 'coordination_service', transportMeta)

        if (!result.success) {
          reservation?.release()
          sendError(res, 422)
          return
        }

        const id = randomUUID()
        const senderLimits = limitsForTier(identity.tier)
        // A revoke from a party closes the handshake: stored with the capsule, in one transaction,
        // the row and its health reports go and the id is recorded as closed. The stored revoke is
        // still delivered (delivery and the ACK do not need the row).
        const closesHandshake = !isMessagePackage && parsed?.capsule_type === 'revoke'
        const lookupUsedGetClientByDevice =
          recipientRoute.deviceId != null && String(recipientRoute.deviceId).trim().length > 0
        // Store and live push as one delivery event for the recipient (see wsManager).
        let outcome: { stored: false; reason: 'recipient_full' | 'monthly_quota' } | { stored: true; pushed: boolean }
        try {
          outcome = await wsManager.withRecipientLock(recipientUserId, async () => {
            const stored = await store.storeCapsule({
              id,
              handshakeId,
              senderUserId: identity.userId,
              recipientUserId,
              recipientDeviceId: recipientRoute.deviceId ?? null,
              capsuleJson: body,
              retentionDays: config.capsule_retention_days,
              ...(closesHandshake ? { closeHandshake: 'revoked' as const } : {}),
              // The stored-capsule limit and the monthly quota, bound to the insert
              // (same-principal traffic is unmetered).
              ...(samePrincipalRelay
                ? {}
                : {
                    maxPendingForRecipient: senderLimits.maxStored,
                    monthlyQuota: { userId: identity.userId, monthKey, limit: senderLimits.capsulesPerMonth },
                  }),
            })
            if (!stored.stored) return { stored: false as const, reason: stored.reason }
            const pushedLive = await wsManager.deliverCapsule(
              recipientRoute.userId,
              lookupUsedGetClientByDevice ? recipientRoute.deviceId : null,
              id,
              JSON.parse(body),
            )
            return { stored: true as const, pushed: pushedLive }
          })
        } catch {
          reservation?.release()
          sendError(res, 503, { error: 'Storage unavailable' })
          return
        }
        if (!outcome.stored) {
          reservation?.release()
          sendError(res, 429, {
            error: 'Rate limit exceeded',
            limit:
              outcome.reason === 'monthly_quota'
                ? `${senderLimits.capsulesPerMonth}/month`
                : `${senderLimits.maxStored} stored`,
            tier: identity.tier,
            upgrade_url: 'https://optirando.com/pricing',
          })
          return
        }

        const connectedDeviceIds = wsManager.listConnectedDeviceIdsForUser(recipientUserId)
        const targetRecv = (recipientRoute.deviceId ?? '').trim()
        const sameUserHasOtherDeviceSessions =
          targetRecv.length > 0
            ? connectedDeviceIds.some((id) => id !== targetRecv)
            : connectedDeviceIds.length > 0
        const pushed = outcome.pushed
        const capType = typeof parsed?.capsule_type === 'string' ? parsed.capsule_type : null
        if (pushed) {
          console.log(
            '[RELAY-QUEUE] push_live',
            JSON.stringify({
              handshake_id: handshakeId,
              capsule_type: capType,
              sender_user_id: identity.userId,
              sender_device_id: senderDeviceId ?? null,
              receiver_user_id: routeForLog(recipientUserId),
              receiver_device_id: recipientRoute.deviceId ?? null,
              lookup_used_get_client_by_device: lookupUsedGetClientByDevice,
              connected_device_ids_for_recipient_user: connectedDeviceIds,
              same_user_has_other_device_sessions: sameUserHasOtherDeviceSessions,
              coordinationRelayDelivery: 'pushed_live',
            }),
          )
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ status: 'Capsule delivered' }))
        } else {
          console.log(
            '[RELAY-QUEUE] stored_offline',
            JSON.stringify({
              handshake_id: handshakeId,
              capsule_type: capType,
              sender_user_id: identity.userId,
              sender_device_id: senderDeviceId ?? null,
              receiver_user_id: routeForLog(recipientUserId),
              receiver_device_id: recipientRoute.deviceId ?? null,
              lookup_used_get_client_by_device: lookupUsedGetClientByDevice,
              any_client_connected_for_recipient_user: connectedDeviceIds.length > 0,
              connected_device_ids_for_recipient_user: connectedDeviceIds,
              same_user_has_other_device_sessions: sameUserHasOtherDeviceSessions,
              coordinationRelayDelivery: 'queued_recipient_offline',
              note: 'Recipient had no matching live WebSocket (offline or user+device mismatch); will drain on WS connect / register-handshake flush',
            }),
          )
          res.writeHead(202, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ status: 'Capsule stored, recipient offline' }))
        }
        return
      }

      sendError(res, 404)
    })().catch((err: unknown) => {
      // A request never ends without an answer, and a failure never ends the process: the store
      // unavailable → 503 "Storage unavailable" (as on the routes that check it themselves), any
      // other error → 500. Logged by error class only.
      const unavailable = err instanceof RelayStoreUnavailableError
      console.error('[Coordination] REQUEST_FAILED', {
        method: req.method,
        path: (req.url ?? '').split('?')[0],
        error: err instanceof Error ? err.name : typeof err,
      })
      if (res.headersSent) {
        res.destroy()
        return
      }
      if (unavailable) sendError(res, 503, { error: 'Storage unavailable' })
      else sendError(res, 500)
    })
  }
}

export async function createServer(config: CoordinationConfig): Promise<{
  server: http.Server | https.Server
  relay: RelayInstance
}> {
  // PostgreSQL is the relay's only store (decision D1); there is no other store to fall back to.
  if (!config.pg) throw new Error('the relay needs its PostgreSQL settings (COORD_PG_*); it has no other store')
  const store: RelayStore = createPostgresRelayStore(config.pg, {
    replicasExpected: config.pg_replicas_expected ?? 0,
    backupRepositoryConfigured: config.backup_repository_configured === true,
  })
  // Refuses to start (throws) when the store cannot serve: unreachable, wrong schema, TLS not as
  // configured, a superuser role, or a replica.
  await store.init()

  const auth = createAuth({
    oidc_issuer: config.oidc_issuer,
    oidc_jwks_url: config.oidc_jwks_url,
    oidc_audience: config.oidc_audience,
  }, config.routing_keys)

  const rateLimiter = createRateLimiter()
  const wsManager = createWsManager(store)
  const health = createHealth(store, auth, wsManager)

  const relay: RelayInstance = {
    store,
    auth,
    rateLimiter,
    wsManager,
    health,
  }

  const handler = createRequestHandler(config, relay)

  let server: http.Server | https.Server
  if (config.tls_cert_path && config.tls_key_path) {
    const [cert, key] = await Promise.all([
      readFile(config.tls_cert_path),
      readFile(config.tls_key_path),
    ])
    server = https.createServer({ cert, key }, handler)
  } else {
    server = http.createServer(handler)
  }

  const wsLimits = { ...WS_LIMITS, ...config.ws_limits }
  const logConnection = createConnectionLog()
  /** Open sockets that are not signed in. */
  const notSignedIn = new Set<import('ws').WebSocket>()

  const wss = new WebSocketServer({
    server,
    path: '/beap/ws',
    maxPayload: wsLimits.maxPayloadBytes,
    // U+0000 in the device id (a looked-up and stored field) is refused at the upgrade with 400 (F6).
    verifyClient: (info, done) => {
      const q = new URL(info.req.url ?? '/', 'ws://relay.invalid').searchParams
      if (hasNul(q.get('device_id'), q.get('token'), q.get('access_token'))) {
        done(false, 400, 'Bad Request')
        return
      }
      if (notSignedIn.size >= wsLimits.maxNotSignedIn) {
        logConnection('WS not accepted: too many connections waiting for sign-in')
        done(false, 503, 'Service Unavailable')
        return
      }
      done(true)
    },
  })

  const onConnection = async (ws: import('ws').WebSocket, req: http.IncomingMessage): Promise<void> => {
    const url = new URL(req.url ?? '/', 'ws://relay.invalid')
    const deviceId = url.searchParams.get('device_id') || 'default'
    // Decision D-B: the login token travels only in the Authorization header. A token in the URL
    // (where proxies and access logs keep it) is refused, whatever else the request carries; there
    // is no second way in. The URL is never logged.
    if (url.searchParams.has('token') || url.searchParams.has('access_token')) {
      closeConnection(ws, WS_CLOSE_TOKEN_IN_URL, 'token_in_url_refused: send the token in the Authorization header')
      return
    }
    const token = auth.extractBearerToken(req.headers.authorization)

    if (!token) {
      closeConnection(ws, 4001, 'Unauthorized')
      return
    }

    const signInTimer = setTimeout(() => {
      logConnection('WS sign-in took too long')
      closeConnection(ws, 1013, 'Try Again Later')
    }, wsLimits.signInTimeoutMs)
    const identity = await auth.validateOidcToken(token).finally(() => clearTimeout(signInTimer))
    // The socket may have closed in the meantime; only an open one is registered.
    if (ws.readyState !== ws.OPEN) return
    if (!identity) {
      closeConnection(ws, 4001, 'Unauthorized')
      return
    }

    if (wsManager.getConnectedCount() >= config.max_connections) {
      console.warn('[Coordination] WS_MAX_CONNECTIONS_REACHED', {
        current: wsManager.getConnectedCount(),
        limit: config.max_connections,
      })
      closeConnection(ws, 1013, 'Try Again Later')
      return
    }

    notSignedIn.delete(ws)
    log.info('WS connected', { userId: identity.userId, deviceId })

    ws.on('pong', () => wsManager.onPong(ws))

    wsManager.handleConnection(ws, identity, deviceId)

    ws.on('message', (data: Buffer | string) => {
      try {
        const text = typeof data === 'string' ? data : data.toString('utf8')
        const msg = JSON.parse(text) as {
          type?: string
          ids?: unknown
          relay_id?: unknown
          handshake_id?: unknown
          row_id?: unknown
          status?: unknown
          reason_code?: unknown
          retryable?: unknown
        }
        if (msg?.type === 'ack' && Array.isArray(msg.ids)) {
          const ids = msg.ids.filter((x): x is string => typeof x === 'string' && !hasNul(x))
          const userId = wsManager.getUserIdForWs(ws)
          if (userId) {
            wsManager.handleAck(userId, ids).catch((err) => {
              // storage failed: the capsules stay unacknowledged and are delivered again
              logContainedFailure('ws_ack', err)
            })
          }
          return
        }
        if (msg?.type === 'beap_ingest_ack') {
          void forwardIngestAck(msg).catch((err) => {
            // storage failed: the ack is dropped (the sender's own retry rules apply)
            logContainedFailure('ws_ingest_ack', err)
          })
        }
      } catch {
        // ignore malformed
      }
    })

    /** Typed answer to a beap_ingest_ack whose capsule route is gone (wire contract version 4). */
    function sendIngestAckRefused(relayId: string, handshakeId: string, rowId: string): void {
      console.log(
        '[RELAY-QUEUE] beap_ingest_ack_refused',
        JSON.stringify({ relay_id: relayId, handshake_id: handshakeId, reason: INGEST_ACK_ROUTE_GONE }),
      )
      if (ws.readyState !== ws.OPEN) return
      ws.send(
        JSON.stringify({
          type: BEAP_INGEST_ACK_REFUSED_FRAME_TYPE,
          relay_id: relayId,
          handshake_id: handshakeId,
          row_id: rowId,
          reason: INGEST_ACK_ROUTE_GONE,
        }),
      )
    }

    async function forwardIngestAck(msg: {
      relay_id?: unknown
      handshake_id?: unknown
      row_id?: unknown
      status?: unknown
      reason_code?: unknown
      retryable?: unknown
    }): Promise<void> {
      const relayId = typeof msg.relay_id === 'string' ? msg.relay_id.trim() : ''
      const handshakeId = typeof msg.handshake_id === 'string' ? msg.handshake_id.trim() : ''
      const rowId = typeof msg.row_id === 'string' ? msg.row_id.trim() : ''
      const ackIdentity = wsManager.getIdentityForWs(ws)
      if (!relayId || !handshakeId || !rowId || !ackIdentity) return
      if (hasNul(relayId, handshakeId, rowId)) return
      const route = await store.getCapsuleRelayRoute(relayId)
      if (!route || route.recipientUserId !== ackIdentity.userId) {
        // Neither the capsule nor its forwarding stub is (still) there for this receiver: the
        // capsule was acknowledged and its stub removed (forwarded, or one hour after the ACK), or
        // the id is unknown. The two cases answer alike, so the frame tells nothing about other
        // accounts' capsules.
        sendIngestAckRefused(relayId, handshakeId, rowId)
        return
      }
      // The ack must name the handshake of the capsule it answers (a recipient cannot attribute
      // a typed error to another handshake's sender).
      if (route.handshakeId !== handshakeId) {
        console.log(
          '[RELAY-QUEUE] beap_ingest_ack_rejected',
          JSON.stringify({ relay_id: relayId, handshake_id: handshakeId, reason: 'handshake_mismatch' }),
        )
        return
      }
      /**
       * Full-claim ack binding [VII.3.8/3.10]: when the registry row for this
       * handshake still exists, the acking connection's (sub, iss) must match a
       * registered principal side — a same-sub connection from a different
       * issuer is dropped here (the cross-SSO beap_ingest_ack defect class).
       * If the row TTL-expired while the capsule was pending, the sub-only
       * route match above remains the authority (legacy-compatible), logged.
       */
      const registryRow = await store.getHandshake(handshakeId)
      if (registryRow) {
        if (
          !identityMatchesPrincipal(registryRow, {
            sub: ackIdentity.userId,
            iss: ackIdentity.iss,
          })
        ) {
          console.log(
            '[RELAY-QUEUE] beap_ingest_ack_rejected',
            JSON.stringify({
              relay_id: relayId,
              handshake_id: handshakeId,
              reason: 'full_claim_identity_mismatch',
            }),
          )
          return
        }
      } else {
        console.log(
          '[RELAY-QUEUE] beap_ingest_ack_registry_row_absent',
          JSON.stringify({ relay_id: relayId, handshake_id: handshakeId }),
        )
      }
      const pushed = wsManager.pushBeapIngestAck(
        route.senderUserId,
        route.senderDeviceId,
        {
          relay_id: relayId,
          handshake_id: handshakeId,
          row_id: rowId,
          status: msg.status === 'error' ? 'error' : 'ok',
          ...(typeof msg.reason_code === 'string' ? { reason_code: msg.reason_code } : {}),
          ...(msg.retryable === true ? { retryable: true } : {}),
        },
        ws,
      )
      if (pushed) {
        await store.markIngestAckForwarded(relayId)
        console.log(
          '[RELAY-QUEUE] beap_ingest_ack_forwarded',
          JSON.stringify({
            relay_id: relayId,
            handshake_id: handshakeId,
            sender_user_id: route.senderUserId,
            sender_device_id: route.senderDeviceId,
          }),
        )
      }
    }
  }
  // A failure while a connection is set up closes that socket (1011); it never ends the process.
  wss.on('connection', (ws: import('ws').WebSocket, req: http.IncomingMessage) => {
    ws.on('error', () => {
      logConnection('WS connection ended with an error')
      endAfterCloseWait(ws)
    })
    notSignedIn.add(ws)
    ws.once('close', () => notSignedIn.delete(ws))
    onConnection(ws, req).catch((err) => {
      logContainedFailure('ws_connection', err)
      try {
        closeConnection(ws, 1011, 'Internal error')
      } catch {
        /* already closed */
      }
    })
  })

  wsManager.startHeartbeat(config.ws_heartbeat_interval)

  return { server, relay }
}
