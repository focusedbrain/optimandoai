/**
 * Handshake persistence layer.
 *
 * All handshake tables live in the existing vault SQLCipher database.
 * Migrations are additive — safe to call on every open.
 *
 * STORAGE SEMANTICS (per FINE_GRAINED_GOVERNANCE):
 * - Private key (local_private_key): Vault-bound. Handshake tables live in vault DB.
 * - Signatures / verification artifacts: May live in ledger/capsule; no inner vault needed for verify.
 * - Metadata / hashes / ledger entries: Visible without inner vault unlock.
 * - Sensitive profiles / HS context: Vault-only.
 */

import { deleteHandshakeKeys, ensureHybridKeyStoreSchema } from './hybridKeyStore'
import { ensurePeerKeyPinSchema } from './peerKeyPins'
import { parsePolicyToMode, serializePolicyForDb, type AiProcessingMode } from '../../../../../packages/shared/src/handshake/policyUtils'
import type {
  HandshakeRecord,
  AuditLogEntry,
  HandshakeState,
} from './types'
import { finalizeInternalHandshakePersistence } from './internalPersistence'
import { logHandshakeKeyBinding, warnIfCounterpartyKeySuspiciousOverwrite } from './keyBindingDebug'
import { adaptRecordToCoreStore, backfillWrCoreStore, deleteRuntimeRow, hasWrCoreStore, type FormationMeta } from './coreStore'
import { appendEvidenceBestEffort, poacFormationPayload } from './evidenceChain'
import { createGrant } from './grants'

// ── Migration ──

const HANDSHAKE_MIGRATIONS: Array<{
  version: number;
  description: string;
  sql: string[];
}> = [
  {
    version: 1,
    description: 'Initial handshake schema',
    sql: [
      `CREATE TABLE IF NOT EXISTS handshakes (
        handshake_id TEXT PRIMARY KEY,
        relationship_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('DRAFT','PENDING_ACCEPT','ACCEPTED','ACTIVE','EXPIRED','REVOKED')),
        initiator_json TEXT NOT NULL,
        acceptor_json TEXT,
        local_role TEXT NOT NULL CHECK (local_role IN ('initiator','acceptor')),
        sharing_mode TEXT CHECK (sharing_mode IN ('receive-only','reciprocal')),
        reciprocal_allowed INTEGER NOT NULL DEFAULT 1,
        tier_snapshot_json TEXT NOT NULL,
        current_tier_signals_json TEXT NOT NULL,
        last_seq_sent INTEGER NOT NULL DEFAULT 0,
        last_seq_received INTEGER NOT NULL DEFAULT 0,
        last_capsule_hash_sent TEXT NOT NULL DEFAULT '',
        last_capsule_hash_received TEXT NOT NULL DEFAULT '',
        effective_policy_json TEXT NOT NULL,
        external_processing TEXT NOT NULL DEFAULT 'none',
        created_at TEXT NOT NULL,
        activated_at TEXT,
        expires_at TEXT,
        revoked_at TEXT,
        revocation_source TEXT CHECK (revocation_source IN ('local-user','remote-capsule')),
        initiator_wrdesk_policy_hash TEXT NOT NULL DEFAULT '',
        initiator_wrdesk_policy_version TEXT NOT NULL DEFAULT '',
        acceptor_wrdesk_policy_hash TEXT,
        acceptor_wrdesk_policy_version TEXT
      )`,

      `CREATE INDEX IF NOT EXISTS idx_hs_relationship ON handshakes(relationship_id)`,
      `CREATE INDEX IF NOT EXISTS idx_hs_state ON handshakes(state)`,
      `CREATE INDEX IF NOT EXISTS idx_hs_expires ON handshakes(expires_at)`,

      `CREATE TABLE IF NOT EXISTS context_blocks (
        sender_wrdesk_user_id TEXT NOT NULL,
        block_id TEXT NOT NULL,
        block_hash TEXT NOT NULL,
        relationship_id TEXT NOT NULL,
        handshake_id TEXT NOT NULL,
        scope_id TEXT,
        type TEXT NOT NULL,
        data_classification TEXT NOT NULL CHECK (data_classification IN
          ('public','business-confidential','personal-data','sensitive-personal-data')),
        version INTEGER NOT NULL,
        valid_until TEXT,
        source TEXT NOT NULL CHECK (source IN ('received','sent')),
        payload TEXT NOT NULL,
        embedding_status TEXT NOT NULL DEFAULT 'pending' CHECK (embedding_status IN ('pending','complete','failed')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (sender_wrdesk_user_id, block_id, block_hash)
      )`,

      `CREATE INDEX IF NOT EXISTS idx_blocks_relationship ON context_blocks(relationship_id)`,
      `CREATE INDEX IF NOT EXISTS idx_blocks_type ON context_blocks(type)`,
      `CREATE INDEX IF NOT EXISTS idx_blocks_handshake ON context_blocks(handshake_id)`,
      `CREATE INDEX IF NOT EXISTS idx_blocks_valid ON context_blocks(valid_until)`,
      `CREATE INDEX IF NOT EXISTS idx_blocks_sender ON context_blocks(sender_wrdesk_user_id, block_id)`,
      `CREATE INDEX IF NOT EXISTS idx_blocks_embedding ON context_blocks(embedding_status)`,
      `CREATE INDEX IF NOT EXISTS idx_blocks_classification ON context_blocks(data_classification)`,

      `CREATE TABLE IF NOT EXISTS context_block_versions (
        sender_wrdesk_user_id TEXT NOT NULL,
        block_id TEXT NOT NULL,
        last_version INTEGER NOT NULL,
        PRIMARY KEY (sender_wrdesk_user_id, block_id)
      )`,

      `CREATE TABLE IF NOT EXISTS context_embeddings (
        sender_wrdesk_user_id TEXT NOT NULL,
        block_id TEXT NOT NULL,
        block_hash TEXT NOT NULL,
        embedding BLOB NOT NULL,
        model_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (sender_wrdesk_user_id, block_id, block_hash)
          REFERENCES context_blocks(sender_wrdesk_user_id, block_id, block_hash)
          ON DELETE CASCADE
      )`,

      `CREATE TABLE IF NOT EXISTS seen_capsule_hashes (
        handshake_id TEXT NOT NULL,
        capsule_hash TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (handshake_id, capsule_hash)
      )`,

      `CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        action TEXT NOT NULL,
        handshake_id TEXT,
        capsule_type TEXT,
        reason_code TEXT,
        failed_step TEXT,
        pipeline_duration_ms INTEGER,
        actor_wrdesk_user_id TEXT,
        metadata TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp)`,
      `CREATE INDEX IF NOT EXISTS idx_audit_handshake ON audit_log(handshake_id)`,

      `CREATE TABLE IF NOT EXISTS handshake_schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL,
        description TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 2,
    description: 'Schema v2: receiver_email binding, context_commitment, publisher_id',
    sql: [
      `ALTER TABLE context_blocks ADD COLUMN publisher_id TEXT`,
      `ALTER TABLE context_blocks ADD COLUMN ingested_at TEXT`,
      `ALTER TABLE context_blocks ADD COLUMN active INTEGER NOT NULL DEFAULT 1`,
      `CREATE INDEX IF NOT EXISTS idx_blocks_active ON context_blocks(active)`,
      `CREATE INDEX IF NOT EXISTS idx_blocks_publisher ON context_blocks(publisher_id)`,
    ],
  },
  {
    version: 3,
    description: 'Schema v3: context_store for 3-phase content delivery lifecycle',
    sql: [
      `CREATE TABLE IF NOT EXISTS context_store (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        block_id         TEXT NOT NULL,
        block_hash       TEXT NOT NULL,
        handshake_id     TEXT NOT NULL REFERENCES handshakes(handshake_id),
        relationship_id  TEXT NOT NULL,
        scope_id         TEXT,
        publisher_id     TEXT NOT NULL,
        type             TEXT NOT NULL DEFAULT 'plaintext',
        content          TEXT,
        status           TEXT NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending','pending_delivery','delivered','received')),
        valid_until      TEXT,
        ingested_at      TEXT,
        superseded       INTEGER NOT NULL DEFAULT 0,
        UNIQUE(block_id, block_hash, handshake_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_ctx_store_hs ON context_store(handshake_id)`,
      `CREATE INDEX IF NOT EXISTS idx_ctx_store_rel ON context_store(relationship_id)`,
      `CREATE INDEX IF NOT EXISTS idx_ctx_store_active ON context_store(handshake_id, superseded) WHERE superseded=0`,
      `CREATE INDEX IF NOT EXISTS idx_ctx_store_status ON context_store(handshake_id, status)`,
    ],
  },
  {
    version: 4,
    description: 'Schema v4: context commitment hashes on handshake record',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN initiator_context_commitment TEXT`,
      `ALTER TABLE handshakes ADD COLUMN acceptor_context_commitment TEXT`,
    ],
  },
  {
    version: 5,
    description: 'Schema v5: P2P endpoint for counterparty (context-sync delivery)',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN p2p_endpoint TEXT`,
    ],
  },
  {
    version: 6,
    description: 'Schema v6: outbound capsule queue for P2P context-sync delivery',
    sql: [
      `CREATE TABLE IF NOT EXISTS outbound_capsule_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        handshake_id TEXT NOT NULL,
        target_endpoint TEXT NOT NULL,
        capsule_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 10,
        last_attempt_at TEXT,
        created_at TEXT NOT NULL,
        error TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_outbound_queue_status ON outbound_capsule_queue(status)`,
      `CREATE INDEX IF NOT EXISTS idx_outbound_queue_handshake ON outbound_capsule_queue(handshake_id)`,
      `CREATE INDEX IF NOT EXISTS idx_outbound_queue_created ON outbound_capsule_queue(created_at)`,
    ],
  },
  {
    version: 7,
    description: 'Schema v7: counterparty_p2p_token for P2P auth, p2p_config table',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN counterparty_p2p_token TEXT`,
      `CREATE TABLE IF NOT EXISTS p2p_config (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 0,
        port INTEGER NOT NULL DEFAULT 51249,
        bind_address TEXT NOT NULL DEFAULT '0.0.0.0',
        tls_enabled INTEGER NOT NULL DEFAULT 0,
        tls_cert_path TEXT,
        tls_key_path TEXT,
        local_p2p_endpoint TEXT
      )`,
      `INSERT OR IGNORE INTO p2p_config (id, enabled, port, bind_address, tls_enabled) VALUES (1, 1, 51249, '0.0.0.0', 0)`,
    ],
  },
  {
    version: 8,
    description: 'Schema v8: P2P default-on (enabled=1 for existing installs)',
    sql: [
      `UPDATE p2p_config SET enabled = 1 WHERE id = 1`,
    ],
  },
  {
    version: 9,
    description: 'Schema v9: Relay config columns for p2p_config',
    sql: [
      `ALTER TABLE p2p_config ADD COLUMN relay_mode TEXT DEFAULT 'local'`,
      `ALTER TABLE p2p_config ADD COLUMN relay_url TEXT`,
      `ALTER TABLE p2p_config ADD COLUMN relay_pull_url TEXT`,
      `ALTER TABLE p2p_config ADD COLUMN relay_auth_secret TEXT`,
      `ALTER TABLE p2p_config ADD COLUMN remote_relay_host TEXT`,
      `ALTER TABLE p2p_config ADD COLUMN remote_relay_mtls_cert TEXT`,
      `ALTER TABLE p2p_config ADD COLUMN remote_relay_mtls_key TEXT`,
    ],
  },
  {
    version: 10,
    description: 'Schema v10: relay_cert_fingerprint for self-signed cert pinning (future)',
    sql: [
      `ALTER TABLE p2p_config ADD COLUMN relay_cert_fingerprint TEXT`,
    ],
  },
  {
    version: 11,
    description: 'Schema v11: Coordination service config (wrdesk.com relay for Free tier)',
    sql: [
      `ALTER TABLE p2p_config ADD COLUMN coordination_url TEXT DEFAULT 'https://coordination.wrdesk.com'`,
      `ALTER TABLE p2p_config ADD COLUMN coordination_ws_url TEXT DEFAULT 'wss://coordination.wrdesk.com/beap/ws'`,
      `ALTER TABLE p2p_config ADD COLUMN coordination_enabled INTEGER DEFAULT 1`,
    ],
  },
  {
    version: 12,
    description: 'Schema v12: Update coordination URLs to relay.wrdesk.com (live service)',
    sql: [
      `UPDATE p2p_config SET coordination_url = 'https://relay.wrdesk.com' WHERE coordination_url = 'https://coordination.wrdesk.com' OR coordination_url IS NULL`,
      `UPDATE p2p_config SET coordination_ws_url = 'wss://relay.wrdesk.com/beap/ws' WHERE coordination_ws_url = 'wss://coordination.wrdesk.com/beap/ws' OR coordination_ws_url IS NULL`,
    ],
  },
  {
    version: 13,
    description: 'Schema v13: Ed25519 handshake signature keys',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN local_public_key TEXT`,
      `ALTER TABLE handshakes ADD COLUMN local_private_key TEXT`,
      `ALTER TABLE handshakes ADD COLUMN counterparty_public_key TEXT`,
    ],
  },
  {
    version: 14,
    description: 'Schema v14: receiver_email for initiator pending (intended recipient)',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN receiver_email TEXT`,
    ],
  },
  {
    version: 15,
    description: 'Schema v15: ACCEPTED state (accept→ACCEPTED, context_sync→ACTIVE)',
    sql: [
      `CREATE TABLE IF NOT EXISTS handshakes_new (
        handshake_id TEXT PRIMARY KEY,
        relationship_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('DRAFT','PENDING_ACCEPT','ACCEPTED','ACTIVE','EXPIRED','REVOKED')),
        initiator_json TEXT NOT NULL,
        acceptor_json TEXT,
        local_role TEXT NOT NULL CHECK (local_role IN ('initiator','acceptor')),
        sharing_mode TEXT CHECK (sharing_mode IN ('receive-only','reciprocal')),
        reciprocal_allowed INTEGER NOT NULL DEFAULT 1,
        tier_snapshot_json TEXT NOT NULL,
        current_tier_signals_json TEXT NOT NULL,
        last_seq_sent INTEGER NOT NULL DEFAULT 0,
        last_seq_received INTEGER NOT NULL DEFAULT 0,
        last_capsule_hash_sent TEXT NOT NULL DEFAULT '',
        last_capsule_hash_received TEXT NOT NULL DEFAULT '',
        effective_policy_json TEXT NOT NULL,
        external_processing TEXT NOT NULL DEFAULT 'none',
        created_at TEXT NOT NULL,
        activated_at TEXT,
        expires_at TEXT,
        revoked_at TEXT,
        revocation_source TEXT CHECK (revocation_source IN ('local-user','remote-capsule')),
        initiator_wrdesk_policy_hash TEXT NOT NULL DEFAULT '',
        initiator_wrdesk_policy_version TEXT NOT NULL DEFAULT '',
        acceptor_wrdesk_policy_hash TEXT,
        acceptor_wrdesk_policy_version TEXT,
        initiator_context_commitment TEXT,
        acceptor_context_commitment TEXT,
        p2p_endpoint TEXT,
        counterparty_p2p_token TEXT,
        local_public_key TEXT,
        local_private_key TEXT,
        counterparty_public_key TEXT,
        receiver_email TEXT
      )`,
      `INSERT INTO handshakes_new SELECT handshake_id, relationship_id, state, initiator_json, acceptor_json, local_role, sharing_mode, reciprocal_allowed, tier_snapshot_json, current_tier_signals_json, last_seq_sent, last_seq_received, last_capsule_hash_sent, last_capsule_hash_received, effective_policy_json, external_processing, created_at, activated_at, expires_at, revoked_at, revocation_source, initiator_wrdesk_policy_hash, initiator_wrdesk_policy_version, acceptor_wrdesk_policy_hash, acceptor_wrdesk_policy_version, initiator_context_commitment, acceptor_context_commitment, p2p_endpoint, counterparty_p2p_token, local_public_key, local_private_key, counterparty_public_key, receiver_email FROM handshakes`,
      `DROP TABLE handshakes`,
      `ALTER TABLE handshakes_new RENAME TO handshakes`,
      `CREATE INDEX IF NOT EXISTS idx_hs_relationship ON handshakes(relationship_id)`,
      `CREATE INDEX IF NOT EXISTS idx_hs_state ON handshakes(state)`,
      `CREATE INDEX IF NOT EXISTS idx_hs_expires ON handshakes(expires_at)`,
    ],
  },
  {
    version: 16,
    description: 'Schema v16: PENDING_REVIEW state for file-import flow',
    sql: [
      `CREATE TABLE IF NOT EXISTS handshakes_new (
        handshake_id TEXT PRIMARY KEY,
        relationship_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('DRAFT','PENDING_ACCEPT','PENDING_REVIEW','ACCEPTED','ACTIVE','EXPIRED','REVOKED')),
        initiator_json TEXT NOT NULL,
        acceptor_json TEXT,
        local_role TEXT NOT NULL CHECK (local_role IN ('initiator','acceptor')),
        sharing_mode TEXT CHECK (sharing_mode IN ('receive-only','reciprocal')),
        reciprocal_allowed INTEGER NOT NULL DEFAULT 1,
        tier_snapshot_json TEXT NOT NULL,
        current_tier_signals_json TEXT NOT NULL,
        last_seq_sent INTEGER NOT NULL DEFAULT 0,
        last_seq_received INTEGER NOT NULL DEFAULT 0,
        last_capsule_hash_sent TEXT NOT NULL DEFAULT '',
        last_capsule_hash_received TEXT NOT NULL DEFAULT '',
        effective_policy_json TEXT NOT NULL,
        external_processing TEXT NOT NULL DEFAULT 'none',
        created_at TEXT NOT NULL,
        activated_at TEXT,
        expires_at TEXT,
        revoked_at TEXT,
        revocation_source TEXT CHECK (revocation_source IN ('local-user','remote-capsule')),
        initiator_wrdesk_policy_hash TEXT NOT NULL DEFAULT '',
        initiator_wrdesk_policy_version TEXT NOT NULL DEFAULT '',
        acceptor_wrdesk_policy_hash TEXT,
        acceptor_wrdesk_policy_version TEXT,
        initiator_context_commitment TEXT,
        acceptor_context_commitment TEXT,
        p2p_endpoint TEXT,
        counterparty_p2p_token TEXT,
        local_public_key TEXT,
        local_private_key TEXT,
        counterparty_public_key TEXT,
        receiver_email TEXT
      )`,
      `INSERT INTO handshakes_new SELECT * FROM handshakes`,
      `DROP TABLE handshakes`,
      `ALTER TABLE handshakes_new RENAME TO handshakes`,
      `CREATE INDEX IF NOT EXISTS idx_hs_relationship ON handshakes(relationship_id)`,
      `CREATE INDEX IF NOT EXISTS idx_hs_state ON handshakes(state)`,
      `CREATE INDEX IF NOT EXISTS idx_hs_expires ON handshakes(expires_at)`,
    ],
  },
  {
    version: 17,
    description: 'Schema v17: context_sync_pending for vault-deferred completion',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN context_sync_pending INTEGER DEFAULT 0`,
    ],
  },
  {
    version: 18,
    description: 'Schema v18: policy_selections for advanced policy storage',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN policy_selections TEXT DEFAULT '{}'`,
    ],
  },
  {
    version: 19,
    description: 'Schema v19: fine-grained context governance (governance_json, default_policy)',
    sql: [
      `ALTER TABLE context_blocks ADD COLUMN governance_json TEXT`,
      `ALTER TABLE context_store ADD COLUMN governance_json TEXT`,
      `ALTER TABLE handshakes ADD COLUMN default_policy_json TEXT`,
    ],
  },
  {
    version: 20,
    description: 'Schema v20: Repair state CHECK constraint to include PENDING_REVIEW (defensive rebuild)',
    sql: [
      // Ensure policy_selections and default_policy_json exist before the table rebuild,
      // guarding against DBs where v18/v19 were skipped or partially applied.
      `ALTER TABLE handshakes ADD COLUMN policy_selections TEXT DEFAULT '{}'`,
      `ALTER TABLE handshakes ADD COLUMN default_policy_json TEXT`,
      // Rebuild handshakes table unconditionally to ensure the CHECK constraint is current.
      // Guards against DBs where v16 was skipped or partially applied.
      `CREATE TABLE IF NOT EXISTS handshakes_v20 (
        handshake_id TEXT PRIMARY KEY,
        relationship_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('DRAFT','PENDING_ACCEPT','PENDING_REVIEW','ACCEPTED','ACTIVE','EXPIRED','REVOKED')),
        initiator_json TEXT NOT NULL,
        acceptor_json TEXT,
        local_role TEXT NOT NULL CHECK (local_role IN ('initiator','acceptor')),
        sharing_mode TEXT CHECK (sharing_mode IN ('receive-only','reciprocal')),
        reciprocal_allowed INTEGER NOT NULL DEFAULT 1,
        tier_snapshot_json TEXT NOT NULL,
        current_tier_signals_json TEXT NOT NULL,
        last_seq_sent INTEGER NOT NULL DEFAULT 0,
        last_seq_received INTEGER NOT NULL DEFAULT 0,
        last_capsule_hash_sent TEXT NOT NULL DEFAULT '',
        last_capsule_hash_received TEXT NOT NULL DEFAULT '',
        effective_policy_json TEXT NOT NULL,
        external_processing TEXT NOT NULL DEFAULT 'none',
        created_at TEXT NOT NULL,
        activated_at TEXT,
        expires_at TEXT,
        revoked_at TEXT,
        revocation_source TEXT CHECK (revocation_source IN ('local-user','remote-capsule')),
        initiator_wrdesk_policy_hash TEXT NOT NULL DEFAULT '',
        initiator_wrdesk_policy_version TEXT NOT NULL DEFAULT '',
        acceptor_wrdesk_policy_hash TEXT,
        acceptor_wrdesk_policy_version TEXT,
        initiator_context_commitment TEXT,
        acceptor_context_commitment TEXT,
        p2p_endpoint TEXT,
        counterparty_p2p_token TEXT,
        local_public_key TEXT,
        local_private_key TEXT,
        counterparty_public_key TEXT,
        receiver_email TEXT,
        context_sync_pending INTEGER DEFAULT 0,
        policy_selections TEXT DEFAULT '{}',
        default_policy_json TEXT
      )`,
      `INSERT INTO handshakes_v20
        SELECT
          handshake_id, relationship_id, state, initiator_json, acceptor_json,
          local_role, sharing_mode, reciprocal_allowed,
          tier_snapshot_json, current_tier_signals_json,
          last_seq_sent, last_seq_received,
          last_capsule_hash_sent, last_capsule_hash_received,
          effective_policy_json, external_processing,
          created_at, activated_at, expires_at, revoked_at, revocation_source,
          initiator_wrdesk_policy_hash, initiator_wrdesk_policy_version,
          acceptor_wrdesk_policy_hash, acceptor_wrdesk_policy_version,
          initiator_context_commitment, acceptor_context_commitment,
          p2p_endpoint, counterparty_p2p_token,
          local_public_key, local_private_key, counterparty_public_key,
          receiver_email,
          COALESCE(context_sync_pending, 0),
          COALESCE(policy_selections, '{}'),
          default_policy_json
        FROM handshakes`,
      `DROP TABLE handshakes`,
      `ALTER TABLE handshakes_v20 RENAME TO handshakes`,
      `CREATE INDEX IF NOT EXISTS idx_hs_relationship ON handshakes(relationship_id)`,
      `CREATE INDEX IF NOT EXISTS idx_hs_state ON handshakes(state)`,
      `CREATE INDEX IF NOT EXISTS idx_hs_expires ON handshakes(expires_at)`,
    ],
  },
  {
    version: 21,
    description: 'Schema v21: capsule_blocks index for import-time embedding (query-time search only)',
    sql: [
      `CREATE TABLE IF NOT EXISTS capsule_blocks (
        block_id TEXT NOT NULL,
        capsule_id TEXT NOT NULL,
        block_type TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        embedding BLOB NOT NULL,
        model_id TEXT NOT NULL,
        handshake_id TEXT NOT NULL,
        relationship_id TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('received','sent')),
        block_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (capsule_id, block_id, block_hash)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_capsule_blocks_capsule ON capsule_blocks(capsule_id)`,
      `CREATE INDEX IF NOT EXISTS idx_capsule_blocks_handshake ON capsule_blocks(handshake_id)`,
      `CREATE INDEX IF NOT EXISTS idx_capsule_blocks_relationship ON capsule_blocks(relationship_id)`,
      `CREATE INDEX IF NOT EXISTS idx_capsule_blocks_type ON capsule_blocks(block_type)`,
    ],
  },
  {
    version: 22,
    description: 'Schema v22: RAG query cache for frequently asked questions',
    sql: [
      `CREATE TABLE IF NOT EXISTS rag_query_cache (
        capsule_id TEXT NOT NULL,
        normalized_query TEXT NOT NULL,
        answer TEXT NOT NULL,
        sources_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (capsule_id, normalized_query)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_rag_cache_capsule ON rag_query_cache(capsule_id)`,
      `CREATE INDEX IF NOT EXISTS idx_rag_cache_created ON rag_query_cache(created_at)`,
    ],
  },
  {
    version: 23,
    description: 'Schema v23: capsule_blocks source_path, chunk_index, parent_block_id for traceability',
    sql: [
      `ALTER TABLE capsule_blocks ADD COLUMN source_path TEXT`,
      `ALTER TABLE capsule_blocks ADD COLUMN chunk_index INTEGER DEFAULT 0`,
      `ALTER TABLE capsule_blocks ADD COLUMN parent_block_id TEXT`,
      `UPDATE capsule_blocks SET parent_block_id = block_id, source_path = 'context_blocks.' || block_id, chunk_index = 0 WHERE parent_block_id IS NULL`,
      `CREATE INDEX IF NOT EXISTS idx_capsule_blocks_source_path ON capsule_blocks(source_path)`,
      `CREATE INDEX IF NOT EXISTS idx_capsule_blocks_parent ON capsule_blocks(handshake_id, parent_block_id)`,
    ],
  },
  {
    version: 24,
    description: 'Schema v24: context_blocks visibility (public/private) for vault-lock filtering',
    sql: [
      `ALTER TABLE context_blocks ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'private'))`,
      `CREATE INDEX IF NOT EXISTS idx_blocks_visibility ON context_blocks(visibility)`,
    ],
  },
  {
    version: 25,
    description: 'Schema v25: X25519 and ML-KEM key agreement for qBEAP',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN peer_x25519_public_key_b64 TEXT`,
      `ALTER TABLE handshakes ADD COLUMN peer_mlkem768_public_key_b64 TEXT`,
    ],
  },
  {
    version: 26,
    description: 'Schema v26: p2p_pending_beap for P2P BEAP message package ingestion',
    sql: [
      `CREATE TABLE IF NOT EXISTS p2p_pending_beap (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        handshake_id TEXT NOT NULL,
        package_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_p2p_pending_beap_handshake ON p2p_pending_beap(handshake_id)`,
      `CREATE INDEX IF NOT EXISTS idx_p2p_pending_beap_created ON p2p_pending_beap(created_at)`,
    ],
  },
  {
    version: 27,
    description: 'Schema v27: p2p_pending_beap processed flag for ingestion tracking',
    sql: [
      `ALTER TABLE p2p_pending_beap ADD COLUMN processed INTEGER NOT NULL DEFAULT 0`,
      `CREATE INDEX IF NOT EXISTS idx_p2p_pending_beap_processed ON p2p_pending_beap(processed)`,
    ],
  },
  {
    version: 28,
    description: 'Schema v28: plain_email_inbox for depackaged plain emails (Canon §6)',
    sql: [
      `CREATE TABLE IF NOT EXISTS plain_email_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_json TEXT NOT NULL,
        account_id TEXT NOT NULL,
        email_message_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        processed INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_plain_email_inbox_dedup ON plain_email_inbox(account_id, email_message_id)`,
      `CREATE INDEX IF NOT EXISTS idx_plain_email_inbox_processed ON plain_email_inbox(processed)`,
    ],
  },
  {
    version: 29,
    description: 'Schema v29: Email inbox feature — inbox_messages, inbox_attachments, inbox_embeddings, email_sync_state, deletion_queue',
    sql: [
      `CREATE TABLE IF NOT EXISTS inbox_messages (
        id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL CHECK(source_type IN ('direct_beap','email_beap','email_plain')),
        handshake_id TEXT,
        account_id TEXT,
        email_message_id TEXT,
        from_address TEXT,
        from_name TEXT,
        to_addresses TEXT,
        cc_addresses TEXT,
        subject TEXT,
        body_text TEXT,
        body_html TEXT,
        beap_package_json TEXT,
        depackaged_json TEXT,
        has_attachments INTEGER DEFAULT 0,
        attachment_count INTEGER DEFAULT 0,
        received_at TEXT NOT NULL,
        ingested_at TEXT NOT NULL DEFAULT (datetime('now')),
        read_status INTEGER DEFAULT 0,
        starred INTEGER DEFAULT 0,
        archived INTEGER DEFAULT 0,
        deleted INTEGER DEFAULT 0,
        deleted_at TEXT,
        purge_after TEXT,
        remote_deleted INTEGER DEFAULT 0,
        remote_deleted_at TEXT,
        batch_id TEXT,
        sort_category TEXT,
        ai_summary TEXT,
        ai_draft_response TEXT,
        embedding_status TEXT DEFAULT 'pending' CHECK(embedding_status IN ('pending','done','failed'))
      )`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_messages_source_type ON inbox_messages(source_type)`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_messages_handshake_id ON inbox_messages(handshake_id)`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_messages_account_id ON inbox_messages(account_id)`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_messages_deleted_purge ON inbox_messages(deleted, purge_after)`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_messages_read_status ON inbox_messages(read_status)`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_messages_received_at ON inbox_messages(received_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_messages_sort_category ON inbox_messages(sort_category)`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_messages_archived ON inbox_messages(archived)`,

      `CREATE TABLE IF NOT EXISTS inbox_attachments (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES inbox_messages(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        content_type TEXT,
        size_bytes INTEGER,
        content_id TEXT,
        storage_path TEXT,
        extracted_text TEXT,
        text_extraction_status TEXT DEFAULT 'pending' CHECK(text_extraction_status IN ('pending','done','failed','skipped')),
        raster_path TEXT,
        embedding_status TEXT DEFAULT 'pending' CHECK(embedding_status IN ('pending','done','failed')),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_attachments_message_id ON inbox_attachments(message_id)`,

      `CREATE TABLE IF NOT EXISTS inbox_embeddings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL REFERENCES inbox_messages(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        chunk_text TEXT NOT NULL,
        embedding BLOB NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('body','attachment','subject','ai_summary')),
        attachment_id TEXT,
        UNIQUE(message_id, chunk_index, source)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_embeddings_message_id ON inbox_embeddings(message_id)`,

      `CREATE TABLE IF NOT EXISTS email_sync_state (
        account_id TEXT PRIMARY KEY,
        last_sync_at TEXT,
        last_uid TEXT,
        sync_cursor TEXT,
        auto_sync_enabled INTEGER DEFAULT 0,
        sync_interval_ms INTEGER DEFAULT 30000,
        total_synced INTEGER DEFAULT 0,
        last_error TEXT,
        last_error_at TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS deletion_queue (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES inbox_messages(id),
        account_id TEXT NOT NULL,
        email_message_id TEXT NOT NULL,
        provider_type TEXT NOT NULL,
        queued_at TEXT NOT NULL DEFAULT (datetime('now')),
        grace_period_ends TEXT NOT NULL,
        executed INTEGER DEFAULT 0,
        executed_at TEXT,
        execution_error TEXT,
        cancelled INTEGER DEFAULT 0
      )`,
      `CREATE INDEX IF NOT EXISTS idx_deletion_queue_grace_exec_cancel ON deletion_queue(grace_period_ends, executed, cancelled)`,
    ],
  },
  {
    version: 30,
    description: 'Schema v30: AI Auto-Sort — pending_delete, pending_delete_at, sort_reason',
    sql: [
      `ALTER TABLE inbox_messages ADD COLUMN pending_delete INTEGER DEFAULT 0`,
      `ALTER TABLE inbox_messages ADD COLUMN pending_delete_at TEXT`,
      `ALTER TABLE inbox_messages ADD COLUMN sort_reason TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_messages_pending_delete ON inbox_messages(pending_delete)`,
    ],
  },
  {
    version: 31,
    description: 'Schema v31: Inbox AI settings — inbox_settings key-value table',
    sql: [
      `CREATE TABLE IF NOT EXISTS inbox_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL DEFAULT 'null',
        updated_at INTEGER NOT NULL DEFAULT 0
      )`,
    ],
  },
  {
    version: 32,
    description: 'Schema v32: AI Auto-Sort — urgency_score, needs_reply for sorting',
    sql: [
      `ALTER TABLE inbox_messages ADD COLUMN urgency_score INTEGER DEFAULT 5`,
      `ALTER TABLE inbox_messages ADD COLUMN needs_reply INTEGER DEFAULT 0`,
    ],
  },
  {
    version: 33,
    description: 'Schema v33: Pending Review — pending_review_at for 14-day grace',
    sql: [
      `ALTER TABLE inbox_messages ADD COLUMN pending_review_at TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_messages_sort_category ON inbox_messages(sort_category)`,
    ],
  },
  {
    version: 34,
    description: 'Schema v34: Persist AI analysis for sorted messages',
    sql: [
      `ALTER TABLE inbox_messages ADD COLUMN ai_analysis_json TEXT`,
    ],
  },
  {
    version: 35,
    description:
      'Schema v35: Remote orchestrator mutation queue + per-message last remote error (mirrors local lifecycle to mailbox)',
    sql: [
      `CREATE TABLE IF NOT EXISTS remote_orchestrator_mutation_queue (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        email_message_id TEXT NOT NULL,
        provider_type TEXT NOT NULL,
        operation TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','processing','completed','failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(message_id, operation)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_remote_orch_queue_status ON remote_orchestrator_mutation_queue(status, updated_at)`,
      `ALTER TABLE inbox_messages ADD COLUMN remote_orchestrator_last_error TEXT`,
    ],
  },
  {
    version: 36,
    description:
      'Schema v36: Lifecycle audit columns — review exit + final-delete queue timestamps (UTC ISO)',
    sql: [
      `ALTER TABLE inbox_messages ADD COLUMN lifecycle_exited_review_utc TEXT`,
      `ALTER TABLE inbox_messages ADD COLUMN lifecycle_final_delete_queued_utc TEXT`,
    ],
  },
  {
    version: 37,
    description:
      'Schema v37: IMAP remote mirror — last known mailbox + RFC Message-ID for chained MOVE / reconcile',
    sql: [
      `ALTER TABLE inbox_messages ADD COLUMN imap_remote_mailbox TEXT`,
      `ALTER TABLE inbox_messages ADD COLUMN imap_rfc_message_id TEXT`,
    ],
  },
  {
    version: 38,
    description:
      'Schema v38: p2p_pending_beap.package_json — repair DBs where table existed without column (CREATE IF NOT EXISTS skipped full DDL)',
    sql: [
      `ALTER TABLE p2p_pending_beap ADD COLUMN package_json TEXT`,
    ],
  },
  {
    version: 39,
    description:
      'Schema v39: Reset forced auto-sync — clear auto_sync_enabled previously turned on by onAccountConnected (user opts in via Inbox)',
    sql: [
      `UPDATE email_sync_state SET auto_sync_enabled = 0 WHERE auto_sync_enabled = 1`,
    ],
  },
  {
    version: 40,
    description:
      'Schema v40: Auto-sync off by default — one-time reset of all email_sync_state rows (user opts in per account)',
    sql: [`UPDATE email_sync_state SET auto_sync_enabled = 0`],
  },
  {
    version: 41,
    description:
      'Schema v41: IMAP one-time legacy lifecycle folder consolidation flag (email_sync_state.imap_folders_consolidated)',
    sql: [`ALTER TABLE email_sync_state ADD COLUMN imap_folders_consolidated INTEGER NOT NULL DEFAULT 0`],
  },
  {
    version: 42,
    description:
      'Schema v42: Repair swapped IMAP identifiers — email_message_id held RFC Message-ID while imap_rfc_message_id held UID',
    sql: [
      `UPDATE inbox_messages
       SET email_message_id = imap_rfc_message_id,
           imap_rfc_message_id = email_message_id
       WHERE email_message_id LIKE '<%'
         AND imap_rfc_message_id IS NOT NULL
         AND imap_rfc_message_id NOT LIKE '<%'`,
    ],
  },
  {
    version: 43,
    description: 'Schema v43: inbox_attachments.text_extraction_error for PDF ingest failures',
    sql: [`ALTER TABLE inbox_attachments ADD COLUMN text_extraction_error TEXT DEFAULT NULL`],
  },
  {
    version: 44,
    description:
      'Schema v44: inbox_attachments content_sha256 + extracted_text_sha256 (link blob to extracted text)',
    sql: [
      `ALTER TABLE inbox_attachments ADD COLUMN content_sha256 TEXT DEFAULT NULL`,
      `ALTER TABLE inbox_attachments ADD COLUMN extracted_text_sha256 TEXT DEFAULT NULL`,
    ],
  },
  {
    version: 45,
    description:
      'Schema v45: inbox_attachments AES-GCM at rest — encryption_key/iv/tag + storage_encrypted',
    sql: [
      `ALTER TABLE inbox_attachments ADD COLUMN encryption_key TEXT DEFAULT NULL`,
      `ALTER TABLE inbox_attachments ADD COLUMN encryption_iv TEXT DEFAULT NULL`,
      `ALTER TABLE inbox_attachments ADD COLUMN encryption_tag TEXT DEFAULT NULL`,
      `ALTER TABLE inbox_attachments ADD COLUMN storage_encrypted INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    version: 46,
    description: 'Schema v46: inbox_attachments.page_count for PDF page count (pdfjs extraction)',
    sql: [`ALTER TABLE inbox_attachments ADD COLUMN page_count INTEGER DEFAULT NULL`],
  },
  {
    version: 47,
    description:
      "Schema v47: inbox_attachments.text_extraction_status allows 'partial' (sparse PDF text vs page count)",
    sql: [
      `CREATE TABLE IF NOT EXISTS inbox_attachments_v47 (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES inbox_messages(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        content_type TEXT,
        size_bytes INTEGER,
        content_id TEXT,
        storage_path TEXT,
        extracted_text TEXT,
        text_extraction_status TEXT DEFAULT 'pending' CHECK(text_extraction_status IN ('pending','done','failed','skipped','partial')),
        raster_path TEXT,
        embedding_status TEXT DEFAULT 'pending' CHECK(embedding_status IN ('pending','done','failed')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        text_extraction_error TEXT DEFAULT NULL,
        content_sha256 TEXT DEFAULT NULL,
        extracted_text_sha256 TEXT DEFAULT NULL,
        encryption_key TEXT DEFAULT NULL,
        encryption_iv TEXT DEFAULT NULL,
        encryption_tag TEXT DEFAULT NULL,
        storage_encrypted INTEGER NOT NULL DEFAULT 0,
        page_count INTEGER DEFAULT NULL
      )`,
      `INSERT INTO inbox_attachments_v47 (
        id, message_id, filename, content_type, size_bytes, content_id, storage_path,
        extracted_text, text_extraction_status, raster_path, embedding_status, created_at,
        text_extraction_error, content_sha256, extracted_text_sha256,
        encryption_key, encryption_iv, encryption_tag, storage_encrypted, page_count
      ) SELECT
        id, message_id, filename, content_type, size_bytes, content_id, storage_path,
        extracted_text, text_extraction_status, raster_path, embedding_status, created_at,
        text_extraction_error, content_sha256, extracted_text_sha256,
        encryption_key, encryption_iv, encryption_tag, storage_encrypted, page_count
      FROM inbox_attachments`,
      `DROP TABLE inbox_attachments`,
      `ALTER TABLE inbox_attachments_v47 RENAME TO inbox_attachments`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_attachments_message_id ON inbox_attachments(message_id)`,
    ],
  },
  {
    version: 48,
    description:
      'Schema v48: autosort_sessions (Auto-Sort run metadata) + inbox_messages.last_autosort_session_id',
    sql: [
      `CREATE TABLE IF NOT EXISTS autosort_sessions (
        id                      TEXT PRIMARY KEY,
        started_at              TEXT NOT NULL,
        completed_at            TEXT,
        total_messages          INTEGER NOT NULL DEFAULT 0,
        urgent_count            INTEGER NOT NULL DEFAULT 0,
        pending_review_count  INTEGER NOT NULL DEFAULT 0,
        pending_delete_count    INTEGER NOT NULL DEFAULT 0,
        archived_count          INTEGER NOT NULL DEFAULT 0,
        error_count             INTEGER NOT NULL DEFAULT 0,
        duration_ms             INTEGER,
        ai_summary_json         TEXT,
        status                  TEXT NOT NULL DEFAULT 'running'
      )`,
      `CREATE INDEX IF NOT EXISTS idx_autosort_sessions_started
        ON autosort_sessions(started_at)`,
      `ALTER TABLE inbox_messages ADD COLUMN last_autosort_session_id TEXT`,
    ],
  },
  {
    version: 49,
    description:
      'Schema v49: outbound_capsule_queue retry_after_ms + failure_class (self-healing queue)',
    sql: [
      `ALTER TABLE outbound_capsule_queue ADD COLUMN retry_after_ms INTEGER`,
      `ALTER TABLE outbound_capsule_queue ADD COLUMN failure_class TEXT`,
    ],
  },
  {
    version: 50,
    description: 'Schema v50: local BEAP key material (X25519 + ML-KEM-768) for Electron qBEAP decrypt',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN local_x25519_private_key_b64 TEXT`,
      `ALTER TABLE handshakes ADD COLUMN local_x25519_public_key_b64 TEXT`,
      `ALTER TABLE handshakes ADD COLUMN local_mlkem768_secret_key_b64 TEXT`,
      `ALTER TABLE handshakes ADD COLUMN local_mlkem768_public_key_b64 TEXT`,
    ],
  },
  {
    version: 51,
    description: 'Schema v51: sent BEAP outbox ledger (previews + metadata only)',
    sql: [
      `CREATE TABLE IF NOT EXISTS sent_beap_outbox (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        handshake_id TEXT,
        counterparty_display TEXT,
        subject TEXT,
        public_body_preview TEXT,
        encrypted_body_preview TEXT,
        has_encrypted_inner INTEGER NOT NULL DEFAULT 0,
        delivery_method TEXT NOT NULL,
        delivery_status TEXT NOT NULL DEFAULT 'sent',
        delivery_detail_json TEXT,
        attachment_summary_json TEXT,
        package_content_hash TEXT,
        outbound_queue_row_id INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sent_beap_outbox_created ON sent_beap_outbox(created_at DESC)`,
    ],
  },
  {
    version: 52,
    description:
      'Restore handshakes incorrectly marked EXPIRED by TTL; trust no longer time-bound in DB state',
    sql: [
      `UPDATE handshakes SET state = CASE WHEN activated_at IS NOT NULL THEN 'ACTIVE' ELSE 'PENDING_ACCEPT' END WHERE state = 'EXPIRED' AND revoked_at IS NULL`,
    ],
  },
  {
    version: 53,
    description: 'Internal handshake metadata (type, device names, orchestrator roles)',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN handshake_type TEXT`,
      `ALTER TABLE handshakes ADD COLUMN initiator_device_name TEXT`,
      `ALTER TABLE handshakes ADD COLUMN acceptor_device_name TEXT`,
      `ALTER TABLE handshakes ADD COLUMN initiator_device_role TEXT`,
      `ALTER TABLE handshakes ADD COLUMN acceptor_device_role TEXT`,
    ],
  },
  {
    version: 54,
    description:
      'Schema v54: inbox_messages.lifecycle_remote_delete_skip_reason — terminal skip when gateway account_id is orphaned (no infinite lifecycle retries)',
    sql: [`ALTER TABLE inbox_messages ADD COLUMN lifecycle_remote_delete_skip_reason TEXT`],
  },
  {
    version: 55,
    description:
      'Schema v55: handshakes.initiator_coordination_device_id — relay routing for internal same-user handshakes',
    sql: [`ALTER TABLE handshakes ADD COLUMN initiator_coordination_device_id TEXT`],
  },
  {
    version: 56,
    description:
      'Schema v56: internal endpoint persistence — acceptor coordination device id + expected peer from initiate',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN acceptor_coordination_device_id TEXT`,
      `ALTER TABLE handshakes ADD COLUMN internal_peer_device_id TEXT`,
      `ALTER TABLE handshakes ADD COLUMN internal_peer_device_role TEXT`,
      `ALTER TABLE handshakes ADD COLUMN internal_peer_computer_name TEXT`,
    ],
  },
  {
    version: 57,
    description:
      'Schema v57: internal_routing_key + internal_coordination_identity_complete (no invented device ids)',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN internal_routing_key TEXT`,
      `ALTER TABLE handshakes ADD COLUMN internal_coordination_identity_complete INTEGER NOT NULL DEFAULT 0`,
      // Backfill: only rows with full symmetric internal identity get routing key + complete=1
      `UPDATE handshakes SET
        internal_routing_key = 'internal:' || json_extract(initiator_json, '$.wrdesk_user_id') || ':' ||
          CASE WHEN trim(initiator_coordination_device_id) <= trim(acceptor_coordination_device_id)
            THEN trim(initiator_coordination_device_id) ELSE trim(acceptor_coordination_device_id) END || ':' ||
          CASE WHEN trim(initiator_coordination_device_id) <= trim(acceptor_coordination_device_id)
            THEN trim(acceptor_coordination_device_id) ELSE trim(initiator_coordination_device_id) END,
        internal_coordination_identity_complete = 1
      WHERE handshake_type = 'internal'
        AND initiator_coordination_device_id IS NOT NULL AND trim(initiator_coordination_device_id) != ''
        AND acceptor_coordination_device_id IS NOT NULL AND trim(acceptor_coordination_device_id) != ''
        AND initiator_device_role IS NOT NULL AND trim(initiator_device_role) != ''
        AND acceptor_device_role IS NOT NULL AND trim(acceptor_device_role) != ''
        AND initiator_device_name IS NOT NULL AND trim(initiator_device_name) != ''
        AND acceptor_device_name IS NOT NULL AND trim(acceptor_device_name) != ''
        AND json_extract(initiator_json, '$.wrdesk_user_id') IS NOT NULL
        AND trim(json_extract(initiator_json, '$.wrdesk_user_id')) != ''`,
    ],
  },
  {
    version: 58,
    description:
      'Schema v58: internal_coordination_repair_needed — flag degraded internal rows; block coordination until repair UX',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN internal_coordination_repair_needed INTEGER NOT NULL DEFAULT 0`,
      `UPDATE handshakes SET internal_coordination_repair_needed = 1
       WHERE handshake_type = 'internal'
         AND state IN ('ACCEPTED', 'ACTIVE')
         AND (
           internal_coordination_identity_complete = 0
           OR internal_routing_key IS NULL
           OR trim(ifnull(initiator_coordination_device_id, '')) = ''
           OR trim(ifnull(acceptor_coordination_device_id, '')) = ''
         )`,
    ],
  },
  {
    version: 59,
    description:
      'Schema v59: handshakes.internal_peer_pairing_code — 6-digit pairing code carried in the internal initiate capsule and verified at accept time. Replaces UUID-based peer routing for new internal handshakes; legacy rows keep internal_peer_device_id for backwards compatibility.',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN internal_peer_pairing_code TEXT`,
    ],
  },
  {
    version: 60,
    description:
      'Schema v60: handshakes.local_p2p_auth_token — symmetric P2P Bearer: each side mints a local token for outbound BEAP; counterparty_p2p_token stores the peer token from their capsules.',
    sql: [`ALTER TABLE handshakes ADD COLUMN local_p2p_auth_token TEXT`],
  },
  {
    version: 61,
    description:
      'Schema v61 (PR 2/7): inbox_messages validated mark — validated_at, validator_version, validation_reason. ' +
      'Written by validateDecryptedBeapContent after every qBEAP decrypt or extension merge. ' +
      'NULL validated_at = not yet validated (legacy rows or pending decryption). ' +
      'Non-null validation_reason = artefact structural check failed; inbox UI MUST NOT render artefact affordances. ' +
      'per Canon A.3.054.8, Annex I.3.3, Annex I.3.4.',
    sql: [
      `ALTER TABLE inbox_messages ADD COLUMN validated_at TEXT`,
      `ALTER TABLE inbox_messages ADD COLUMN validator_version TEXT`,
      `ALTER TABLE inbox_messages ADD COLUMN validation_reason TEXT`,
    ],
  },
  {
    version: 62,
    description:
      'Schema v62 (PR 2.2/8): backfill sentinel — records that the v62 pass has been ' +
      'initiated for this DB. Backfill function removed in PR 5.3 (no production customers, ' +
      'every database is post-canonical). Sentinel kept for version-table continuity. ' +
      'per Canon I.3.1, I.3.3, I.3.4.',
    sql: [],
  },
  {
    version: 63,
    description:
      'Schema v63 (PR 5.1/8): depackaged_metadata column — separates wrapper metadata ' +
      '(format identifier, source tag, header summaries) from validated content. ' +
      'After this migration depackaged_json carries the canonical capsule plaintext ' +
      '(byte-equivalent to the bytes the Validator approved, per Canon I.3.3 / I.3.4) ' +
      'while depackaged_metadata carries operational context. ' +
      'Backfill function removed in PR 5.3 (no production customers). ' +
      'per Canon A.3.054.8, Annex I.3.3, Annex I.3.4.',
    sql: [`ALTER TABLE inbox_messages ADD COLUMN depackaged_metadata TEXT`],
  },
  {
    version: 64,
    description:
      'Schema v64 (Phase B, PR B-1): cryptographic seal columns for inbox_messages and ' +
      'inbox_attachments.  seal stores HMAC-SHA256 over seal_input_json under a key derived ' +
      'from the vault master key.  seal_input_json stores the exact JSON that was HMAC\'d, ' +
      'binding content_sha256, nonce, row_id, outcome_class, validator_version, and ' +
      'validated_at.  Existing rows have NULL in these columns; they will be rejected by the ' +
      'sealed storage gate once PR B-2 switches to reject mode (no legacy data migration per ' +
      'Phase B architecture decision 1.5).  ' +
      'per Phase B Architecture, Sections 2.1, 2.3.',
    sql: [
      `ALTER TABLE inbox_messages ADD COLUMN seal TEXT`,
      `ALTER TABLE inbox_messages ADD COLUMN seal_input_json TEXT`,
      `ALTER TABLE inbox_attachments ADD COLUMN seal TEXT`,
      `ALTER TABLE inbox_attachments ADD COLUMN seal_input_json TEXT`,
    ],
  },
  {
    version: 65,
    description:
      'Schema v65 (Phase B, PR B-3): introduce quarantine_messages for BEAP-bearing emails the ' +
      'host cannot depackage; drop plain_email_inbox (email path now validates inline at arrival ' +
      'so the staging table is obsolete).  p2p_pending_beap is retained — it still serves P2P ' +
      'relay paths that are migrated in B-4+.  ' +
      'per Phase B Architecture, Decision E (Amendment 1 to B-3) and Decision C (Amendment 2 to B-3).',
    sql: [
      // quarantine_messages: sealed table for BEAP emails the host cannot depackage.
      // The blob_storage_id references an AES-256-GCM-encrypted file under
      // <userData>/inbox-quarantine-blobs/<storage_id>. The blob ciphertext is
      // encrypted to the paired sandbox's peer_x25519_public_key_b64 using hybrid
      // X25519+HKDF+AES-GCM so only the sandbox can decrypt it.
      // seal / seal_input_json bind the row metadata canonically; the canonical_json
      // is reconstructed from the row's immutable columns for read-path verification.
      `CREATE TABLE IF NOT EXISTS quarantine_messages (
        id TEXT PRIMARY KEY,
        transport_sender TEXT NOT NULL,
        transport_received_at TEXT NOT NULL,
        transport_folder TEXT NOT NULL,
        blob_size_bytes INTEGER NOT NULL,
        blob_storage_id TEXT NOT NULL,
        blob_sha256 TEXT NOT NULL,
        rejection_reason TEXT NOT NULL,
        paired_sandbox_handshake_id TEXT NOT NULL,
        cloned_to_sandbox_at TEXT,
        seal TEXT NOT NULL,
        seal_input_json TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_quarantine_received_at
         ON quarantine_messages(transport_received_at DESC)`,
      // Drop plain_email_inbox: the email ingestion path now validates plain emails
      // inline at arrival (via the validator subprocess) and writes a sealed row
      // directly to inbox_messages. The staging table is no longer written.
      `DROP TABLE IF EXISTS plain_email_inbox`,
    ],
  },
  {
    version: 66,
    description:
      'Schema v66 (Phase B, PR B-4): drop p2p_pending_beap — P2P relay entry points ' +
      '(coordinationWs, p2pServer, relayPull) now call processBeapPackageInline directly ' +
      '(validate-before-write sealed pipeline).  The staging table is no longer written ' +
      'by any production path.  ' +
      'per Phase B Architecture Decision A (PR B-4), "no SQLite-backed staging table".',
    sql: [
      `DROP TABLE IF EXISTS p2p_pending_beap`,
    ],
  },
  {
    version: 67,
    description:
      'Schema v67 (W3-P8): inbox_messages placeholder columns for blocked/deferred capsules. ' +
      'pending_reason_code: non-null when capsule arrived but could not be processed (inner_vault_locked, ' +
      'validator_unhealthy, etc); null for fully-processed rows. ' +
      'pending_first_seen_at: ISO timestamp of first blocked arrival; stays across retries. ' +
      'pending_last_retry_at: ISO timestamp of most recent retry attempt; used to throttle retries. ' +
      'raw_capsule_json: original encrypted capsule bytes for self-contained retry (survives relay outages). ' +
      'All four columns default to NULL; existing rows are unaffected.',
    sql: [
      `ALTER TABLE inbox_messages ADD COLUMN pending_reason_code TEXT NULL`,
      `ALTER TABLE inbox_messages ADD COLUMN pending_first_seen_at TEXT NULL`,
      `ALTER TABLE inbox_messages ADD COLUMN pending_last_retry_at TEXT NULL`,
      `ALTER TABLE inbox_messages ADD COLUMN raw_capsule_json TEXT NULL`,
    ],
  },
  {
    version: 68,
    description:
      "Schema v68 (W4-P10): per-row seal key source tagging for source-aware sealed storage reads. " +
      "seal_key_source identifies which key provider sealed each inbox_messages row: " +
      "'vmk' = inner VMK-derived key (master-password vault), " +
      "'ledger' = outer ledger-derived key (SSO session identity). " +
      "NOT NULL DEFAULT 'vmk' backfills all existing rows as VMK-sealed without re-sealing. " +
      "CHECK constraint prevents unknown values at the DB layer. " +
      "Prerequisite for W4-P11 source-aware BEAP routing (non-confidential rows use ledger key).",
    sql: [
      `ALTER TABLE inbox_messages ADD COLUMN seal_key_source TEXT NOT NULL DEFAULT 'vmk' CHECK (seal_key_source IN ('vmk', 'ledger'))`,
    ],
  },
  {
    version: 69,
    description:
      'Schema v69 (W4-P12): mirror hs_context_profiles.scope on ledger handshakes for SSO-readable ' +
      'BEAP confidentiality routing; link table handshake_hs_profiles for profile→handshake updates.',
    sql: [
      `ALTER TABLE handshakes ADD COLUMN confidentiality_scope TEXT NOT NULL DEFAULT 'non_confidential' CHECK (confidentiality_scope IN ('non_confidential','confidential'))`,
      `CREATE TABLE IF NOT EXISTS handshake_hs_profiles (
        handshake_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        PRIMARY KEY (handshake_id, profile_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_hsp_profile ON handshake_hs_profiles(profile_id)`,
    ],
  },
  {
    version: 70,
    description:
      'Schema v70 (Host-initiated sync Prompt 0): handshakes.topology_pairing_kind — ' +
      'co-located inner-VM vs remote dedicated Host↔Sandbox topology marker; legacy rows infer at read time.',
    sql: [`ALTER TABLE handshakes ADD COLUMN topology_pairing_kind TEXT`],
  },
  {
    version: 71,
    description:
      'Schema v71: retire direct-LAN P2P ingest listener — sealed relay only; disable local /beap/ingest server.',
    sql: [
      `UPDATE p2p_config SET enabled = 0, local_p2p_endpoint = NULL WHERE id = 1`,
    ],
  },
  {
    version: 72,
    description:
      'Schema v72: domain migration wrdesk.com -> optirando.com — update coordination_url/coordination_ws_url ' +
      'for installs still pointing at the retired relay.wrdesk.com / coordination.wrdesk.com hosts.',
    sql: [
      `UPDATE p2p_config SET coordination_url = 'https://relay.optirando.com' WHERE coordination_url IN ('https://relay.wrdesk.com', 'https://coordination.wrdesk.com')`,
      `UPDATE p2p_config SET coordination_ws_url = 'wss://relay.optirando.com/beap/ws' WHERE coordination_ws_url IN ('wss://relay.wrdesk.com/beap/ws', 'wss://coordination.wrdesk.com/beap/ws')`,
    ],
  },
  {
    version: 73,
    description:
      'Schema v73 (WR Handshake Phase 2, G6): key extraction — private key material moves out of relationship ' +
      'rows into the dedicated handshake_key_store. Copy-before-null inside one transaction (rollback-safe); ' +
      'old columns retained but nulled (no SQLite column drops pre-rebuild). The INSERT is idempotent ' +
      '(ON CONFLICT DO NOTHING) so a re-run never overwrites extracted keys with the nulled columns.',
    sql: [
      `CREATE TABLE IF NOT EXISTS handshake_key_store (
        handshake_id TEXT PRIMARY KEY,
        local_private_key TEXT,
        local_x25519_private_key_b64 TEXT,
        local_mlkem768_secret_key_b64 TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `INSERT INTO handshake_key_store (
         handshake_id, local_private_key, local_x25519_private_key_b64, local_mlkem768_secret_key_b64,
         created_at, updated_at
       )
       SELECT handshake_id, local_private_key, local_x25519_private_key_b64, local_mlkem768_secret_key_b64,
              datetime('now'), datetime('now')
         FROM handshakes
        WHERE local_private_key IS NOT NULL
           OR local_x25519_private_key_b64 IS NOT NULL
           OR local_mlkem768_secret_key_b64 IS NOT NULL
       ON CONFLICT(handshake_id) DO NOTHING`,
      `UPDATE handshakes
          SET local_private_key = NULL,
              local_x25519_private_key_b64 = NULL,
              local_mlkem768_secret_key_b64 = NULL
        WHERE local_private_key IS NOT NULL
           OR local_x25519_private_key_b64 IS NOT NULL
           OR local_mlkem768_secret_key_b64 IS NOT NULL`,
    ],
  },
  {
    version: 74,
    description:
      'Schema v74 (WR Handshake Phase 2, G4 + A1): generic anti-rollback high-water store keyed by ' +
      '(object_class, object_id) [IX.4.2, X.7.8] and the core nonce store for freshness/replay checks ' +
      '[VII.3.1]. Consumers arrive over Phases 3–6; the stores land now. Both tables live in the same DB ' +
      'as the objects they guard so a coherent snapshot restore keeps store and data consistent ' +
      '(backup/restore semantics: phase-2 report §5).',
    sql: [
      `CREATE TABLE IF NOT EXISTS wr_high_water_versions (
        object_class TEXT NOT NULL,
        object_id TEXT NOT NULL,
        high_water_version INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (object_class, object_id)
      )`,
      `CREATE TABLE IF NOT EXISTS wr_core_nonces (
        scope TEXT NOT NULL,
        nonce TEXT NOT NULL,
        bound_hash TEXT,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (scope, nonce)
      )`,
    ],
  },
  {
    version: 75,
    description:
      'Schema v75 (WR Handshake Phase 3, G1–G3): core store + runtime split [XI.LB§6]. wr_handshake_core is ' +
      'APPEND-ONLY (UPDATE/DELETE aborted by triggers — immutability is store-enforced, not writer discipline); ' +
      'wr_handshake_runtime carries the mutable operational slice keyed by handshake. NEVER an in-place ALTER of ' +
      'handshakes: the legacy table stays the read authority during the transition window and becomes read-only ' +
      'in Phase 4. This migration is NOT applied to the frozen ledger handle (G5 — LEDGER_SCHEMA_FREEZE_VERSION).',
    sql: [
      `CREATE TABLE IF NOT EXISTS wr_handshake_core (
        core_hash TEXT PRIMARY KEY,
        handshake_id TEXT NOT NULL UNIQUE,
        profile_id TEXT NOT NULL,
        profile_version INTEGER NOT NULL,
        core_version INTEGER NOT NULL DEFAULT 1,
        core_json TEXT NOT NULL,
        signatures_json TEXT NOT NULL,
        capture_provenance TEXT NOT NULL DEFAULT 'unknown_legacy',
        backfilled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`,
      `CREATE TRIGGER IF NOT EXISTS trg_wr_core_no_update
         BEFORE UPDATE ON wr_handshake_core
       BEGIN
         SELECT RAISE(ABORT, 'wr_handshake_core is append-only');
       END`,
      `CREATE TRIGGER IF NOT EXISTS trg_wr_core_no_delete
         BEFORE DELETE ON wr_handshake_core
       BEGIN
         SELECT RAISE(ABORT, 'wr_handshake_core is append-only');
       END`,
      `CREATE TABLE IF NOT EXISTS wr_handshake_runtime (
        handshake_id TEXT PRIMARY KEY,
        core_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        sharing_mode TEXT,
        last_seq_sent INTEGER NOT NULL DEFAULT 0,
        last_seq_received INTEGER NOT NULL DEFAULT 0,
        last_capsule_hash_sent TEXT,
        last_capsule_hash_received TEXT,
        p2p_endpoint TEXT,
        local_p2p_auth_token TEXT,
        counterparty_p2p_token TEXT,
        effective_policy_json TEXT,
        repair_flags_json TEXT,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 76,
    description:
      'Schema v76 (WR Handshake Phase 5, E2–E4): grant objects [VII.10.x]. Distinct, receiver-enforced right ' +
      'objects (delivery / preparation — deliberately NO execute variant) replacing the flattened ' +
      'effective_policy + sharing_mode bit as the enforcement authority. Created only behind an explicit consent ' +
      'screen (consent_id → Hash-Pinned consent record); unlimited-until-revoke ground state; revocation kills ' +
      'all rights via the receiver-side ingress filter. NOT applied to the frozen ledger handle.',
    sql: [
      `CREATE TABLE IF NOT EXISTS wr_grants (
        grant_id TEXT PRIMARY KEY,
        handshake_id TEXT NOT NULL,
        grant_type TEXT NOT NULL CHECK (grant_type IN ('delivery', 'preparation')),
        direction TEXT NOT NULL DEFAULT 'inbound' CHECK (direction IN ('inbound', 'outbound')),
        scopes_json TEXT NOT NULL,
        limit_extensions_json TEXT,
        consent_id TEXT,
        backfilled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        revoke_reason TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_wr_grants_handshake ON wr_grants (handshake_id, grant_type, revoked_at)`,
      `CREATE TABLE IF NOT EXISTS wr_grant_offscope_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        handshake_id TEXT NOT NULL,
        grant_id TEXT,
        scope TEXT,
        kind TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_wr_grant_offscope_handshake ON wr_grant_offscope_events (handshake_id)`,
    ],
  },
  {
    version: 77,
    description:
      'Schema v77 (WR Code Phase 3 / A3): wrc_publisher_epoch_floor — per-publisher ' +
      'anti-rollback floor for WRC CatalogHead epochs. This is TRUST state, not cache: ' +
      'the rest of the resolved record may be evicted freely, but the floor must never ' +
      'move down, and deleting or editing a userData file must not be able to reset it. ' +
      'It therefore lives in the native DB rather than the plain-JSON resolved-record ' +
      'store. Insert-or-raise only; there is no lowering path in schema or code.',
    sql: [
      `CREATE TABLE IF NOT EXISTS wrc_publisher_epoch_floor (
        publisher_part TEXT PRIMARY KEY,
        epoch_floor INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 78,
    description:
      'Schema v78 (WR Code Run 2 / Annex XVI §XVI.8.4): wrc_entry_use_state — one-time-use ' +
      'state for use-limited entries. The declaration (use_limit, use_scope, consume_at, ' +
      'claim_timeout_s) lives on the ENTRY, never in the reference; state carries the ' +
      'CLAIMED/CONSUMED/EXHAUSTED cycle with the claim as an atomic conditional UPDATE ' +
      '(compare-and-set in the statement, timeout release computed lazily). CONSUMED and ' +
      'EXHAUSTED are terminal and never deleted (P11: a code found later still tells the ' +
      'truth about itself). Additive only; no existing rows are touched.',
    sql: [
      `CREATE TABLE IF NOT EXISTS wrc_entry_use_state (
        publisher_part TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        use_limit INTEGER NOT NULL,
        use_scope TEXT NOT NULL,
        consume_at TEXT NOT NULL,
        claim_timeout_s INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        uses_taken INTEGER NOT NULL DEFAULT 0,
        claimed_by TEXT,
        claimed_at_s INTEGER,
        claim_request_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (publisher_part, entry_id)
      )`,
    ],
  },
]

/**
 * G5 — ledger freeze. The `handshake-ledger.db` handle stops receiving full
 * handshake migrations at this version: v75+ (core store split and everything
 * after) never lands on the ledger. Its repurposing as the Tier-L evidence
 * home is Phase 5 (Q10).
 */
export const LEDGER_SCHEMA_FREEZE_VERSION = 74

/**
 * Every table name the handshake migration chain (≤ maxVersion) can create.
 * Source of truth for the ledger hygiene audit (G5): anything on a handle
 * beyond this set + the ledger-native tables is undocumented.
 */
export function documentedHandshakeTableNames(maxVersion?: number): Set<string> {
  const names = new Set<string>(['handshake_schema_migrations'])
  for (const migration of HANDSHAKE_MIGRATIONS) {
    if (maxVersion !== undefined && migration.version > maxVersion) continue
    for (const sql of migration.sql) {
      for (const match of sql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+(\w+)/gi)) {
        names.add(match[1])
      }
    }
  }
  return names
}

/**
 * Canonical columns for the email / inbox / sync pipeline. Repairs partial tables where
 * `CREATE TABLE IF NOT EXISTS` skipped full DDL (legacy or manual DB). Each ALTER is
 * attempted only if the table exists and `PRAGMA table_info` lacks the column.
 *
 * Types/default match `HANDSHAKE_MIGRATIONS` + messageRouter / ipc / syncOrchestrator usage.
 */
const EMAIL_PIPELINE_COLUMN_REPAIRS: ReadonlyArray<{ table: string; column: string; ddl: string }> = [
  // p2p_pending_beap was dropped in schema v66 (Phase B, PR B-4).
  // Column repair entries removed; the table no longer exists.
  // plain_email_inbox was dropped in schema v65 (Phase B, PR B-3).
  // Column repair entries removed; the table no longer exists.
  // ── inbox_messages (v29 + v30–v37) ──
  { table: 'inbox_messages', column: 'source_type', ddl: "TEXT DEFAULT 'email_plain'" },
  { table: 'inbox_messages', column: 'handshake_id', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'account_id', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'email_message_id', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'from_address', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'from_name', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'to_addresses', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'cc_addresses', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'subject', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'body_text', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'body_html', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'beap_package_json', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'depackaged_json', ddl: 'TEXT' },
  // PR 5.1 / Decision B: wrapper metadata column (format identifier + operational wrapper fields).
  { table: 'inbox_messages', column: 'depackaged_metadata', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'has_attachments', ddl: 'INTEGER DEFAULT 0' },
  { table: 'inbox_messages', column: 'attachment_count', ddl: 'INTEGER DEFAULT 0' },
  { table: 'inbox_messages', column: 'received_at', ddl: "TEXT DEFAULT (datetime('now'))" },
  { table: 'inbox_messages', column: 'ingested_at', ddl: "TEXT DEFAULT (datetime('now'))" },
  { table: 'inbox_messages', column: 'read_status', ddl: 'INTEGER DEFAULT 0' },
  { table: 'inbox_messages', column: 'starred', ddl: 'INTEGER DEFAULT 0' },
  { table: 'inbox_messages', column: 'archived', ddl: 'INTEGER DEFAULT 0' },
  { table: 'inbox_messages', column: 'deleted', ddl: 'INTEGER DEFAULT 0' },
  { table: 'inbox_messages', column: 'deleted_at', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'purge_after', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'remote_deleted', ddl: 'INTEGER DEFAULT 0' },
  { table: 'inbox_messages', column: 'remote_deleted_at', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'batch_id', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'sort_category', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'ai_summary', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'ai_draft_response', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'embedding_status', ddl: "TEXT DEFAULT 'pending'" },
  { table: 'inbox_messages', column: 'pending_delete', ddl: 'INTEGER DEFAULT 0' },
  { table: 'inbox_messages', column: 'pending_delete_at', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'sort_reason', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'urgency_score', ddl: 'INTEGER DEFAULT 5' },
  { table: 'inbox_messages', column: 'needs_reply', ddl: 'INTEGER DEFAULT 0' },
  { table: 'inbox_messages', column: 'pending_review_at', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'ai_analysis_json', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'remote_orchestrator_last_error', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'lifecycle_exited_review_utc', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'lifecycle_final_delete_queued_utc', ddl: 'TEXT' },
  {
    table: 'inbox_messages',
    column: 'lifecycle_remote_delete_skip_reason',
    ddl: 'TEXT',
  },
  { table: 'inbox_messages', column: 'imap_remote_mailbox', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'imap_rfc_message_id', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'last_autosort_session_id', ddl: 'TEXT' },
  // ── inbox_messages validated mark (v61, PR 2/7) ──
  { table: 'inbox_messages', column: 'validated_at', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'validator_version', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'validation_reason', ddl: 'TEXT' },
  // ── inbox_messages placeholder columns (v67, W3-P8) ──
  { table: 'inbox_messages', column: 'pending_reason_code', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'pending_first_seen_at', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'pending_last_retry_at', ddl: 'TEXT' },
  { table: 'inbox_messages', column: 'raw_capsule_json', ddl: 'TEXT' },
  // ── inbox_messages seal key source column (v68, W4-P10) ──
  // NOTE: repair entry omits CHECK constraint (not supported in ALTER TABLE ADD COLUMN on older SQLite);
  // the versioned v68 migration includes the CHECK. The repair is a safety net for pre-migration DBs.
  { table: 'inbox_messages', column: 'seal_key_source', ddl: "TEXT NOT NULL DEFAULT 'vmk'" },
  // ── inbox_attachments (messageRouter, ipc) ──
  { table: 'inbox_attachments', column: 'message_id', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'filename', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'content_type', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'size_bytes', ddl: 'INTEGER' },
  { table: 'inbox_attachments', column: 'content_id', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'storage_path', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'extracted_text', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'text_extraction_status', ddl: "TEXT DEFAULT 'pending'" },
  { table: 'inbox_attachments', column: 'text_extraction_error', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'content_sha256', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'extracted_text_sha256', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'encryption_key', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'encryption_iv', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'encryption_tag', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'storage_encrypted', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'inbox_attachments', column: 'raster_path', ddl: 'TEXT' },
  { table: 'inbox_attachments', column: 'embedding_status', ddl: "TEXT DEFAULT 'pending'" },
  { table: 'inbox_attachments', column: 'page_count', ddl: 'INTEGER DEFAULT NULL' },
  { table: 'inbox_attachments', column: 'created_at', ddl: "TEXT DEFAULT (datetime('now'))" },
  // ── email_sync_state (syncOrchestrator, ipc) ──
  { table: 'email_sync_state', column: 'last_sync_at', ddl: 'TEXT' },
  { table: 'email_sync_state', column: 'last_uid', ddl: 'TEXT' },
  { table: 'email_sync_state', column: 'sync_cursor', ddl: 'TEXT' },
  { table: 'email_sync_state', column: 'auto_sync_enabled', ddl: 'INTEGER DEFAULT 0' },
  { table: 'email_sync_state', column: 'sync_interval_ms', ddl: 'INTEGER DEFAULT 30000' },
  { table: 'email_sync_state', column: 'total_synced', ddl: 'INTEGER DEFAULT 0' },
  { table: 'email_sync_state', column: 'last_error', ddl: 'TEXT' },
  { table: 'email_sync_state', column: 'last_error_at', ddl: 'TEXT' },
  { table: 'email_sync_state', column: 'imap_folders_consolidated', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  // ── deletion_queue (remoteDeletion) ──
  { table: 'deletion_queue', column: 'message_id', ddl: 'TEXT' },
  { table: 'deletion_queue', column: 'account_id', ddl: 'TEXT' },
  { table: 'deletion_queue', column: 'email_message_id', ddl: 'TEXT' },
  { table: 'deletion_queue', column: 'provider_type', ddl: 'TEXT' },
  { table: 'deletion_queue', column: 'queued_at', ddl: "TEXT DEFAULT (datetime('now'))" },
  { table: 'deletion_queue', column: 'grace_period_ends', ddl: 'TEXT' },
  { table: 'deletion_queue', column: 'executed', ddl: 'INTEGER DEFAULT 0' },
  { table: 'deletion_queue', column: 'executed_at', ddl: 'TEXT' },
  { table: 'deletion_queue', column: 'execution_error', ddl: 'TEXT' },
  { table: 'deletion_queue', column: 'cancelled', ddl: 'INTEGER DEFAULT 0' },
  // ── remote_orchestrator_mutation_queue (inboxOrchestratorRemoteQueue) ──
  { table: 'remote_orchestrator_mutation_queue', column: 'message_id', ddl: 'TEXT' },
  { table: 'remote_orchestrator_mutation_queue', column: 'account_id', ddl: 'TEXT' },
  { table: 'remote_orchestrator_mutation_queue', column: 'email_message_id', ddl: 'TEXT' },
  { table: 'remote_orchestrator_mutation_queue', column: 'provider_type', ddl: 'TEXT' },
  { table: 'remote_orchestrator_mutation_queue', column: 'operation', ddl: 'TEXT' },
  { table: 'remote_orchestrator_mutation_queue', column: 'status', ddl: "TEXT DEFAULT 'pending'" },
  { table: 'remote_orchestrator_mutation_queue', column: 'attempts', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'remote_orchestrator_mutation_queue', column: 'last_error', ddl: 'TEXT' },
  { table: 'remote_orchestrator_mutation_queue', column: 'created_at', ddl: 'TEXT' },
  { table: 'remote_orchestrator_mutation_queue', column: 'updated_at', ddl: 'TEXT' },
  // ── inbox_embeddings (referenced by future embedding pipeline) ──
  { table: 'inbox_embeddings', column: 'message_id', ddl: 'TEXT' },
  { table: 'inbox_embeddings', column: 'chunk_index', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'inbox_embeddings', column: 'chunk_text', ddl: "TEXT DEFAULT ''" },
  { table: 'inbox_embeddings', column: 'embedding', ddl: "BLOB DEFAULT X''" },
  { table: 'inbox_embeddings', column: 'source', ddl: "TEXT DEFAULT 'body'" },
  { table: 'inbox_embeddings', column: 'attachment_id', ddl: 'TEXT' },
  // ── inbox_settings (ipc) ──
  { table: 'inbox_settings', column: 'value_json', ddl: "TEXT NOT NULL DEFAULT 'null'" },
  { table: 'inbox_settings', column: 'updated_at', ddl: 'INTEGER NOT NULL DEFAULT 0' },
]

/** Indexes that may be missing if the table predates them; all use IF NOT EXISTS. */
const EMAIL_PIPELINE_INDEX_REPAIRS: ReadonlyArray<string> = [
  // p2p_pending_beap index repairs removed — table was dropped in schema v66
  // (Phase B, PR B-4).  Repair entries would throw on DBs that ran v66.
  // plain_email_inbox index repairs removed — table was dropped in schema v65
  // (Phase B, PR B-3).  Repair entries would throw on DBs that ran v65.
  `CREATE INDEX IF NOT EXISTS idx_inbox_messages_source_type ON inbox_messages(source_type)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_messages_handshake_id ON inbox_messages(handshake_id)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_messages_account_id ON inbox_messages(account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_messages_deleted_purge ON inbox_messages(deleted, purge_after)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_messages_read_status ON inbox_messages(read_status)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_messages_received_at ON inbox_messages(received_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_messages_sort_category ON inbox_messages(sort_category)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_messages_archived ON inbox_messages(archived)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_messages_pending_delete ON inbox_messages(pending_delete)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_attachments_message_id ON inbox_attachments(message_id)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_embeddings_message_id ON inbox_embeddings(message_id)`,
  `CREATE INDEX IF NOT EXISTS idx_deletion_queue_grace_exec_cancel ON deletion_queue(grace_period_ends, executed, cancelled)`,
  `CREATE INDEX IF NOT EXISTS idx_remote_orch_queue_status ON remote_orchestrator_mutation_queue(status, updated_at)`,
]

function tableExistsInDb(db: any, name: string): boolean {
  try {
    const row = db
      .prepare(`SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?`)
      .get(name) as { x: number } | undefined
    return !!row
  } catch {
    return false
  }
}

function getColumnNames(db: any, table: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    return new Set(rows.map((r) => r.name))
  } catch {
    return new Set()
  }
}

/**
 * Idempotent repairs after versioned migrations — fixes `CREATE IF NOT EXISTS` gaps.
 */
export function ensureEmailPipelineSchemaRepairs(db: any): void {
  if (!db) return

  const columnCache = new Map<string, Set<string>>()
  const colsFor = (table: string): Set<string> => {
    let s = columnCache.get(table)
    if (!s) {
      s = getColumnNames(db, table)
      columnCache.set(table, s)
    }
    return s
  }

  for (const { table, column, ddl } of EMAIL_PIPELINE_COLUMN_REPAIRS) {
    if (!tableExistsInDb(db, table)) continue
    const cols = colsFor(table)
    if (cols.has(column)) continue
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
      cols.add(column)
      console.log(`[HANDSHAKE DB] Repaired missing column ${table}.${column}`)
    } catch (e: any) {
      const msg = e?.message ?? String(e)
      if (msg.includes('duplicate column') || msg.includes('duplicate column name')) continue
      console.warn(`[HANDSHAKE DB] Could not add column ${table}.${column}:`, msg)
    }
  }

  for (const sql of EMAIL_PIPELINE_INDEX_REPAIRS) {
    if (!sql) continue
    try {
      db.prepare(sql).run()
    } catch (e: any) {
      const msg = e?.message ?? String(e)
      if (msg.includes('already exists') || msg.includes('duplicate')) continue
      console.warn('[HANDSHAKE DB] Index repair skipped:', msg)
    }
  }
}

/**
 * G5 — a frozen handle carries its freeze as DATA (`ledger_meta.wr_schema_freeze`,
 * written by openLedger), so every migration entry point respects it — including
 * lazy `migrateHandshakeTables(db)` calls that don't know which handle they got
 * (e.g. the ingestion IPC layer). Handles without ledger_meta are never frozen.
 */
function detectPersistedFreezeVersion(db: any): number | undefined {
  try {
    const row = db
      .prepare("SELECT value FROM ledger_meta WHERE key = 'wr_schema_freeze'")
      .get() as { value: string } | undefined
    if (row) {
      const v = Number(row.value)
      if (Number.isSafeInteger(v) && v > 0) return v
    }
  } catch {
    // No ledger_meta table — not a ledger handle.
  }
  return undefined
}

export function migrateHandshakeTables(db: any, options?: { freezeAtVersion?: number }): void {
  // Ensure migrations table exists first
  try {
    db.prepare(`CREATE TABLE IF NOT EXISTS handshake_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL,
      description TEXT NOT NULL
    )`).run()
  } catch (e: any) {
    console.warn('[HANDSHAKE DB] Could not create migrations table:', e?.message)
  }

  const freezeAtVersion = options?.freezeAtVersion ?? detectPersistedFreezeVersion(db)

  for (const migration of HANDSHAKE_MIGRATIONS) {
    // G5 — frozen handles (the ledger) never receive migrations past the
    // freeze version. Fail-closed on the schema, not on the data: existing
    // tables keep working; new WR core tables never appear here.
    if (freezeAtVersion !== undefined && migration.version > freezeAtVersion) continue

    // Check if already applied
    try {
      const row = db.prepare(
        'SELECT version FROM handshake_schema_migrations WHERE version = ?'
      ).get(migration.version) as { version: number } | undefined
      if (row) continue
    } catch {
      // Table may not exist yet — proceed
    }

    // Apply migration
    const tx = db.transaction(() => {
      for (const sql of migration.sql) {
        try {
          db.prepare(sql).run()
        } catch (e: any) {
          const msg = e?.message ?? ''
          // Ignore "already exists" / "duplicate column" for additive migrations (ALTER TABLE ADD COLUMN, CREATE INDEX IF NOT EXISTS, etc.)
          if (msg.includes('already exists') || msg.includes('duplicate') || msg.includes('duplicate column name')) continue
          // Rethrow so transaction rolls back — do not mark migration as applied on failure
          throw e
        }
      }
      db.prepare(
        'INSERT OR REPLACE INTO handshake_schema_migrations (version, applied_at, description) VALUES (?, ?, ?)'
      ).run(migration.version, new Date().toISOString(), migration.description)
    })
    tx()
    console.log(`[HANDSHAKE DB] Applied migration ${migration.version}: ${migration.description}`)
  }

  ensureEmailPipelineSchemaRepairs(db)
  // Hybrid key sets (sig_seeds, kem_seeds): added on every open so both handles get them,
  // including the frozen ledger, which is the active pipeline DB while the vault is locked.
  ensureHybridKeyStoreSchema(db)
  // Handshake v4 key pins on the handshakes row (same reason).
  ensurePeerKeyPinSchema(db)

  // Phase 5 (H1 hygiene) [IX.19.1]: audit_log is frozen for mutation — INSERT
  // stays open (it remains the operational audit sink) but existing rows are
  // read-only for forensics. Applied on every open (idempotent, not part of
  // the version chain) so BOTH handles get it, including the frozen ledger.
  try {
    db.prepare(
      `CREATE TRIGGER IF NOT EXISTS trg_audit_log_no_update
         BEFORE UPDATE ON audit_log
         BEGIN SELECT RAISE(ABORT, 'audit_log rows are read-only (forensic freeze)'); END`,
    ).run()
    db.prepare(
      `CREATE TRIGGER IF NOT EXISTS trg_audit_log_no_delete
         BEFORE DELETE ON audit_log
         BEGIN SELECT RAISE(ABORT, 'audit_log rows are read-only (forensic freeze)'); END`,
    ).run()
  } catch (e: any) {
    console.warn('[HANDSHAKE DB] audit_log freeze triggers warning:', e?.message)
  }

  // Phase 3 (G2) — backfill: one synthetic legacy_v0 core per existing
  // relationship row that has none. Idempotent; never runs on frozen handles
  // (they never got the v75 tables). Never fabricates signatures/provenance.
  if (freezeAtVersion === undefined && hasWrCoreStore(db)) {
    try {
      const summary = backfillWrCoreStore(db, (h) => listHandshakeRecords(h))
      if (summary.backfilled > 0 || summary.failed > 0) {
        console.log('[WR-CORE] legacy_v0 backfill:', summary)
      }
    } catch (e: any) {
      console.warn('[WR-CORE] backfill skipped:', e?.message)
    }
  }
}

// ── Post-migration backfill: local_x25519_public_key_b64 ──────────────────────────────────────
/**
 * Backfills `local_x25519_public_key_b64` for any handshake that has a stored
 * `local_x25519_private_key_b64` but no corresponding public key.
 *
 * This covers handshakes created at schema v50 time where only the private key
 * was written (the public key column was added but not always populated atomically).
 *
 * The caller must supply a `derivePublicKey` function so that crypto code is not
 * imported into this persistence module.  Pass `(privB64) => Buffer.from(x25519.getPublicKey(Buffer.from(privB64, 'base64'))).toString('base64')`
 * from a caller that already imports `@noble/curves/ed25519`.
 *
 * Returns a summary: how many rows were backfilled, skipped, or need re-establishment.
 */
export function backfillLocalX25519PublicKey(
  db: any,
  derivePublicKey: (privateKeyB64: string) => string,
): { backfilled: number; alreadySet: number; noPrivateKey: number; errors: number } {
  const result = { backfilled: 0, alreadySet: 0, noPrivateKey: 0, errors: 0 }

  // Outer guard: any unexpected throw (e.g. DB unavailable, future require regression)
  // must never propagate out and must never leave the DB in a partially modified state.
  try {
    type Row = { handshake_id: string; local_x25519_private_key_b64: string | null }
    let rows: Row[]
    try {
      rows = db.prepare(
        `SELECT handshake_id, local_x25519_private_key_b64
           FROM handshakes
          WHERE (local_x25519_public_key_b64 IS NULL OR local_x25519_public_key_b64 = '')
            AND state NOT IN ('REVOKED', 'REJECTED')`,
      ).all() as Row[]
    } catch (e: any) {
      console.error('[HANDSHAKE DB] backfillLocalX25519PublicKey: query failed:', e?.message)
      return result
    }

    // Phase 2 (G6): post-v73 the row column is NULL — the private key lives
    // in handshake_key_store. Overlay before deriving.
    for (const row of rows) {
      if (!row.local_x25519_private_key_b64?.trim()) {
        const keys = getHandshakeKeys(db, row.handshake_id)
        if (keys?.local_x25519_private_key_b64?.trim()) {
          row.local_x25519_private_key_b64 = keys.local_x25519_private_key_b64
        }
      }
    }

    for (const row of rows) {
      // Row-level re-check: re-read the field immediately before writing to guard against
      // any TOCTOU window between the batch SELECT and this UPDATE.  If it was populated
      // by another code path in the meantime, skip — never overwrite an existing value.
      try {
        const live = db.prepare(
          `SELECT local_x25519_public_key_b64 FROM handshakes WHERE handshake_id = ?`,
        ).get(row.handshake_id) as { local_x25519_public_key_b64: string | null } | undefined
        if (live?.local_x25519_public_key_b64?.trim()) {
          result.alreadySet++
          continue
        }
      } catch (e: any) {
        // Re-check failed — skip this row rather than risk overwriting.
        result.errors++
        console.error(
          '[HANDSHAKE DB] backfillLocalX25519PublicKey: re-check read failed, skipping row.',
          { handshake_id: row.handshake_id, error: e?.message },
        )
        continue
      }

      const priv = row.local_x25519_private_key_b64?.trim()
      if (!priv) {
        // No private key — cannot derive public key; handshake needs re-establishment.
        result.noPrivateKey++
        console.warn(
          '[HANDSHAKE DB] backfillLocalX25519PublicKey: handshake has no local X25519 private key.',
          'Cannot derive public key. Handshake must be re-established.',
          { handshake_id: row.handshake_id },
        )
        continue
      }

      try {
        const pub = derivePublicKey(priv)
        db.prepare(
          `UPDATE handshakes SET local_x25519_public_key_b64 = ? WHERE handshake_id = ?`,
        ).run(pub, row.handshake_id)
        result.backfilled++
        console.log(
          '[HANDSHAKE DB] backfillLocalX25519PublicKey: backfilled public key for handshake.',
          { handshake_id: row.handshake_id, pubPrefix: pub.substring(0, 16) },
        )
      } catch (e: any) {
        result.errors++
        console.error(
          '[HANDSHAKE DB] backfillLocalX25519PublicKey: failed to derive/store public key.',
          { handshake_id: row.handshake_id, error: e?.message },
        )
      }
    }

    // Count rows that were already set (for the summary log).
    try {
      const setCount = (
        db.prepare(
          `SELECT count(*) AS n FROM handshakes
            WHERE local_x25519_public_key_b64 IS NOT NULL
              AND local_x25519_public_key_b64 != ''`,
        ).get() as { n: number } | undefined
      )?.n ?? 0
      result.alreadySet = Math.max(result.alreadySet, setCount)
    } catch { /* non-fatal */ }

    console.log('[HANDSHAKE DB] backfillLocalX25519PublicKey complete:', result)
  } catch (e: any) {
    // Outer catch — something unexpected (e.g. derivePublicKey throws synchronously before
    // any row is touched, or a future require() regression).  Log and return — do NOT
    // modify or clear any handshake data.
    console.error(
      '[HANDSHAKE DB] backfillLocalX25519PublicKey: unexpected error, no data modified:',
      e?.message ?? e,
    )
  }

  return result
}



// backfillValidatedMark removed in PR 5.3/8 — no production customers; every database is
// post-canonical and every row uses canonical schema. The v62 migration sentinel is kept
// in the migrations array for version-table continuity.

export function serializeHandshakeRecord(record: HandshakeRecord): any {
  return {
    handshake_id: record.handshake_id,
    relationship_id: record.relationship_id,
    state: record.state,
    initiator_json: JSON.stringify(record.initiator),
    acceptor_json: record.acceptor ? JSON.stringify(record.acceptor) : null,
    local_role: record.local_role,
    sharing_mode: record.sharing_mode,
    reciprocal_allowed: record.reciprocal_allowed ? 1 : 0,
    tier_snapshot_json: JSON.stringify(record.tier_snapshot),
    current_tier_signals_json: JSON.stringify(record.current_tier_signals),
    last_seq_sent: record.last_seq_sent,
    last_seq_received: record.last_seq_received,
    last_capsule_hash_sent: record.last_capsule_hash_sent,
    last_capsule_hash_received: record.last_capsule_hash_received,
    effective_policy_json: JSON.stringify(record.effective_policy),
    external_processing: record.external_processing,
    created_at: record.created_at,
    activated_at: record.activated_at,
    expires_at: record.expires_at,
    revoked_at: record.revoked_at,
    revocation_source: record.revocation_source,
    initiator_wrdesk_policy_hash: record.initiator_wrdesk_policy_hash,
    initiator_wrdesk_policy_version: record.initiator_wrdesk_policy_version,
    acceptor_wrdesk_policy_hash: record.acceptor_wrdesk_policy_hash,
    acceptor_wrdesk_policy_version: record.acceptor_wrdesk_policy_version,
    initiator_context_commitment: record.initiator_context_commitment ?? null,
    acceptor_context_commitment: record.acceptor_context_commitment ?? null,
    p2p_endpoint: record.p2p_endpoint ?? null,
    local_p2p_auth_token: record.local_p2p_auth_token ?? null,
    counterparty_p2p_token: record.counterparty_p2p_token ?? null,
    local_public_key: record.local_public_key ?? null,
    local_private_key: record.local_private_key ?? null,
    counterparty_public_key: record.counterparty_public_key ?? null,
    receiver_email: record.receiver_email ?? null,
    peer_x25519_public_key_b64: record.peer_x25519_public_key_b64 ?? null,
    peer_mlkem768_public_key_b64: record.peer_mlkem768_public_key_b64 ?? null,
    local_x25519_private_key_b64: record.local_x25519_private_key_b64 ?? null,
    local_x25519_public_key_b64: record.local_x25519_public_key_b64 ?? null,
    local_mlkem768_secret_key_b64: record.local_mlkem768_secret_key_b64 ?? null,
    local_mlkem768_public_key_b64: record.local_mlkem768_public_key_b64 ?? null,
    // SINGLE column-compat write (Phase 4, Q9): the frozen legacy column
    // persists the profile-derived same_principal parameter.
    handshake_type: record.same_principal === true ? 'internal' : null,
    initiator_device_name: record.initiator_device_name ?? null,
    acceptor_device_name: record.acceptor_device_name ?? null,
    initiator_device_role: record.initiator_device_role ?? null,
    acceptor_device_role: record.acceptor_device_role ?? null,
    initiator_coordination_device_id: record.initiator_coordination_device_id ?? null,
    acceptor_coordination_device_id: record.acceptor_coordination_device_id ?? null,
    internal_peer_device_id: record.internal_peer_device_id ?? null,
    internal_peer_device_role: record.internal_peer_device_role ?? null,
    internal_peer_computer_name: record.internal_peer_computer_name ?? null,
    internal_peer_pairing_code: record.internal_peer_pairing_code ?? null,
    internal_routing_key: record.internal_routing_key ?? null,
    internal_coordination_identity_complete: record.internal_coordination_identity_complete ? 1 : 0,
    internal_coordination_repair_needed: record.internal_coordination_repair_needed ? 1 : 0,
    topology_pairing_kind: record.topology_pairing_kind ?? null,
  }
}

export function deserializeHandshakeRecord(row: any): HandshakeRecord {
  return {
    handshake_id: row.handshake_id,
    relationship_id: row.relationship_id,
    state: row.state,
    initiator: JSON.parse(row.initiator_json),
    acceptor: row.acceptor_json ? JSON.parse(row.acceptor_json) : null,
    local_role: row.local_role,
    sharing_mode: row.sharing_mode ?? null,
    reciprocal_allowed: !!row.reciprocal_allowed,
    tier_snapshot: JSON.parse(row.tier_snapshot_json),
    current_tier_signals: JSON.parse(row.current_tier_signals_json),
    last_seq_sent: row.last_seq_sent,
    last_seq_received: row.last_seq_received,
    last_capsule_hash_sent: row.last_capsule_hash_sent,
    last_capsule_hash_received: row.last_capsule_hash_received,
    effective_policy: JSON.parse(row.effective_policy_json),
    external_processing: row.external_processing,
    created_at: row.created_at,
    activated_at: row.activated_at ?? null,
    expires_at: row.expires_at ?? null,
    revoked_at: row.revoked_at ?? null,
    revocation_source: row.revocation_source ?? null,
    initiator_wrdesk_policy_hash: row.initiator_wrdesk_policy_hash,
    initiator_wrdesk_policy_version: row.initiator_wrdesk_policy_version,
    acceptor_wrdesk_policy_hash: row.acceptor_wrdesk_policy_hash ?? null,
    acceptor_wrdesk_policy_version: row.acceptor_wrdesk_policy_version ?? null,
    initiator_context_commitment: row.initiator_context_commitment ?? null,
    acceptor_context_commitment: row.acceptor_context_commitment ?? null,
    p2p_endpoint: row.p2p_endpoint ?? null,
    local_p2p_auth_token: row.local_p2p_auth_token ?? null,
    counterparty_p2p_token: row.counterparty_p2p_token ?? null,
    local_public_key: row.local_public_key ?? null,
    local_private_key: row.local_private_key ?? null,
    counterparty_public_key: row.counterparty_public_key ?? null,
    receiver_email: row.receiver_email ?? null,
    peer_x25519_public_key_b64: row.peer_x25519_public_key_b64 ?? null,
    peer_mlkem768_public_key_b64: row.peer_mlkem768_public_key_b64 ?? null,
    local_x25519_private_key_b64: row.local_x25519_private_key_b64 ?? null,
    local_x25519_public_key_b64: row.local_x25519_public_key_b64 ?? null,
    local_mlkem768_secret_key_b64: row.local_mlkem768_secret_key_b64 ?? null,
    local_mlkem768_public_key_b64: row.local_mlkem768_public_key_b64 ?? null,
    context_sync_pending: !!(row.context_sync_pending),
    policy_selections: parsePolicySelections(row.policy_selections),
    // SINGLE column-compat read (Phase 4, Q9): legacy column → profile-derived
    // same_principal parameter. No other code reads the column value.
    same_principal: row.handshake_type === 'internal',
    initiator_device_name: row.initiator_device_name ?? null,
    acceptor_device_name: row.acceptor_device_name ?? null,
    initiator_device_role: row.initiator_device_role ?? null,
    acceptor_device_role: row.acceptor_device_role ?? null,
    initiator_coordination_device_id: row.initiator_coordination_device_id ?? null,
    acceptor_coordination_device_id: row.acceptor_coordination_device_id ?? null,
    internal_peer_device_id: row.internal_peer_device_id ?? null,
    internal_peer_device_role: row.internal_peer_device_role ?? null,
    internal_peer_computer_name: row.internal_peer_computer_name ?? null,
    internal_peer_pairing_code: row.internal_peer_pairing_code ?? null,
    internal_routing_key: row.internal_routing_key ?? null,
    internal_coordination_identity_complete: row.internal_coordination_identity_complete === 1,
    internal_coordination_repair_needed: row.internal_coordination_repair_needed === 1,
    topology_pairing_kind:
      row.topology_pairing_kind === 'local_inner_vm' || row.topology_pairing_kind === 'remote_dedicated'
        ? row.topology_pairing_kind
        : null,
  }
}

function parsePolicySelections(json: string | null | undefined): Record<string, unknown> | undefined {
  if (!json || json === '{}') return undefined
  try {
    return JSON.parse(json) as Record<string, unknown>
  } catch {
    return undefined
  }
}

export function updateHandshakeContextSyncPending(db: any, handshakeId: string, pending: boolean): void {
  db.prepare('UPDATE handshakes SET context_sync_pending = ? WHERE handshake_id = ?').run(pending ? 1 : 0, handshakeId)
}

/**
 * Record that a context_sync was durably enqueued: seq + hash are evidence for ACCEPTED → ACTIVE
 * (see buildContextSyncRecord), stronger than `context_sync_pending` alone. Clears pending in the same update.
 */
export function updateHandshakeContextSyncEnqueued(
  db: any,
  handshakeId: string,
  lastSeqSent: number,
  lastCapsuleHashSent: string,
): void {
  db.prepare(
    'UPDATE handshakes SET last_seq_sent = ?, last_capsule_hash_sent = ?, context_sync_pending = 0 WHERE handshake_id = ?',
  ).run(lastSeqSent, lastCapsuleHashSent, handshakeId)
}

export function updateHandshakePolicySelections(
  db: any,
  handshakeId: string,
  policies: { ai_processing_mode?: AiProcessingMode } | { cloud_ai?: boolean; internal_ai?: boolean },
): void {
  const mode = (policies as { ai_processing_mode?: AiProcessingMode }).ai_processing_mode
    ?? parsePolicyToMode(policies)
  const json = serializePolicyForDb(mode)
  try {
    db.prepare('UPDATE handshakes SET policy_selections = ? WHERE handshake_id = ?').run(json, handshakeId)
  } catch (e: any) {
    if (!e?.message?.includes('no such column')) throw e
  }
}

// ── Handshake key store (Phase 2, G6) ─────────────────────────────────────────
// Private key material lives in handshake_key_store, not in relationship rows.
// Readers overlay these values onto HandshakeRecord so every runtime consumer
// (signing, X25519 ECDH, ML-KEM decapsulation) keeps working unchanged.

export interface HandshakeKeyMaterial {
  local_private_key: string | null
  local_x25519_private_key_b64: string | null
  local_mlkem768_secret_key_b64: string | null
}

/**
 * Read key material for one handshake. Returns null when the store has no
 * row (or does not exist yet on a pre-v73 / mock DB — callers fall back to
 * the legacy row columns, which still carry keys exactly in that case).
 */
export function getHandshakeKeys(db: any, handshakeId: string): HandshakeKeyMaterial | null {
  try {
    const row = db.prepare(
      `SELECT local_private_key, local_x25519_private_key_b64, local_mlkem768_secret_key_b64
         FROM handshake_key_store WHERE handshake_id = ?`,
    ).get(handshakeId) as HandshakeKeyMaterial | undefined
    return row ?? null
  } catch {
    return null
  }
}

/**
 * Upsert key material. Value-preserving on partial updates: a null field
 * keeps the stored value (COALESCE) — keys are never silently erased through
 * a record update that lacks them.
 */
export function upsertHandshakeKeys(
  db: any,
  handshakeId: string,
  keys: Partial<HandshakeKeyMaterial>,
): void {
  const hasAny =
    keys.local_private_key != null ||
    keys.local_x25519_private_key_b64 != null ||
    keys.local_mlkem768_secret_key_b64 != null
  if (!hasAny) return
  try {
    db.prepare(
      `INSERT INTO handshake_key_store (
         handshake_id, local_private_key, local_x25519_private_key_b64, local_mlkem768_secret_key_b64,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(handshake_id) DO UPDATE SET
         local_private_key = COALESCE(excluded.local_private_key, handshake_key_store.local_private_key),
         local_x25519_private_key_b64 = COALESCE(excluded.local_x25519_private_key_b64, handshake_key_store.local_x25519_private_key_b64),
         local_mlkem768_secret_key_b64 = COALESCE(excluded.local_mlkem768_secret_key_b64, handshake_key_store.local_mlkem768_secret_key_b64),
         updated_at = datetime('now')`,
    ).run(
      handshakeId,
      keys.local_private_key ?? null,
      keys.local_x25519_private_key_b64 ?? null,
      keys.local_mlkem768_secret_key_b64 ?? null,
    )
  } catch (e: any) {
    // Pre-v73 / mock DBs without the table: keys remain on the row columns
    // (serializeHandshakeRecord nulls them only when the store write works,
    // see overlayKeysFromStore fallback). Surface anything else.
    if (!e?.message?.includes('no such table')) throw e
  }
}

/** Overlay key material from the store onto a deserialized record. */
function overlayKeysFromStore(db: any, record: HandshakeRecord): HandshakeRecord {
  const keys = getHandshakeKeys(db, record.handshake_id)
  if (!keys) return record
  return {
    ...record,
    local_private_key: keys.local_private_key ?? record.local_private_key ?? null,
    local_x25519_private_key_b64: keys.local_x25519_private_key_b64 ?? record.local_x25519_private_key_b64 ?? null,
    local_mlkem768_secret_key_b64: keys.local_mlkem768_secret_key_b64 ?? record.local_mlkem768_secret_key_b64 ?? null,
  }
}

/** Batch overlay for list reads — one key-store query per call. */
function overlayKeysFromStoreBatch(db: any, records: HandshakeRecord[]): HandshakeRecord[] {
  if (records.length === 0) return records
  let rows: Array<HandshakeKeyMaterial & { handshake_id: string }>
  try {
    rows = db.prepare(
      `SELECT handshake_id, local_private_key, local_x25519_private_key_b64, local_mlkem768_secret_key_b64
         FROM handshake_key_store`,
    ).all() as Array<HandshakeKeyMaterial & { handshake_id: string }>
  } catch {
    return records
  }
  if (rows.length === 0) return records
  const byId = new Map(rows.map((r) => [r.handshake_id, r]))
  return records.map((record) => {
    const keys = byId.get(record.handshake_id)
    if (!keys) return record
    return {
      ...record,
      local_private_key: keys.local_private_key ?? record.local_private_key ?? null,
      local_x25519_private_key_b64: keys.local_x25519_private_key_b64 ?? record.local_x25519_private_key_b64 ?? null,
      local_mlkem768_secret_key_b64: keys.local_mlkem768_secret_key_b64 ?? record.local_mlkem768_secret_key_b64 ?? null,
    }
  })
}

export function updateHandshakeSigningKeys(
  db: any,
  handshakeId: string,
  keys: { local_public_key: string; local_private_key: string },
): void {
  db.prepare(
    'UPDATE handshakes SET local_public_key = ?, local_private_key = ? WHERE handshake_id = ?',
  ).run(keys.local_public_key, hasKeyStore(db) ? null : keys.local_private_key, handshakeId)
  upsertHandshakeKeys(db, handshakeId, { local_private_key: keys.local_private_key })
}

/**
 * True when the dedicated key store exists on this DB handle (post-v73).
 * Checked via sqlite_master (positive evidence) rather than probing the
 * table itself: mock DBs used in tests return undefined instead of throwing
 * for unknown tables, which a probe-style check would misread as "store
 * present" and silently route keys into a void.
 */
function hasKeyStore(db: any): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'handshake_key_store'")
      .get()
    return !!row
  } catch {
    return false
  }
}

export function updateHandshakeCounterpartyKey(
  db: any,
  handshakeId: string,
  counterparty_public_key: string,
): void {
  // Protocol: explicit counterparty set/replace (unit tests, harness repair, rare manual key repair).
  // Intentionally not guarded by warnIfCounterpartyKeySuspiciousOverwrite — replacing a stored
  // value is the purpose of this entry point.
  const prev = getHandshakeRecord(db, handshakeId)
  logHandshakeKeyBinding({
    source_function: 'updateHandshakeCounterpartyKey',
    handshake_id: handshakeId,
    local_role: prev?.local_role,
    old_counterparty: prev?.counterparty_public_key,
    new_counterparty: counterparty_public_key,
    record: prev,
  })
  db.prepare(
    'UPDATE handshakes SET counterparty_public_key = ? WHERE handshake_id = ?',
  ).run(counterparty_public_key, handshakeId)
}

export function insertHandshakeRecord(db: any, record: HandshakeRecord, formation?: FormationMeta): void {
  logHandshakeKeyBinding({
    source_function: 'insertHandshakeRecord',
    handshake_id: record.handshake_id,
    local_role: record.local_role,
    capsule_type: null,
    old_counterparty: null,
    new_counterparty: record.counterparty_public_key,
    record,
  })
  const finalized = finalizeInternalHandshakePersistence(record)
  const s = serializeHandshakeRecord(finalized)
  // Phase 2 (G6): private key material goes to handshake_key_store, never to
  // relationship rows. Pre-v73 handles (no store) keep the legacy row write.
  if (hasKeyStore(db)) {
    upsertHandshakeKeys(db, finalized.handshake_id, {
      local_private_key: finalized.local_private_key ?? null,
      local_x25519_private_key_b64: finalized.local_x25519_private_key_b64 ?? null,
      local_mlkem768_secret_key_b64: finalized.local_mlkem768_secret_key_b64 ?? null,
    })
    s.local_private_key = null
    s.local_x25519_private_key_b64 = null
    s.local_mlkem768_secret_key_b64 = null
  }
  db.prepare(`INSERT INTO handshakes (
    handshake_id, relationship_id, state, initiator_json, acceptor_json,
    local_role, sharing_mode, reciprocal_allowed,
    tier_snapshot_json, current_tier_signals_json,
    last_seq_sent, last_seq_received, last_capsule_hash_sent, last_capsule_hash_received,
    effective_policy_json, external_processing,
    created_at, activated_at, expires_at, revoked_at, revocation_source,
    initiator_wrdesk_policy_hash, initiator_wrdesk_policy_version,
    acceptor_wrdesk_policy_hash, acceptor_wrdesk_policy_version,
    initiator_context_commitment, acceptor_context_commitment, p2p_endpoint, local_p2p_auth_token, counterparty_p2p_token,
    local_public_key, local_private_key, counterparty_public_key, receiver_email,
    peer_x25519_public_key_b64, peer_mlkem768_public_key_b64,
    local_x25519_private_key_b64, local_x25519_public_key_b64,     local_mlkem768_secret_key_b64, local_mlkem768_public_key_b64,
    handshake_type, initiator_device_name, acceptor_device_name, initiator_device_role, acceptor_device_role,
    initiator_coordination_device_id, acceptor_coordination_device_id,
    internal_peer_device_id, internal_peer_device_role, internal_peer_computer_name,
    internal_routing_key, internal_coordination_identity_complete, internal_coordination_repair_needed,
    topology_pairing_kind
  ) VALUES (
    @handshake_id, @relationship_id, @state, @initiator_json, @acceptor_json,
    @local_role, @sharing_mode, @reciprocal_allowed,
    @tier_snapshot_json, @current_tier_signals_json,
    @last_seq_sent, @last_seq_received, @last_capsule_hash_sent, @last_capsule_hash_received,
    @effective_policy_json, @external_processing,
    @created_at, @activated_at, @expires_at, @revoked_at, @revocation_source,
    @initiator_wrdesk_policy_hash, @initiator_wrdesk_policy_version,
    @acceptor_wrdesk_policy_hash, @acceptor_wrdesk_policy_version,
    @initiator_context_commitment, @acceptor_context_commitment, @p2p_endpoint, @local_p2p_auth_token, @counterparty_p2p_token,
    @local_public_key, @local_private_key, @counterparty_public_key, @receiver_email,
    @peer_x25519_public_key_b64, @peer_mlkem768_public_key_b64,
    @local_x25519_private_key_b64, @local_x25519_public_key_b64,     @local_mlkem768_secret_key_b64, @local_mlkem768_public_key_b64,
    @handshake_type, @initiator_device_name, @acceptor_device_name, @initiator_device_role, @acceptor_device_role,
    @initiator_coordination_device_id, @acceptor_coordination_device_id,
    @internal_peer_device_id, @internal_peer_device_role, @internal_peer_computer_name,
    @internal_routing_key, @internal_coordination_identity_complete, @internal_coordination_repair_needed,
    @topology_pairing_kind
  )`).run(s)
  // Phase 3 (G1–G3): transition adapter — dual-write core + runtime rows when
  // the split store exists on this handle. The legacy row above remains the
  // read authority during the transition window. Phase 4: formations through
  // the one pipeline pass FormationMeta so the core carries the real profile,
  // ingress_path, and capture provenance [IX.3.1 rule 5].
  adaptRecordToCoreStore(db, finalized, formation ? { formation } : undefined)
  // Phase 5: a consented formation is PoAC-class evidence [IX.19.1] and
  // creates the relationship's initial inbound DELIVERY grant behind the
  // same consent event (E2 — the receiver-side filter consumes it).
  if (formation) {
    appendEvidenceBestEffort({
      chainId: finalized.handshake_id,
      recordType: 'poac',
      payload: poacFormationPayload({
        handshake_id: finalized.handshake_id,
        profile_id: formation.profile_id,
        consent_id: formation.consent_id,
        capture_method: formation.capture_method,
        ingress_path: formation.ingress_path,
      }),
    })
    try {
      createGrant(db, {
        handshakeId: finalized.handshake_id,
        grantType: 'delivery',
        direction: 'inbound',
        scopes: finalized.effective_policy?.allowedScopes ?? [],
        consentId: formation.consent_id,
      })
    } catch (e) {
      console.warn(`[GRANTS] initial delivery grant failed handshake=${finalized.handshake_id}: ${(e as Error)?.message}`)
    }
  }
}

export function updateHandshakeRecord(db: any, record: HandshakeRecord): void {
  const prev = getHandshakeRecord(db, record.handshake_id)
  warnIfCounterpartyKeySuspiciousOverwrite(
    record.handshake_id,
    'updateHandshakeRecord',
    prev?.counterparty_public_key,
    record.counterparty_public_key,
  )
  logHandshakeKeyBinding({
    source_function: 'updateHandshakeRecord',
    handshake_id: record.handshake_id,
    local_role: record.local_role,
    capsule_type: null,
    old_counterparty: prev?.counterparty_public_key,
    new_counterparty: record.counterparty_public_key,
    record: prev,
  })
  const finalizedForUpdate = finalizeInternalHandshakePersistence(record)
  const s = serializeHandshakeRecord(finalizedForUpdate)
  // Phase 2 (G6): see insertHandshakeRecord — keys divert to the key store.
  if (hasKeyStore(db)) {
    upsertHandshakeKeys(db, finalizedForUpdate.handshake_id, {
      local_private_key: finalizedForUpdate.local_private_key ?? null,
      local_x25519_private_key_b64: finalizedForUpdate.local_x25519_private_key_b64 ?? null,
      local_mlkem768_secret_key_b64: finalizedForUpdate.local_mlkem768_secret_key_b64 ?? null,
    })
    s.local_private_key = null
    s.local_x25519_private_key_b64 = null
    s.local_mlkem768_secret_key_b64 = null
  }
  db.prepare(`UPDATE handshakes SET
    relationship_id = @relationship_id, state = @state,
    initiator_json = @initiator_json, acceptor_json = @acceptor_json,
    local_role = @local_role, sharing_mode = @sharing_mode, reciprocal_allowed = @reciprocal_allowed,
    tier_snapshot_json = @tier_snapshot_json, current_tier_signals_json = @current_tier_signals_json,
    last_seq_sent = @last_seq_sent, last_seq_received = @last_seq_received,
    last_capsule_hash_sent = @last_capsule_hash_sent, last_capsule_hash_received = @last_capsule_hash_received,
    effective_policy_json = @effective_policy_json, external_processing = @external_processing,
    created_at = @created_at, activated_at = @activated_at, expires_at = @expires_at,
    revoked_at = @revoked_at, revocation_source = @revocation_source,
    initiator_wrdesk_policy_hash = @initiator_wrdesk_policy_hash,
    initiator_wrdesk_policy_version = @initiator_wrdesk_policy_version,
    acceptor_wrdesk_policy_hash = @acceptor_wrdesk_policy_hash,
    acceptor_wrdesk_policy_version = @acceptor_wrdesk_policy_version,
    initiator_context_commitment = @initiator_context_commitment,
    acceptor_context_commitment = @acceptor_context_commitment,
    p2p_endpoint = @p2p_endpoint,
    local_p2p_auth_token = @local_p2p_auth_token,
    counterparty_p2p_token = @counterparty_p2p_token,
    local_public_key = @local_public_key,
    local_private_key = @local_private_key,
    counterparty_public_key = @counterparty_public_key,
    receiver_email = @receiver_email,
    peer_x25519_public_key_b64 = @peer_x25519_public_key_b64,
    peer_mlkem768_public_key_b64 = @peer_mlkem768_public_key_b64,
    local_x25519_private_key_b64 = @local_x25519_private_key_b64,
    local_x25519_public_key_b64 = @local_x25519_public_key_b64,
    local_mlkem768_secret_key_b64 = @local_mlkem768_secret_key_b64,
    local_mlkem768_public_key_b64 = @local_mlkem768_public_key_b64,
    handshake_type = @handshake_type,
    initiator_device_name = @initiator_device_name,
    acceptor_device_name = @acceptor_device_name,
    initiator_device_role = @initiator_device_role,
    acceptor_device_role = @acceptor_device_role,
    initiator_coordination_device_id = @initiator_coordination_device_id,
    acceptor_coordination_device_id = @acceptor_coordination_device_id,
    internal_peer_device_id = @internal_peer_device_id,
    internal_peer_device_role = @internal_peer_device_role,
    internal_peer_computer_name = @internal_peer_computer_name,
    internal_routing_key = @internal_routing_key,
    internal_coordination_identity_complete = @internal_coordination_identity_complete,
    internal_coordination_repair_needed = @internal_coordination_repair_needed,
    topology_pairing_kind = @topology_pairing_kind
  WHERE handshake_id = @handshake_id`).run(s)
  // Phase 3 (G1–G3): mirror mutable state into wr_handshake_runtime (the core
  // row is append-only and untouched by updates — hash stability, T2).
  adaptRecordToCoreStore(db, finalizedForUpdate)
}

/** Prompt 0: persist inferred/co-located topology marker on an internal Host↔Sandbox row. */
export function updateHandshakeTopologyPairingKind(
  db: any,
  handshakeId: string,
  kind: 'local_inner_vm' | 'remote_dedicated',
): void {
  const hid = typeof handshakeId === 'string' ? handshakeId.trim() : ''
  if (!db || !hid) return
  db.prepare(`UPDATE handshakes SET topology_pairing_kind = ? WHERE handshake_id = ?`).run(kind, hid)
}

export function getHandshakeRecord(db: any, handshakeId: string): HandshakeRecord | null {
  const row = db.prepare('SELECT * FROM handshakes WHERE handshake_id = ?').get(handshakeId) as any
  return row ? overlayKeysFromStore(db, deserializeHandshakeRecord(row)) : null
}

/** Resolve handshake_id when the caller presents the peer's Bearer (matches our stored counterparty_p2p_token). */
export function getHandshakeIdByCounterpartyP2PToken(db: any, bearerToken: string): string | null {
  if (!db || !bearerToken?.trim()) return null
  try {
    const row = db
      .prepare(
        `SELECT handshake_id FROM handshakes WHERE counterparty_p2p_token = ? LIMIT 1`,
      )
      .get(bearerToken.trim()) as { handshake_id?: string } | undefined
    const id = row?.handshake_id?.trim()
    return id || null
  } catch {
    return null
  }
}

/**
 * True when an internal handshake is active enough that the relay WebSocket must register
 * with a non-empty canonical device id (instance id) — not the legacy default connection.
 */
export function needsCanonicalRelayDeviceIdForCoordination(db: any): boolean {
  if (!db) return false
  try {
    const row = db
      .prepare(
        `SELECT 1 AS ok FROM handshakes
         WHERE handshake_type = 'internal' AND state IN ('ACCEPTED', 'ACTIVE')
         LIMIT 1`,
      )
      .get() as { ok: number } | undefined
    return Boolean(row)
  } catch {
    return false
  }
}

/**
 * BEAP package blobs (if any) for a handshake — used by the offline
 * `counterpartyRepair` dev tool to recover a wire `sender_public_key` when the row
 * is poisoned. Read-only; does not touch verification.
 *
 * Phase B, PR B-4: queries `inbox_messages.beap_package_json` now that
 * `p2p_pending_beap` has been dropped in schema v66.  Retains the old
 * `p2p_pending_beap` fallback for databases that haven't yet run v66.
 */
export function getP2pPendingPackageJsonsForHandshake(db: any, handshakeId: string): string[] {
  try {
    // Primary path: sealed inbox rows written by processBeapPackageInline (B-4+).
    const inboxRows = db.prepare(
      `SELECT beap_package_json AS j FROM inbox_messages
       WHERE handshake_id = ? AND beap_package_json IS NOT NULL
         AND trim(coalesce(beap_package_json,'')) != ''`,
    ).all(handshakeId) as Array<{ j: string }>
    if (inboxRows.length > 0) return inboxRows.map((r) => r.j)
  } catch {
    /* fall through to legacy path */
  }
  try {
    // Legacy fallback: pre-v66 DBs that still have the staging table.
    const tableExists = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='p2p_pending_beap'`
    ).get()
    if (!tableExists) return []
    const cols = getColumnNames(db, 'p2p_pending_beap')
    if (!cols.has('package_json') && !cols.has('raw_package')) return []
    const col = cols.has('package_json') ? 'package_json' : 'raw_package'
    const rows = db.prepare(
      `SELECT ${col} AS j FROM p2p_pending_beap WHERE handshake_id = ? AND trim(coalesce(${col},'')) != ''`,
    ).all(handshakeId) as Array<{ j: string }>
    return rows.map((r) => r.j)
  } catch {
    return []
  }
}

/** Recompute `internal_routing_key` / `internal_coordination_identity_complete` after raw SQL updates. */
export function refreshInternalHandshakePersistenceFlags(db: any, handshakeId: string): void {
  const r = getHandshakeRecord(db, handshakeId)
  if (!r) return
  updateHandshakeRecord(db, r)
}

/**
 * List persisted handshake rows (no account filter). The IPC `handshake.list` handler
 * applies `filterHandshakeRecordsForCurrentSession` so only the logged-in principal sees rows.
 */
export function listHandshakeRecords(
  db: any,
  filter?: { state?: HandshakeState; relationship_id?: string; same_principal?: boolean },
): HandshakeRecord[] {
  let sql = 'SELECT * FROM handshakes WHERE 1=1'
  const params: any[] = []

  if (filter?.state) {
    sql += ' AND state = ?'
    params.push(filter.state)
  }
  if (filter?.relationship_id) {
    sql += ' AND relationship_id = ?'
    params.push(filter.relationship_id)
  }
  // Profile-derived same_principal filter maps to the frozen legacy column
  // at this single persistence boundary (Phase 4, Q9).
  if (filter?.same_principal === true) {
    sql += " AND handshake_type = 'internal'"
  } else if (filter?.same_principal === false) {
    sql += " AND (handshake_type IS NULL OR handshake_type != 'internal')"
  }

  sql += ' ORDER BY created_at DESC'
  const rows = db.prepare(sql).all(...params) as any[]
  return overlayKeysFromStoreBatch(db, rows.map(deserializeHandshakeRecord))
}

export function getExistingHandshakesForLookup(db: any): HandshakeRecord[] {
  const rows = db.prepare(
    "SELECT * FROM handshakes WHERE state IN ('PENDING_ACCEPT','ACCEPTED','ACTIVE')"
  ).all() as any[]
  return overlayKeysFromStoreBatch(db, rows.map(deserializeHandshakeRecord))
}

// ── Seen Capsule Hashes ──

export function getSeenCapsuleHashes(db: any, handshakeId: string): Set<string> {
  const rows = db.prepare(
    'SELECT capsule_hash FROM seen_capsule_hashes WHERE handshake_id = ?'
  ).all(handshakeId) as Array<{ capsule_hash: string }>
  return new Set(rows.map(r => `${handshakeId}:${r.capsule_hash}`))
}

export function insertSeenCapsuleHash(db: any, handshakeId: string, capsuleHash: string): void {
  db.prepare(
    'INSERT OR IGNORE INTO seen_capsule_hashes (handshake_id, capsule_hash, seen_at) VALUES (?, ?, ?)'
  ).run(handshakeId, capsuleHash, new Date().toISOString())
}

// ── Context Block Versions ──

export function getContextBlockVersions(
  db: any,
  handshakeId: string,
): Map<string, number> {
  const rows = db.prepare(
    `SELECT cbv.sender_wrdesk_user_id, cbv.block_id, cbv.last_version
     FROM context_block_versions cbv
     INNER JOIN context_blocks cb ON cb.sender_wrdesk_user_id = cbv.sender_wrdesk_user_id
       AND cb.block_id = cbv.block_id
     WHERE cb.handshake_id = ?`
  ).all(handshakeId) as Array<{ sender_wrdesk_user_id: string; block_id: string; last_version: number }>

  const map = new Map<string, number>()
  for (const r of rows) {
    map.set(`${r.sender_wrdesk_user_id}:${r.block_id}`, r.last_version)
  }
  return map
}

export function upsertContextBlockVersion(
  db: any,
  senderUserId: string,
  blockId: string,
  version: number,
): void {
  db.prepare(
    `INSERT INTO context_block_versions (sender_wrdesk_user_id, block_id, last_version)
     VALUES (?, ?, ?)
     ON CONFLICT(sender_wrdesk_user_id, block_id) DO UPDATE SET last_version = excluded.last_version`
  ).run(senderUserId, blockId, version)
}

// ── Audit Log ──

export function insertAuditLogEntry(db: any, entry: AuditLogEntry): void {
  db.prepare(
    `INSERT INTO audit_log (timestamp, action, handshake_id, capsule_type, reason_code, failed_step, pipeline_duration_ms, actor_wrdesk_user_id, metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    entry.timestamp,
    entry.action,
    entry.handshake_id ?? null,
    entry.capsule_type ?? null,
    entry.reason_code,
    entry.failed_step ?? null,
    entry.pipeline_duration_ms ?? null,
    entry.actor_wrdesk_user_id ?? null,
    entry.metadata ? JSON.stringify(entry.metadata) : null,
  )
}

// ── P2P Pending BEAP (deprecated — table dropped in schema v66, PR B-4) ──
// All callers migrated to processBeapPackageInline (validate-before-write).
// These functions are retained as no-ops for build compatibility until
// all import sites are removed.

/** @deprecated Phase B PR B-4 — use processBeapPackageInline instead. No-op on v66+ DBs. */
export function insertPendingP2PBeap(db: any, handshakeId: string, packageJson: string): void {
  // Guard: table was dropped in schema v66 — silently no-op if absent.
  try {
    const tableRow = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='p2p_pending_beap'`).get()
    if (!tableRow) return
  } catch { return }
  const now = new Date().toISOString()
  const cols = getColumnNames(db, 'p2p_pending_beap')
  const columns: string[] = []
  const values: (string | number)[] = []
  const filled = new Set<string>()

  const pushCol = (name: string, value: string | number) => {
    columns.push(name)
    values.push(value)
    filled.add(name)
  }

  if (cols.has('handshake_id')) pushCol('handshake_id', handshakeId)
  if (cols.has('package_json')) pushCol('package_json', packageJson)
  if (cols.has('raw_package')) pushCol('raw_package', packageJson)
  if (cols.has('created_at')) pushCol('created_at', now)
  if (cols.has('received_at')) pushCol('received_at', now)

  if (!cols.has('package_json') && !cols.has('raw_package')) {
    throw new Error('p2p_pending_beap: no package_json or raw_package column')
  }

  // Legacy / drift: NOT NULL columns without DEFAULT must receive a value
  try {
    const pragmaRows = db.prepare(`PRAGMA table_info(p2p_pending_beap)`).all() as Array<{
      name: string
      type: string
      notnull: number
      dflt_value: string | null
      pk: number
    }>
    for (const row of pragmaRows) {
      if (row.pk === 1) continue
      if (filled.has(row.name)) continue
      if (row.notnull !== 1) continue
      if (row.dflt_value !== null) continue
      const t = (row.type || '').toUpperCase()
      const n = row.name.toLowerCase()
      let v: string | number
      if (t.includes('INT') || t === 'INTEGER' || t === 'REAL') {
        v = 0
      } else if (
        /_at$/.test(n) ||
        n.includes('timestamp') ||
        n.includes('date') ||
        (n.includes('time') && /(^|_)(created|updated|received|sent|processed)/.test(n))
      ) {
        v = now
      } else {
        v = ''
      }
      pushCol(row.name, v)
    }
  } catch {
    /* non-fatal — explicit mapping above is the common path */
  }

  if (columns.length === 0) {
    throw new Error('p2p_pending_beap: no insertable columns')
  }
  console.log('[P2P-RECV] insertPendingP2PBeap columns:', columns.join(', '))
  db.prepare(
    `INSERT INTO p2p_pending_beap (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
  ).run(...values)
}

export interface PendingP2PBeapEntry {
  id: number
  handshake_id: string
  package_json: string
  created_at: string
}

export function getPendingP2PBeapMessages(db: any): PendingP2PBeapEntry[] {
  if (!db) return []
  try {
    const cols = getColumnNames(db, 'p2p_pending_beap')
    const pkgExpr =
      cols.has('raw_package') && cols.has('package_json')
        ? 'COALESCE(package_json, raw_package)'
        : cols.has('raw_package')
          ? 'raw_package'
          : 'package_json'
    const rows = db
      .prepare(
        `SELECT id, handshake_id, ${pkgExpr} AS package_json, created_at FROM p2p_pending_beap WHERE processed = 0 ORDER BY created_at ASC`,
      )
      .all() as Array<{ id: number; handshake_id: string; package_json: string; created_at: string }>
    return rows.map(r => ({
      id: r.id,
      handshake_id: r.handshake_id,
      package_json: r.package_json,
      created_at: r.created_at,
    }))
  } catch {
    return []
  }
}

export function markP2PPendingBeapProcessed(db: any, id: number): void {
  if (!db) return
  try {
    db.prepare('UPDATE p2p_pending_beap SET processed = 1 WHERE id = ?').run(id)
  } catch { /* non-fatal */ }
}

export function deletePendingP2PBeap(db: any, id: number): void {
  if (!db) return
  try {
    db.prepare('DELETE FROM p2p_pending_beap WHERE id = ?').run(id)
  } catch { /* non-fatal */ }
}

// plain_email_inbox helpers removed — Phase B, PR B-3.1 (Gap 2 closure).
// The plain_email_inbox table was dropped in schema v65 (PR B-3).
// insertPendingPlainEmail / getPendingPlainEmails / markPlainEmailProcessed
// are dead code; their callers (beapSync.ts, ipc.ts, syncOrchestrator.ts)
// have been updated to remove the calls.  Plain emails are now written
// inline by detectAndRouteMessage (messageRouter.ts) via the sealed-storage
// gate, not via the staging table.

// ── Expiry Helpers ──

/**
 * Legacy no-ops: handshakes are no longer transitioned to EXPIRED based on `expires_at`.
 * Trust remains until explicit revocation (or future compromise detection).
 */
export function expirePendingHandshakes(_db: any, _now: Date): number {
  return 0
}

/** @see {@link expirePendingHandshakes} */
export function expireActiveHandshakes(_db: any, _now: Date): number {
  return 0
}

export function softDeleteExpiredBlocks(db: any, now: Date): number {
  const result = db.prepare(
    `DELETE FROM context_blocks WHERE valid_until IS NOT NULL AND valid_until < ?`
  ).run(now.toISOString())
  return result.changes
}

export function markContextBlocksInactiveByHandshake(db: any, handshakeId: string): number {
  let changes = 0
  try {
    const result = db.prepare(
      `UPDATE context_blocks SET active = 0 WHERE handshake_id = ? AND active = 1`
    ).run(handshakeId)
    changes = result.changes
  } catch {
    const result = db.prepare(
      `UPDATE context_blocks SET embedding_status = 'failed'
       WHERE handshake_id = ? AND embedding_status != 'failed'`
    ).run(handshakeId)
    changes = result.changes
  }
  if (changes > 0) {
    try {
      const { invalidateByHandshake } = require('./queryCache') as typeof import('./queryCache')
      invalidateByHandshake(db, handshakeId)
    } catch { /* cache may not exist */ }
  }
  return changes
}

export function deleteBlocksByHandshake(db: any, handshakeId: string): number {
  const result = db.prepare(
    'DELETE FROM context_blocks WHERE handshake_id = ?'
  ).run(handshakeId)
  if (result.changes > 0) {
    try {
      const { invalidateByHandshake } = require('./queryCache') as typeof import('./queryCache')
      invalidateByHandshake(db, handshakeId)
    } catch { /* cache may not exist */ }
  }
  return result.changes
}

export function deleteEmbeddingsByHandshake(db: any, handshakeId: string): number {
  const result = db.prepare(
    `DELETE FROM context_embeddings WHERE (sender_wrdesk_user_id, block_id, block_hash) IN (
      SELECT sender_wrdesk_user_id, block_id, block_hash FROM context_blocks WHERE handshake_id = ?
    )`
  ).run(handshakeId)
  return result.changes
}

/**
 * Permanently delete a handshake and all related data.
 * Allowed for: REVOKED, EXPIRED, or PENDING_ACCEPT when local_role is initiator (cancel request).
 */
export function deleteHandshakeRecord(db: any, handshakeId: string): { success: boolean; error?: string } {
  const record = getHandshakeRecord(db, handshakeId)
  if (!record) return { success: false, error: 'Handshake not found' }
  const canDelete =
    record.state === 'REVOKED' ||
    record.state === 'EXPIRED' ||
    (record.state === 'PENDING_ACCEPT' && record.local_role === 'initiator')
  if (!canDelete) {
    return { success: false, error: 'Only revoked, expired, or your own pending requests can be deleted' }
  }
  try {
    deleteEmbeddingsByHandshake(db, handshakeId)
    deleteBlocksByHandshake(db, handshakeId)
    db.prepare('DELETE FROM context_store WHERE handshake_id = ?').run(handshakeId)
    db.prepare('DELETE FROM seen_capsule_hashes WHERE handshake_id = ?').run(handshakeId)
    db.prepare('DELETE FROM outbound_capsule_queue WHERE handshake_id = ?').run(handshakeId)
    // Phase 5 (H1 hygiene): audit rows are NEVER deleted with the relationship
    // — the old audit_log is frozen for forensics, and the Tier-L evidence
    // chain (wr_evidence_chain, append-only by trigger) survives regardless.
    // Pre-existing purge losses from the old behavior are unrecoverable.
    db.prepare('DELETE FROM handshakes WHERE handshake_id = ?').run(handshakeId)
    // Private keys (legacy and hybrid) go with the relationship.
    deleteHandshakeKeys(db, handshakeId)
    // Phase 3: the runtime mirror goes with the row; the core record is
    // append-only history and survives (store triggers abort DELETE anyway).
    deleteRuntimeRow(db, handshakeId)
    return { success: true }
  } catch (err: any) {
    return { success: false, error: err?.message ?? 'Delete failed' }
  }
}

// ── Context Store (3-phase content delivery) ──

export interface ContextStoreEntry {
  block_id: string
  block_hash: string
  handshake_id: string
  relationship_id: string
  scope_id: string | null
  publisher_id: string
  type: string
  content: string | null
  status: 'pending' | 'pending_delivery' | 'delivered' | 'received'
  valid_until: string | null
  ingested_at: string | null
  superseded: number
  governance_json?: string | null
}

export function insertContextStoreEntry(db: any, entry: ContextStoreEntry): void {
  db.prepare(`INSERT OR IGNORE INTO context_store
    (block_id, block_hash, handshake_id, relationship_id, scope_id,
     publisher_id, type, content, status, valid_until, ingested_at, superseded, governance_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    entry.block_id, entry.block_hash, entry.handshake_id, entry.relationship_id,
    entry.scope_id, entry.publisher_id, entry.type,
    entry.content, entry.status, entry.valid_until, entry.ingested_at,
    entry.superseded, entry.governance_json ?? null,
  )
}

export function updateContextStoreGovernance(
  db: any,
  handshakeId: string,
  blockId: string,
  blockHash: string,
  governanceJson: string,
): void {
  db.prepare(
    `UPDATE context_store SET governance_json = ? WHERE handshake_id = ? AND block_id = ? AND block_hash = ?`
  ).run(governanceJson, handshakeId, blockId, blockHash)
}

export function updateContextBlockGovernance(
  db: any,
  senderUserId: string,
  blockId: string,
  blockHash: string,
  governanceJson: string,
): void {
  db.prepare(
    `UPDATE context_blocks SET governance_json = ? WHERE sender_wrdesk_user_id = ? AND block_id = ? AND block_hash = ?`
  ).run(governanceJson, senderUserId, blockId, blockHash)
}

export function getContextStoreByHandshake(
  db: any,
  handshakeId: string,
  status?: string,
): ContextStoreEntry[] {
  let sql = 'SELECT * FROM context_store WHERE handshake_id = ?'
  const params: any[] = [handshakeId]
  if (status) {
    sql += ' AND status = ?'
    params.push(status)
  }
  return db.prepare(sql).all(...params) as ContextStoreEntry[]
}

export function updateContextStoreStatus(
  db: any,
  blockId: string,
  handshakeId: string,
  newStatus: string,
  content?: string | null,
): void {
  if (content !== undefined) {
    db.prepare(
      `UPDATE context_store SET status = ?, content = ?, ingested_at = ?
       WHERE block_id = ? AND handshake_id = ?`
    ).run(newStatus, content, new Date().toISOString(), blockId, handshakeId)
  } else {
    db.prepare(
      `UPDATE context_store SET status = ? WHERE block_id = ? AND handshake_id = ?`
    ).run(newStatus, blockId, handshakeId)
  }
}

export function updateContextStoreStatusBulk(
  db: any,
  handshakeId: string,
  fromStatus: string,
  toStatus: string,
): number {
  const result = db.prepare(
    `UPDATE context_store SET status = ? WHERE handshake_id = ? AND status = ?`
  ).run(toStatus, handshakeId, fromStatus)
  return result.changes
}


// ── Post-migration backfill: v63_migrate_depackaged_json_to_canonical ────────────────────────────

// migrateDepackagedJsonToCanonical removed in PR 5.3/8 � no production customers;
// every database is post-canonical. The v63 migration DDL (ALTER TABLE) remains.
