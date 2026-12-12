/**
 * Coordination Service — RelayStore on encrypted SQLite.
 *
 * The SQLite driver is synchronous, so every method runs to completion in one call and is
 * atomic by construction. The methods return promises only to satisfy the RelayStore
 * interface; their work is done before they return (callers and white-box tests may rely on
 * that, e.g. a cleanup followed by a direct read).
 */

import type { CoordinationConfig } from './config.js'
import type { ValidatedIdentity } from './auth.js'
import { createStore, type StoreAdapter } from './store.js'
import type { RelayDatabase } from './storageCrypto.js'
import { createHandshakeRegistry, type HandshakeRegistryAdapter, type CallerIdentity } from './handshakeRegistry.js'
import { createPairingCodeRegistry, type PairingCodeRegistryAdapter } from './pairingCodeRegistry.js'
import type { RelayStore, StoreCapsuleInput, StoreCapsuleResult, HandshakeRegistration } from './relayStore.js'

export interface SqliteRelayStore extends RelayStore {
  readonly kind: 'sqlite'
  /** SQLite only, for white-box tests and the SQLite tools: the open database handle. */
  getDb(): RelayDatabase
  /** SQLite only: the synchronous store and registries underneath. */
  readonly sync: {
    store: StoreAdapter
    handshakeRegistry: HandshakeRegistryAdapter
    pairingCodeRegistry: PairingCodeRegistryAdapter
  }
}

/** Run a synchronous body and hand its result (or its error) back as a promise. */
function run<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn())
  } catch (err) {
    return Promise.reject(err)
  }
}

export function createSqliteRelayStore(config: CoordinationConfig): SqliteRelayStore {
  const store = createStore(config)
  const handshakeRegistry = createHandshakeRegistry(store)
  const pairingCodeRegistry = createPairingCodeRegistry(store)

  return {
    kind: 'sqlite',
    sync: { store, handshakeRegistry, pairingCodeRegistry },
    getDb: () => store.getDb(),

    init: () => run(() => store.init()),
    close: () => run(() => store.close()),
    checkHealth: () => store.checkHealth(),
    storageEncrypted: () => run(() => store.storageEncrypted()),

    storeCapsule: (c: StoreCapsuleInput) =>
      run((): StoreCapsuleResult => {
        // One synchronous call: the pending count and the insert cannot interleave with another request.
        if (c.maxPendingForRecipient !== undefined && store.countPendingForRecipient(c.recipientUserId) >= c.maxPendingForRecipient) {
          return { stored: false, reason: 'recipient_full' }
        }
        store.storeCapsule(c.id, c.handshakeId, c.senderUserId, c.recipientUserId, c.recipientDeviceId, c.capsuleJson, c.retentionDays)
        return { stored: true }
      }),
    getPendingCapsules: (userId, email, deviceId) => run(() => store.getPendingCapsules(userId, email, deviceId)),
    markPushed: (id) => run(() => store.markPushed(id)),
    getCapsuleRelayRoute: (id) => run(() => store.getCapsuleRelayRoute(id)),
    acknowledgeCapsules: (ids, userId, email) => run(() => store.acknowledgeCapsules(ids, userId, email)),
    countPending: () => run(() => store.countPending()),
    countPendingForRecipient: (userId) => run(() => store.countPendingForRecipient(userId)),
    getPendingDeviceAggregateForUser: (userId) => run(() => store.getPendingDeviceAggregateForUser(userId)),
    cleanupExpired: () => run(() => store.cleanupExpired()),
    cleanupAcknowledged: () => run(() => store.cleanupAcknowledged()),
    cleanupStaleHandshakes: (ttl) => run(() => store.cleanupStaleHandshakes(ttl)),

    registerHandshake: (r: HandshakeRegistration, caller: CallerIdentity) =>
      run(() =>
        handshakeRegistry.registerHandshake(
          r.handshakeId,
          r.initiatorUserId,
          r.acceptorUserId,
          r.initiatorEmail,
          r.acceptorEmail,
          r.initiatorDeviceId,
          r.acceptorDeviceId,
          r.initiatorDeviceRole,
          r.acceptorDeviceRole,
          r.initiatorDeviceName,
          r.acceptorDeviceName,
          caller,
        ),
      ),
    getHandshake: (id) => run(() => handshakeRegistry.getHandshake(id)),

    upsertHandshakeHealthReport: (h, d, u, tier, reason, kind) =>
      run(() => store.upsertHandshakeHealthReport(h, d, u, tier, reason, kind)),
    getHandshakeHealthReport: (h, d) => run(() => store.getHandshakeHealthReport(h, d)),

    registerPairingCode: (userId, instanceId, code, name) =>
      run(() => pairingCodeRegistry.registerPairingCode(userId, instanceId, code, name)),
    resolvePairingCode: (userId, code) => run(() => pairingCodeRegistry.resolvePairingCode(userId, code)),

    getCachedIdentity: (tokenHash) =>
      run(() => {
        const row = store
          .getDb()
          .prepare(
            `SELECT user_id, email, tier FROM coordination_token_cache
             WHERE token_hash = ? AND expires_at > ?`,
          )
          .get(tokenHash, new Date().toISOString()) as { user_id: string; email: string; tier: string } | undefined
        return row ? { userId: row.user_id, email: row.email, tier: row.tier } : null
      }),
    cacheIdentity: (tokenHash: string, identity: ValidatedIdentity, ttlMs: number) =>
      run(() => {
        const now = new Date()
        const expires = new Date(now.getTime() + ttlMs).toISOString()
        store
          .getDb()
          .prepare(
            `INSERT INTO coordination_token_cache (token_hash, user_id, email, tier, validated_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(token_hash) DO UPDATE SET user_id=excluded.user_id, email=excluded.email, tier=excluded.tier, validated_at=excluded.validated_at, expires_at=excluded.expires_at`,
          )
          .run(tokenHash, identity.userId, identity.email, identity.tier, now.toISOString(), expires)
      }),
  }
}
