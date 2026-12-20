/**
 * Handshake Pipeline Test Database
 *
 * A complete in-memory mock that handles all SQL used by the handshake DB layer
 * plus the ingestion audit/quarantine layer. Uses JavaScript Maps/Sets for
 * storage and regex-based SQL dispatch to avoid the native better-sqlite3 module.
 *
 * Covers:
 *   - handshakes (INSERT, UPDATE, SELECT by id, SELECT all, SELECT by state)
 *   - seen_capsule_hashes (INSERT, SELECT all for handshake)
 *   - context_block_versions (SELECT)
 *   - context_blocks (no-op for happy path)
 *   - audit_log (INSERT)
 *   - ingestion_audit_log (INSERT)
 *   - ingestion_quarantine (INSERT OR IGNORE)
 *   - sandbox_queue (INSERT OR IGNORE)
 *   - handshake_schema_migrations (INSERT OR REPLACE, SELECT)
 *   - ingestion_schema_migrations (INSERT, SELECT)
 */

export function createHandshakeTestDb() {
  const handshakes = new Map<string, any>()
  const seenHashes = new Map<string, Set<string>>() // handshake_id → Set<hash>
  const grants: any[] = [] // wr_grants (Phase 5)
  const offscopeEvents: any[] = [] // wr_grant_offscope_events (Phase 5)
  const auditLog: any[] = []
  const ingestionAuditLog: any[] = []
  const quarantine: any[] = []
  const sandboxQueue: any[] = []
  const contextBlocks: any[] = []
  const contextStore: any[] = []
  const contextBlockVersions = new Map<string, number>() // `${sender}:${blockId}` → version
  const migrations = new Set<number>()
  const ingestionMigrations = new Set<number>()

  // Handshake v4: hybrid key seeds (handshake_key_store) and core nonces (wr_core_nonces).
  const keyStore = new Map<string, { sig_seeds: string | null; kem_seeds: string | null }>()
  const coreNonces = new Map<string, string | null>() // `${scope}\u0000${nonce}` → bound_hash

  function prepare(sql: string) {
    return {
      run(...positional: any[]) {
        if (/^\s*ALTER TABLE/i.test(sql)) return { changes: 0 }
        if (/INSERT INTO handshake_key_store \(handshake_id, created_at, updated_at\)/i.test(sql)) {
          if (!keyStore.has(positional[0])) keyStore.set(positional[0], { sig_seeds: null, kem_seeds: null })
          return { changes: 1 }
        }
        if (/UPDATE handshake_key_store\s+SET sig_seeds = \?, kem_seeds = \?/i.test(sql)) {
          const [sig, kem, id] = positional
          const e = keyStore.get(id)
          if (!e || e.sig_seeds !== null || e.kem_seeds !== null) return { changes: 0 }
          keyStore.set(id, { sig_seeds: sig, kem_seeds: kem })
          return { changes: 1 }
        }
        if (/DELETE FROM handshake_key_store/i.test(sql)) {
          keyStore.delete(positional[0])
          return { changes: 1 }
        }
        if (/INSERT INTO wr_core_nonces/i.test(sql)) {
          coreNonces.set(`${positional[0]}\u0000${positional[1]}`, positional[2])
          return { changes: 1 }
        }
        // v4 sent chain (outboundV4.commitSentV4)
        if (/UPDATE handshakes SET last_seq_sent = \?, last_capsule_hash_sent = \? WHERE handshake_id = \? AND last_seq_sent <= \?/i.test(sql)) {
          const [seq, hash, id] = positional
          const e = handshakes.get(id)
          if (!e || (e.last_seq_sent ?? 0) > seq) return { changes: 0 }
          handshakes.set(id, { ...e, last_seq_sent: seq, last_capsule_hash_sent: hash })
          return { changes: 1 }
        }
        // v4 pins (peerKeyPins.ts)
        if (/UPDATE handshakes SET local_sig_kid = COALESCE/i.test(sql)) {
          const [sigKid, kemKid, ich, id] = positional
          const e = handshakes.get(id)
          if (!e) return { changes: 0 }
          handshakes.set(id, {
            ...e,
            local_sig_kid: sigKid ?? e.local_sig_kid ?? null,
            local_kem_kid: kemKid ?? e.local_kem_kid ?? null,
            initiate_core_hash: e.initiate_core_hash ?? ich ?? null,
          })
          return { changes: 1 }
        }
        if (/UPDATE handshakes SET peer_sig_kid = \?, peer_sig_keys = \?, peer_kem_kid = \?, peer_kem_keys = \?/i.test(sql)) {
          // The pin also fills the two peer key columns (peerKeyPins.pinPeerKeys).
          const [sk, sks, kk, kks, px, pm, id] = positional
          const e = handshakes.get(id)
          if (!e || e.peer_sig_kid) return { changes: 0 }
          handshakes.set(id, {
            ...e,
            peer_sig_kid: sk,
            peer_sig_keys: sks,
            peer_kem_kid: kk,
            peer_kem_keys: kks,
            peer_x25519_public_key_b64: px,
            peer_mlkem768_public_key_b64: pm,
          })
          return { changes: 1 }
        }
        if (/UPDATE handshakes SET peer_sig_kid = \?, peer_sig_keys = \? WHERE handshake_id = \? AND peer_sig_kid = \?/i.test(sql)) {
          const [sk, sks, id, from] = positional
          const e = handshakes.get(id)
          if (!e || e.peer_sig_kid !== from) return { changes: 0 }
          handshakes.set(id, { ...e, peer_sig_kid: sk, peer_sig_keys: sks })
          return { changes: 1 }
        }
        if (/UPDATE handshakes SET peer_kem_kid = \?, peer_kem_keys = \?/i.test(sql)) {
          const [kk, kks, px, pm, id] = positional
          const e = handshakes.get(id)
          if (!e || !e.peer_sig_kid) return { changes: 0 }
          handshakes.set(id, { ...e, peer_kem_kid: kk, peer_kem_keys: kks, peer_x25519_public_key_b64: px, peer_mlkem768_public_key_b64: pm })
          return { changes: 1 }
        }
        // Named-parameter call: single object arg
        const args = positional.length === 1 && typeof positional[0] === 'object' && positional[0] !== null && !Array.isArray(positional[0])
          ? positional[0]
          : null
        const pos = args ? [] : positional

        // INSERT INTO handshakes
        if (/INSERT INTO handshakes/i.test(sql)) {
          if (!args) return { changes: 0 }
          handshakes.set(args.handshake_id, { ...args })
          return { changes: 1 }
        }

        // UPDATE handshakes
        if (/UPDATE handshakes/i.test(sql)) {
          if (args) {
            const existing = handshakes.get(args.handshake_id)
            if (existing) handshakes.set(args.handshake_id, { ...existing, ...args })
            return { changes: existing ? 1 : 0 }
          }
          // Positional: UPDATE handshakes SET local_public_key = ?, local_private_key = ? WHERE handshake_id = ?
          if (/local_public_key.*local_private_key.*handshake_id/i.test(sql) && pos.length >= 3) {
            const handshakeId = pos[2]
            const existing = handshakes.get(handshakeId)
            if (existing) {
              handshakes.set(handshakeId, { ...existing, local_public_key: pos[0], local_private_key: pos[1] })
              return { changes: 1 }
            }
            return { changes: 0 }
          }
          // Positional: UPDATE handshakes SET counterparty_public_key = ? WHERE handshake_id = ?
          if (/counterparty_public_key.*WHERE handshake_id/i.test(sql) && pos.length >= 2) {
            const handshakeId = pos[1]
            const existing = handshakes.get(handshakeId)
            if (existing) {
              handshakes.set(handshakeId, { ...existing, counterparty_public_key: pos[0] })
              return { changes: 1 }
            }
            return { changes: 0 }
          }
          // Positional: UPDATE handshakes SET policy_selections = ? WHERE handshake_id = ?
          if (/policy_selections.*WHERE handshake_id/i.test(sql) && pos.length >= 2) {
            const handshakeId = pos[1]
            const existing = handshakes.get(handshakeId)
            if (existing) {
              handshakes.set(handshakeId, { ...existing, policy_selections: pos[0] })
              return { changes: 1 }
            }
            return { changes: 0 }
          }
          // Positional: context_sync_pending (tryEnqueueContextSync deferral)
          if (/context_sync_pending = \? WHERE handshake_id = \?/i.test(sql) && pos.length >= 2) {
            const handshakeId = pos[1]
            const existing = handshakes.get(handshakeId)
            if (existing) {
              handshakes.set(handshakeId, { ...existing, context_sync_pending: pos[0] })
              return { changes: 1 }
            }
            return { changes: 0 }
          }
          // Positional: updateHandshakeContextSyncEnqueued — durable post-accept context_sync
          if (
            /last_seq_sent = \?.*last_capsule_hash_sent = \?.*context_sync_pending = 0.*handshake_id = \?/is.test(sql) &&
            pos.length >= 3
          ) {
            const handshakeId = pos[2]
            const existing = handshakes.get(handshakeId)
            if (existing) {
              handshakes.set(handshakeId, {
                ...existing,
                last_seq_sent: pos[0],
                last_capsule_hash_sent: pos[1],
                context_sync_pending: 0,
              })
              return { changes: 1 }
            }
            return { changes: 0 }
          }
          return { changes: 0 }
        }

        // INSERT INTO seen_capsule_hashes
        if (/INSERT.*seen_capsule_hashes/i.test(sql)) {
          const hid = pos[0] ?? args?.handshake_id
          const hash = pos[1] ?? args?.capsule_hash
          if (hid && hash) {
            if (!seenHashes.has(hid)) seenHashes.set(hid, new Set())
            seenHashes.get(hid)!.add(hash)
          }
          return { changes: 1 }
        }

        // INSERT INTO audit_log
        if (/INSERT INTO audit_log/i.test(sql)) {
          auditLog.push({ sql, args: args ?? pos })
          return { changes: 1 }
        }

        // INSERT INTO wr_grants (Phase 5 grant objects)
        if (/INSERT INTO wr_grants/i.test(sql)) {
          grants.push({
            grant_id: pos[0],
            handshake_id: pos[1],
            grant_type: pos[2],
            direction: pos[3],
            scopes_json: pos[4],
            limit_extensions_json: pos[5],
            consent_id: pos[6],
            backfilled: pos[7],
            created_at: pos[8],
            revoked_at: null,
            revoke_reason: null,
          })
          return { changes: 1 }
        }

        // UPDATE wr_grants SET revoked_at
        if (/UPDATE wr_grants SET revoked_at/i.test(sql)) {
          const g = grants.find((x) => x.grant_id === pos[2])
          if (g) {
            g.revoked_at = pos[0]
            g.revoke_reason = pos[1]
            return { changes: 1 }
          }
          return { changes: 0 }
        }

        // INSERT INTO wr_grant_offscope_events
        if (/INSERT INTO wr_grant_offscope_events/i.test(sql)) {
          offscopeEvents.push({
            handshake_id: pos[0],
            grant_id: pos[1],
            scope: pos[2],
            kind: pos[3],
            source: pos[4],
            created_at: pos[5],
          })
          return { changes: 1 }
        }

        // INSERT INTO ingestion_audit_log
        if (/INSERT INTO ingestion_audit_log/i.test(sql)) {
          ingestionAuditLog.push({ args: args ?? pos })
          return { changes: 1 }
        }

        // INSERT OR IGNORE INTO ingestion_quarantine
        if (/INSERT.*ingestion_quarantine/i.test(sql)) {
          quarantine.push({ args: args ?? pos })
          return { changes: 1 }
        }

        // INSERT OR IGNORE INTO sandbox_queue
        if (/INSERT.*sandbox_queue/i.test(sql)) {
          sandboxQueue.push({ args: args ?? pos })
          return { changes: 1 }
        }

        // INSERT OR IGNORE INTO context_blocks
        if (/INSERT.*context_blocks/i.test(sql)) {
          const key = `${pos[0]}:${pos[1]}:${pos[2]}`
          const exists = contextBlocks.some(b =>
            b.sender_wrdesk_user_id === pos[0] && b.block_id === pos[1] && b.block_hash === pos[2]
          )
          if (!exists) {
            contextBlocks.push({
              sender_wrdesk_user_id: pos[0],
              block_id: pos[1],
              block_hash: pos[2],
              relationship_id: pos[3],
              handshake_id: pos[4],
              scope_id: pos[5],
              type: pos[6],
              data_classification: pos[7],
              version: pos[8],
              valid_until: pos[9],
              source: pos[10],
              payload: pos[11],
              embedding_status: 'pending',
              created_at: pos[12],
            })
            return { changes: 1 }
          }
          return { changes: 0 }
        }

        // INSERT OR IGNORE INTO context_store
        if (/INSERT.*context_store/i.test(sql) && pos.length >= 13) {
          const key = `${pos[2]}:${pos[0]}:${pos[1]}`
          const exists = contextStore.some((e: any) => e.handshake_id === pos[2] && e.block_id === pos[0] && e.block_hash === pos[1])
          if (!exists) {
            contextStore.push({
              block_id: pos[0],
              block_hash: pos[1],
              handshake_id: pos[2],
              relationship_id: pos[3],
              scope_id: pos[4],
              publisher_id: pos[5],
              type: pos[6],
              content: pos[7],
              status: pos[8],
              valid_until: pos[9],
              ingested_at: pos[10],
              superseded: pos[11],
              governance_json: pos[12],
            })
            return { changes: 1 }
          }
          return { changes: 0 }
        }

        // INSERT / UPSERT INTO context_block_versions
        if (/INSERT.*context_block_versions/i.test(sql)) {
          contextBlockVersions.set(`${pos[0]}:${pos[1]}`, pos[2])
          return { changes: 1 }
        }

        // INSERT OR REPLACE INTO handshake_schema_migrations
        if (/INSERT.*handshake_schema_migrations/i.test(sql)) {
          const v = pos[0] ?? (args as any)?.version
          if (v != null) migrations.add(Number(v))
          return { changes: 1 }
        }

        // INSERT INTO ingestion_schema_migrations
        if (/INSERT.*ingestion_schema_migrations/i.test(sql)) {
          const v = pos[0]
          if (v != null) ingestionMigrations.add(Number(v))
          return { changes: 1 }
        }

        // CREATE TABLE / CREATE INDEX — no-op
        if (/CREATE TABLE|CREATE.*INDEX/i.test(sql)) {
          return { changes: 0 }
        }

        return { changes: 0 }
      },

      get(...positional: any[]) {
        const pos = positional

        if (/SELECT sig_seeds, kem_seeds FROM handshake_key_store/i.test(sql)) {
          return keyStore.get(pos[0])
        }
        if (/SELECT bound_hash FROM wr_core_nonces/i.test(sql)) {
          const k = `${pos[0]}\u0000${pos[1]}`
          return coreNonces.has(k) ? { bound_hash: coreNonces.get(k) } : undefined
        }

        // SELECT handshake by id
        if (/SELECT.*FROM handshakes.*WHERE handshake_id/i.test(sql)) {
          return handshakes.get(pos[0]) ?? undefined
        }

        // SELECT COUNT(*) FROM wr_grant_offscope_events
        if (/COUNT\(\*\).*FROM wr_grant_offscope_events/i.test(sql)) {
          return { n: offscopeEvents.filter((e) => e.handshake_id === pos[0]).length }
        }

        // SELECT * FROM wr_grants (single-row lookups: active grant / existing backfill probe)
        if (/FROM wr_grants.*WHERE handshake_id/i.test(sql)) {
          let rows = grants.filter(
            (g) => g.handshake_id === pos[0] && g.grant_type === 'delivery' && g.direction === 'inbound',
          )
          if (/revoked_at IS NULL/i.test(sql)) rows = rows.filter((g) => g.revoked_at === null)
          if (/created_at <= \?/.test(sql)) {
            rows = grants
              .filter((g) => g.handshake_id === pos[0] && g.grant_type === 'delivery' && g.direction === 'inbound')
              .filter((g) => g.created_at <= pos[1] && (g.revoked_at === null || g.revoked_at > pos[2]))
          }
          if (/ORDER BY created_at DESC/i.test(sql)) {
            rows = [...rows].sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
          } else {
            rows = [...rows].sort((a, b) => (a.created_at > b.created_at ? 1 : -1))
          }
          return rows[0] ?? undefined
        }

        // SELECT from seen_capsule_hashes (individual)
        if (/seen_capsule_hashes.*WHERE handshake_id/i.test(sql)) {
          const set = seenHashes.get(pos[0])
          if (!set) return undefined
          return set.has(pos[1]) ? { handshake_id: pos[0], capsule_hash: pos[1] } : undefined
        }

        // SELECT COUNT(*) FROM context_blocks
        if (/COUNT.*FROM context_blocks/i.test(sql)) {
          const filtered = contextBlocks.filter(b => b.handshake_id === pos[0])
          return { cnt: filtered.length }
        }

        // SELECT handshake_schema_migrations
        if (/handshake_schema_migrations.*WHERE version/i.test(sql)) {
          return migrations.has(Number(pos[0])) ? { version: pos[0] } : undefined
        }

        // SELECT ingestion_schema_migrations
        if (/ingestion_schema_migrations.*WHERE version/i.test(sql)) {
          return ingestionMigrations.has(Number(pos[0])) ? { version: pos[0] } : undefined
        }

        return undefined
      },

      all(...positional: any[]) {
        if (/PRAGMA table_info\(handshake_key_store\)/i.test(sql)) {
          return [{ name: 'handshake_id' }, { name: 'sig_seeds' }, { name: 'kem_seeds' }]
        }
        // Pin columns live on the mock's record objects; nothing to add.
        if (/PRAGMA table_info\(handshakes\)/i.test(sql)) return []
        const pos = positional

        // SELECT * FROM wr_grants (list / revoke sweeps)
        if (/FROM wr_grants.*WHERE handshake_id/i.test(sql)) {
          let rows = grants.filter((g) => g.handshake_id === pos[0])
          if (/revoked_at IS NULL/i.test(sql)) rows = rows.filter((g) => g.revoked_at === null)
          return [...rows].sort((a, b) => (a.created_at > b.created_at ? 1 : -1))
        }

        // SELECT * FROM handshakes WHERE state IN (...)
        if (/FROM handshakes.*state IN/i.test(sql)) {
          return Array.from(handshakes.values()).filter(r =>
            ['PENDING_ACCEPT', 'ACTIVE'].includes(r.state)
          )
        }

        // SELECT * FROM handshakes (with optional filters)
        if (/FROM handshakes/i.test(sql)) {
          let rows = Array.from(handshakes.values())
          if (sql.includes('state = ?') && pos[0]) rows = rows.filter(r => r.state === pos[0])
          if (sql.includes('relationship_id = ?')) {
            const idx = sql.includes('state = ?') ? 1 : 0
            if (pos[idx]) rows = rows.filter(r => r.relationship_id === pos[idx])
          }
          return rows
        }

        // SELECT seen hashes for a handshake
        if (/FROM seen_capsule_hashes.*WHERE handshake_id/i.test(sql)) {
          const set = seenHashes.get(pos[0]) ?? new Set<string>()
          return Array.from(set).map(h => ({ handshake_id: pos[0], capsule_hash: h }))
        }

        // SELECT context_block_versions
        if (/FROM context_block_versions/i.test(sql)) {
          return Array.from(contextBlockVersions.entries()).map(([key, last_version]) => {
            const [sender_wrdesk_user_id, block_id] = key.split(':')
            return { sender_wrdesk_user_id, block_id, last_version }
          })
        }

        // SELECT context_blocks
        if (/FROM context_blocks/i.test(sql)) {
          let result = [...contextBlocks]
          if (/WHERE handshake_id/i.test(sql) && pos[0]) {
            result = result.filter(b => b.handshake_id === pos[0])
          }
          if (/COUNT\(\*\)/i.test(sql)) {
            return [{ cnt: result.length }]
          }
          return result.map(b => ({ ...b, payload_ref: b.payload }))
        }

        // SELECT * FROM context_store
        if (/FROM context_store/i.test(sql) && pos[0]) {
          let result = contextStore.filter((e: any) => e.handshake_id === pos[0])
          if (sql.includes('status = ?') && pos[1]) {
            result = result.filter((e: any) => e.status === pos[1])
          }
          return result
        }

        return []
      },
    }
  }

  return {
    prepare,
    // Phase 5: lazy schema ensures (wr_grants etc.) are no-ops on the mock.
    exec(_sql: string) { /* CREATE-only statements — no-op */ },
    transaction(fn: any) {
      return (...args: any[]) => fn(...args)
    },
    // Introspection for assertions
    getHandshakes: () => Array.from(handshakes.values()),
    getGrants: () => [...grants],
    getHandshake: (id: string) => handshakes.get(id),
    getAuditLog: () => auditLog,
    getIngestionAuditLog: () => ingestionAuditLog,
    getQuarantine: () => quarantine,
    getSandboxQueue: () => sandboxQueue,
    getContextBlocks: (handshakeId?: string) =>
      handshakeId ? contextBlocks.filter(b => b.handshake_id === handshakeId) : [...contextBlocks],
  }
}

export type HandshakeTestDb = ReturnType<typeof createHandshakeTestDb>
