/**
 * Coordination Service — WebSocket connection manager
 * Ephemeral connection state only. No authoritative session state in memory.
 *
 * Delivery events for one recipient account (a connect drain, a flush, a live push after a
 * capsule was stored) run one at a time under a per-account lock, and live pushes to a socket
 * whose connect drain is still running are held and sent after it (skipping what the drain
 * already sent). So a capsule is sent once per delivery event, as with a synchronous store.
 * One relay process only (decision F5).
 */

import type { WebSocket } from 'ws'
import { relayHelloFrame } from '@repo/ingestion-core'
import { relayBuildStamp } from './health.js'
import { logContainedFailure } from './containedFailure.js'
import type { ValidatedIdentity } from './auth.js'
import type { RelayStore } from './relayStore.js'
import { isEmailRoute, routeForLog } from './emailRoute.js'

/** The part of the relay store the connection manager uses. */
export type WsStore = Pick<
  RelayStore,
  'getPendingCapsules' | 'markPushed' | 'getPendingDeviceAggregateForUser' | 'acknowledgeCapsules'
>

export interface ConnectedClient {
  userId: string
  /** Fingerprints of the account's verified address (D-A); the address itself is not kept. */
  emailRoutes: readonly string[]
  /** OIDC issuer from the validated connection token — part of the full-claim identity [VII.3.8]. */
  iss: string
  deviceId: string
  ws: WebSocket
  connectedAt: Date
  lastPing: Date
  /** The connect drain for this socket has not finished: live pushes are held. */
  draining: boolean
  /** Live pushes held during the connect drain, in arrival order. */
  held: Array<{ id: string; payload: string }>
}

const PONG_TIMEOUT_MS = 10_000

/** Default device id when the client does not send one (single connection per user, legacy behavior). */
const DEFAULT_DEVICE_ID = '_default'

function compositeKey(userId: string, deviceId: string): string {
  return `${userId}:${deviceId}`
}

function parseCompositeKey(key: string): { userId: string; deviceId: string } {
  const i = key.indexOf(':')
  if (i === -1) return { userId: key, deviceId: DEFAULT_DEVICE_ID }
  return { userId: key.slice(0, i), deviceId: key.slice(i + 1) }
}

async function logOrphanedPendingForUser(
  store: WsStore,
  getClientsByUser: (userId: string) => ConnectedClient[],
  userId: string,
  context: { reason: string; client_device_id?: string },
): Promise<void> {
  let summary: Array<{ recipient_device_id: string | null; count: number }> = []
  try {
    summary = await store.getPendingDeviceAggregateForUser(userId)
  } catch (err) {
    logContainedFailure('orphan_check', err)
    return
  }
  if (summary.length === 0) return
  const connectedDeviceIds = new Set(getClientsByUser(userId).map((c) => c.deviceId))
  const hasLegacyDefaultClient = [...connectedDeviceIds].some(
    (id) => id === DEFAULT_DEVICE_ID || id === 'default',
  )
  for (const row of summary) {
    if (row.count <= 0) continue
    const d = row.recipient_device_id
    if (d == null || d === '') continue
    if (connectedDeviceIds.has(d)) continue
    console.log(
      '[RELAY-QUEUE] pending_cannot_drain_device_mismatch',
      JSON.stringify({
        reason: context.reason,
        client_device_id: context.client_device_id ?? null,
        recipient_user_id: userId,
        pending_count: row.count,
        pending_recipient_device_id: d,
        connected_device_ids: [...connectedDeviceIds],
        no_matching_live_client_for_pending_device: true,
        likely_legacy_default_ws: hasLegacyDefaultClient,
      }),
    )
  }
}

/** One WebSocket: send all pending rows matching this (user, e-mail routes, device) per store.getPendingCapsules. */
async function deliverPendingToWs(
  store: WsStore,
  userId: string,
  emailRoutes: readonly string[],
  deviceId: string,
  send: (jsonUtf8: string) => void,
  sentIds?: Set<string>,
): Promise<number> {
  const pending = await store.getPendingCapsules(userId, emailRoutes, deviceId)
  let n = 0
  for (const { id, capsule_json } of pending) {
    try {
      const capObj = JSON.parse(capsule_json) as Record<string, unknown>
      const payload = JSON.stringify({ type: 'capsule', id, capsule: capObj })
      send(payload)
      sentIds?.add(id)
      await store.markPushed(id)
      n++
      const hid = typeof capObj.handshake_id === 'string' ? capObj.handshake_id : null
      const ct = typeof capObj.capsule_type === 'string' ? capObj.capsule_type : null
      console.log(
        '[RELAY-QUEUE] delivered_queued',
        JSON.stringify({
          capsule_row_id: id,
          handshake_id: hid,
          capsule_type: ct,
          client_user_id: userId,
          client_device_id: deviceId,
        }),
      )
    } catch (err) {
      // malformed, send or storage failed: this capsule stays queued for the next event
      logContainedFailure('drain_capsule', err)
    }
  }
  return n
}

export interface WsManagerAdapter {
  handleConnection(ws: WebSocket, identity: ValidatedIdentity, deviceId?: string): void
  /**
   * Push any coordination_capsules still pending for this user to **already-connected** WebSocket
   * clients (per device, same as handleConnection). Use after register-handshake or explicit
   * /beap/flush-queued so offline-stored (HTTP 202) capsules reach recipients without reconnecting.
   */
  flushPendingToConnectedClientsForUser(
    userId: string,
    emailRoutes: readonly string[],
    reason: 'register_handshake' | 'http_flush' | 'ws_connect',
  ): Promise<{ delivered: number }>
  /**
   * Run a delivery event for one recipient account under its lock (store a capsule and push it,
   * a flush, a connect drain): events for the same account never interleave.
   */
  withRecipientLock<T>(recipientUserId: string, fn: () => Promise<T>): Promise<T>
  /**
   * Live push of a stored capsule to the recipient's socket for this device (or, with no device,
   * the account's first socket). Call under withRecipientLock. True when the frame was sent (or
   * is held behind the socket's connect drain and sent right after it).
   */
  deliverCapsule(
    recipientUserId: string,
    recipientDeviceId: string | null,
    id: string,
    capsule: unknown,
  ): Promise<boolean>
  pushCapsule(recipientUserId: string, id: string, capsuleJson: string): Promise<boolean>
  /**
   * Transient P2P signaling (WebRTC) — not stored in coordination_capsules, not a BEAP capsule frame.
   */
  pushP2pSignal(
    recipientUserId: string,
    recipientDeviceId: string | null,
    id: string,
    payload: Record<string, unknown>,
  ): boolean
  pushSystemEvent(recipientUserId: string, event: string, payload?: Record<string, unknown>): boolean
  /** Cross-device BEAP delivery confirmation → sender coordination WS (not stored in DB). */
  pushBeapIngestAck(
    senderUserId: string,
    senderDeviceId: string | null,
    payload: Record<string, unknown>,
    excludeWs?: WebSocket,
  ): boolean
  handleAck(userId: string, ids: string[]): Promise<void>
  getConnectedCount(): number
  startHeartbeat(intervalMs: number): ReturnType<typeof setInterval>
  onPong(ws: WebSocket): void
  getUserIdForWs(ws: WebSocket): string | undefined
  /** Full authenticated identity bound to this WebSocket (sub + iss), for full-claim checks. */
  getIdentityForWs(ws: WebSocket): { userId: string; iss: string } | undefined
  /** First connected client for this user (any device). Backward compatible with userId-only routing. */
  getClient(userId: string): ConnectedClient | undefined
  getClientByDevice(userId: string, deviceId: string): ConnectedClient | undefined
  getClientsByUser(userId: string): ConnectedClient[]
  listConnectedDeviceIdsForUser(userId: string): string[]
  removeClient(clientKey: string): void
}

export function createWsManager(store: WsStore): WsManagerAdapter {
  const clients = new Map<string, ConnectedClient>()
  const wsToClientKey = new WeakMap<WebSocket, string>()
  const locks = new Map<string, Promise<void>>()

  function withRecipientLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(userId) ?? Promise.resolve()
    const next = prev.then(fn)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    locks.set(userId, tail)
    void tail.then(() => {
      if (locks.get(userId) === tail) locks.delete(userId)
    })
    return next
  }

  /** Send now, or hold behind the socket's connect drain. Marks the capsule pushed once sent. */
  async function sendCapsuleFrame(client: ConnectedClient, id: string, payload: string): Promise<void> {
    if (client.draining) {
      client.held.push({ id, payload })
      return
    }
    client.ws.send(payload)
    await store.markPushed(id)
  }

  function removeClient(clientKey: string): void {
    clients.delete(clientKey)
  }

  function getClientsByUser(userId: string): ConnectedClient[] {
    const prefix = `${userId}:`
    const out: ConnectedClient[] = []
    for (const [key, client] of clients.entries()) {
      if (key === userId || key.startsWith(prefix)) {
        out.push(client)
      }
    }
    return out
  }

  function getClient(userId: string): ConnectedClient | undefined {
    const list = getClientsByUser(userId)
    return list[0]
  }

  function getClientByDevice(userId: string, deviceId: string): ConnectedClient | undefined {
    return clients.get(compositeKey(userId, deviceId))
  }

  function resolveClient(recipientUserId: string): ConnectedClient | undefined {
    if (clients.has(recipientUserId)) {
      return clients.get(recipientUserId)
    }
    const direct = getClient(recipientUserId)
    if (direct) return direct
    if (isEmailRoute(recipientUserId)) {
      for (const client of clients.values()) {
        if (client.emailRoutes.includes(recipientUserId)) return client
      }
    }
    return undefined
  }

  async function flushLocked(
    userId: string,
    emailRoutes: readonly string[],
    reason: 'register_handshake' | 'http_flush' | 'ws_connect',
  ): Promise<{ delivered: number }> {
      const list = getClientsByUser(userId)
      if (list.length === 0) {
        console.log(
          '[RELAY-QUEUE] drain_attempt',
          JSON.stringify({ reason, userId, device_count: 0, delivered: 0, note: 'no_online_recipient' }),
        )
        return { delivered: 0 }
      }
      let delivered = 0
      for (const client of list) {
        const routes = [...new Set([...emailRoutes, ...client.emailRoutes])]
        delivered += await deliverPendingToWs(store, userId, routes, client.deviceId, (payload) => {
          try {
            client.ws.send(payload)
          } catch {
            /* */
          }
        })
      }
      console.log(
        '[RELAY-QUEUE] drain_attempt',
        JSON.stringify({ reason, userId, device_count: list.length, delivered }),
      )
      if (delivered > 0) {
        console.log('[RELAY-QUEUE] delivered_queued', JSON.stringify({ userId, delivered, reason }))
      } else {
        console.log(
          '[RELAY-QUEUE] no_queued_for_connected_clients',
          JSON.stringify({ userId, reason, device_count: list.length }),
        )
      }
      await logOrphanedPendingForUser(store, getClientsByUser, userId, { reason })
      return { delivered }
  }

  return {
    handleConnection(ws: WebSocket, identity: ValidatedIdentity, deviceId?: string): void {
      const { userId } = identity
      const emailRoutes = identity.emailRoutes ?? []
      const did = deviceId?.trim() || DEFAULT_DEVICE_ID
      const clientKey = compositeKey(userId, did)
      if (clients.has(clientKey)) {
        clients.get(clientKey)!.ws.terminate()
      }
      // First frame of every session: the wire contract version and the build (S3.1).
      try {
        ws.send(JSON.stringify(relayHelloFrame(relayBuildStamp().commit)))
      } catch {
        /* socket already gone; the close handler cleans up */
      }
      const client: ConnectedClient = {
        userId,
        emailRoutes,
        iss: identity.iss,
        deviceId: did,
        ws,
        connectedAt: new Date(),
        lastPing: new Date(),
        draining: true,
        held: [],
      }
      clients.set(clientKey, client)
      wsToClientKey.set(ws, clientKey)

      // Only the registered socket may deregister its key: a socket replaced by a newer
      // connection of the same (user, device) closes after the new one registered, and
      // must not remove the new registration (live push would then miss the device).
      const removeIfCurrent = (): void => {
        if (clients.get(clientKey)?.ws === ws) removeClient(clientKey)
      }
      ws.on('close', removeIfCurrent)
      ws.on('error', removeIfCurrent)

      void withRecipientLock(userId, async () => {
        const drained = new Set<string>()
        try {
          const deliveredOnConnect = await deliverPendingToWs(
            store,
            userId,
            emailRoutes,
            did,
            (payload) => {
              ws.send(payload)
            },
            drained,
          )
          if (deliveredOnConnect > 0) {
            console.log(
              '[RELAY-QUEUE] drain_attempt',
              JSON.stringify({ reason: 'ws_connect', userId, device_id: did, delivered: deliveredOnConnect }),
            )
          }
        } catch (err) {
          // storage failed: the capsules stay queued for the next delivery event
          logContainedFailure('ws_connect_drain', err)
        } finally {
          // Live pushes that arrived during the drain, minus what the drain already sent.
          const held = client.held
          client.held = []
          client.draining = false
          for (const h of held) {
            if (drained.has(h.id)) continue
            try {
              ws.send(h.payload)
              await store.markPushed(h.id)
            } catch (err) {
              /* send or storage failed: stays unacknowledged, delivered on the next event */
              logContainedFailure('ws_connect_held', err)
            }
          }
        }
        await logOrphanedPendingForUser(store, getClientsByUser, userId, { reason: 'ws_connect', client_device_id: did })
      }).catch((err) => logContainedFailure('ws_connect', err))
    },

    withRecipientLock,

    flushPendingToConnectedClientsForUser(
      userId: string,
      emailRoutes: readonly string[],
      reason: 'register_handshake' | 'http_flush' | 'ws_connect',
    ): Promise<{ delivered: number }> {
      return withRecipientLock(userId, () => flushLocked(userId, emailRoutes, reason))
    },

    async deliverCapsule(
      recipientUserId: string,
      recipientDeviceId: string | null,
      id: string,
      capsule: unknown,
    ): Promise<boolean> {
      const d = (recipientDeviceId ?? '').trim()
      const target = d.length > 0 ? getClientByDevice(recipientUserId, d) : getClient(recipientUserId)
      if (!target) return false
      try {
        await sendCapsuleFrame(target, id, JSON.stringify({ type: 'capsule', id, capsule }))
        return true
      } catch (err) {
        // send or storage failed: the capsule stays queued and is delivered on the next event
        logContainedFailure('live_push', err)
        return false
      }
    },

    async pushCapsule(recipientUserId: string, id: string, capsuleJson: string): Promise<boolean> {
      const target = resolveClient(recipientUserId)
      if (!target) return false
      try {
        await sendCapsuleFrame(target, id, JSON.stringify({ type: 'capsule', id, capsule: JSON.parse(capsuleJson) }))
        return true
      } catch (err) {
        logContainedFailure('live_push', err)
        return false
      }
    },

    pushP2pSignal(
      recipientUserId: string,
      recipientDeviceId: string | null,
      id: string,
      payload: Record<string, unknown>,
    ): boolean {
      const d = (recipientDeviceId ?? '').trim()
      const target = d.length > 0 ? getClientByDevice(recipientUserId, d) : getClient(recipientUserId)
      if (!target) return false
      try {
        target.ws.send(JSON.stringify({ type: 'p2p_signal', id, payload }))
        return true
      } catch {
        return false
      }
    },

    pushBeapIngestAck(
      senderUserId: string,
      senderDeviceId: string | null,
      payload: Record<string, unknown>,
      excludeWs?: WebSocket,
    ): boolean {
      const msg = JSON.stringify({ type: 'beap_ingest_ack', ...payload })
      const d = (senderDeviceId ?? '').trim()
      const trySend = (client: ConnectedClient | undefined): boolean => {
        if (!client) return false
        if (excludeWs && client.ws === excludeWs) return false
        try {
          client.ws.send(msg)
          return true
        } catch {
          return false
        }
      }
      if (d.length > 0) {
        if (trySend(getClientByDevice(senderUserId, d))) return true
      } else if (trySend(getClient(senderUserId))) {
        return true
      }
      for (const client of getClientsByUser(senderUserId)) {
        if (d.length > 0 && client.deviceId === d) continue
        if (trySend(client)) return true
      }
      return false
    },

    pushSystemEvent(
      recipientUserId: string,
      event: string,
      payload: Record<string, unknown> = {},
    ): boolean {
      const target = resolveClient(recipientUserId)
      if (!target) return false

      try {
        target.ws.send(JSON.stringify({
          type: 'system_event',
          event,
          ...payload,
          timestamp: new Date().toISOString(),
        }))
        console.log(`[Coordination] System event '${event}' pushed to user ${routeForLog(recipientUserId)}`)
        return true
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(`[Coordination] Failed to push system event to ${routeForLog(recipientUserId)}:`, msg)
        return false
      }
    },

    async handleAck(userId: string, ids: string[]): Promise<void> {
      if (ids.length === 0) return
      const first = getClient(userId)
      await store.acknowledgeCapsules(ids, userId, first?.emailRoutes ?? [])
    },

    getConnectedCount(): number {
      return clients.size
    },

    startHeartbeat(intervalMs: number): ReturnType<typeof setInterval> {
      return setInterval(() => {
        const now = Date.now()
        for (const [clientKey, client] of clients.entries()) {
          if (now - client.lastPing.getTime() > intervalMs + PONG_TIMEOUT_MS) {
            client.ws.terminate()
            removeClient(clientKey)
            continue
          }
          client.lastPing = new Date()
          client.ws.ping()
        }
      }, intervalMs)
    },

    onPong(ws: WebSocket): void {
      const clientKey = wsToClientKey.get(ws)
      if (clientKey) {
        const client = clients.get(clientKey)
        if (client) client.lastPing = new Date()
      }
    },

    getUserIdForWs(ws: WebSocket): string | undefined {
      const clientKey = wsToClientKey.get(ws)
      if (!clientKey) return undefined
      return parseCompositeKey(clientKey).userId
    },

    getIdentityForWs(ws: WebSocket): { userId: string; iss: string } | undefined {
      const clientKey = wsToClientKey.get(ws)
      if (!clientKey) return undefined
      const client = clients.get(clientKey)
      if (!client) return undefined
      return { userId: client.userId, iss: client.iss }
    },

    getClient,
    getClientByDevice,
    getClientsByUser,
    listConnectedDeviceIdsForUser(userId: string): string[] {
      return getClientsByUser(userId).map((c) => c.deviceId)
    },
    removeClient,
  }
}
