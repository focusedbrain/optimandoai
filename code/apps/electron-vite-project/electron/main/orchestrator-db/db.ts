/**
 * Orchestrator database management with encrypted SQLite (db/sqlite.ts: SQLCipher v4 scheme,
 * raw 256-bit key).
 *
 * DEK is a random 32-byte key generated on first open, wrapped with electron.safeStorage
 * (OS keychain / DPAPI / Keychain; Linux basic_text refused) and persisted to
 * `orchestrator.key` alongside the database file. The same DEK keys wrc-security.db.
 *
 * There is no legacy key and no rekey migration: a plain SQLite file from before encryption
 * was real is set aside, and so is an encrypted file whose key file is gone.
 */

import { join } from 'path'
import { existsSync, mkdirSync } from 'fs'
import { homedir } from 'os'
import { EncryptedDbError, openEncrypted, setAsideDb } from '../db/sqlite'
import { SecureStorageUnavailableError, createWrappedKey, loadWrappedKey } from '../db/wrappedKey'

// ── Path helpers ──────────────────────────────────────────────────────────────

function getElectronDataDir(): string {
  const dir = join(homedir(), '.opengiraffe', 'electron-data')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

export function getOrchestratorDBPath(): string {
  return join(getElectronDataDir(), 'orchestrator.db')
}

export function getOrchestratorKeyPath(): string {
  return join(getElectronDataDir(), 'orchestrator.key')
}

export function orchestratorDBExists(): boolean {
  return existsSync(getOrchestratorDBPath())
}

// ── DEK management via safeStorage ───────────────────────────────────────────

/**
 * Thrown when OS secure storage cannot protect the key. Callers must fail closed — do NOT fall
 * back to a plaintext key.
 */
export class OrchestratorSecureStorageUnavailableError extends Error {
  readonly code = 'ORCHESTRATOR_SECURE_STORAGE_UNAVAILABLE' as const
  constructor(detail?: string) {
    super(
      'OS secure storage (safeStorage) is not available. ' +
      'Cannot safely open the orchestrator database.' + (detail ? ` (${detail})` : ''),
    )
    this.name = 'OrchestratorSecureStorageUnavailableError'
  }
}

/**
 * The orchestrator DEK (also keys wrc-security.db). Created on first use. An existing DB without
 * a key file can never be opened again, so it is set aside before a new key is made.
 */
export function getOrchestratorDbKey(): Buffer {
  try {
    const existing = loadWrappedKey(getOrchestratorKeyPath())
    if (existing) return existing
    const dbPath = getOrchestratorDBPath()
    if (existsSync(dbPath)) setAsideDb(dbPath, 'nokey')
    const key = createWrappedKey(getOrchestratorKeyPath())
    console.log('[ORCHESTRATOR DB] Generated and persisted new safeStorage-wrapped DEK')
    return key
  } catch (e: any) {
    if (e instanceof SecureStorageUnavailableError) throw new OrchestratorSecureStorageUnavailableError(e.message)
    throw e
  }
}

function openWithKey(dek: Buffer): any {
  const dbPath = getOrchestratorDBPath()
  try {
    return openEncrypted(dbPath, dek)
  } catch (e: any) {
    if (e instanceof EncryptedDbError && e.code === 'PLAINTEXT_FILE') {
      setAsideDb(dbPath, 'plaintext')
      const db = openEncrypted(dbPath, dek)
      createSchema(db)
      return db
    }
    throw e
  }
}

// ── Public open/create functions ──────────────────────────────────────────────

/**
 * Create a new encrypted orchestrator database with a safeStorage-backed DEK.
 */
export async function createOrchestratorDB(): Promise<any> {
  const dek = getOrchestratorDbKey()
  try {
    const db = openWithKey(dek)
    createSchema(db)
    console.log('[ORCHESTRATOR DB] Created new encrypted database at:', getOrchestratorDBPath())
    return db
  } catch (error: any) {
    console.error('[ORCHESTRATOR DB] Failed to create database:', error?.message)
    throw new Error(`Failed to create orchestrator database: ${error?.message || error}`)
  }
}

/**
 * Open an existing orchestrator database. A wrong key fails closed (the file is kept).
 */
export async function openOrchestratorDB(): Promise<any> {
  const dbPath = getOrchestratorDBPath()
  if (!existsSync(dbPath)) {
    throw new Error('Orchestrator database does not exist')
  }
  const dek = getOrchestratorDbKey()
  if (!existsSync(dbPath)) {
    // The DB had no key file and was set aside: start a new one.
    return createOrchestratorDB()
  }
  try {
    const db = openWithKey(dek)
    migrateSchema(db)
    console.log('[ORCHESTRATOR DB] Opened encrypted database')
    return db
  } catch (error: any) {
    console.error('[ORCHESTRATOR DB] Failed to open database:', error?.message)
    throw error
  }
}

/**
 * Close database
 */
export function closeOrchestratorDB(db: any): void {
  if (db) {
    db.close()
    console.log('[ORCHESTRATOR DB] Closed database')
  }
}

// ── Schema ────────────────────────────────────────────────────────────────────

/**
 * Create the full database schema (called on new DB creation).
 */
function createSchema(db: any): void {
  try {
    console.log('[ORCHESTRATOR DB] Creating schema...')

    db.prepare(`
      CREATE TABLE IF NOT EXISTS orchestrator_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `).run()

    db.prepare(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        config_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        tags TEXT
      )
    `).run()

    db.prepare(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `).run()

    db.prepare(`
      CREATE TABLE IF NOT EXISTS ui_state (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `).run()

    db.prepare(`
      CREATE TABLE IF NOT EXISTS templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        data_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `).run()

    db.prepare(`
      CREATE TABLE IF NOT EXISTS device_keys (
        key_id TEXT PRIMARY KEY,
        algorithm TEXT NOT NULL,
        public_key_b64 TEXT NOT NULL,
        private_key_enc BLOB NOT NULL,
        enc_nonce BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        migrated_from TEXT
      )
    `).run()

    db.prepare('CREATE INDEX IF NOT EXISTS idx_sessions_name ON sessions(name)').run()
    db.prepare('CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at)').run()
    db.prepare('CREATE INDEX IF NOT EXISTS idx_templates_type ON templates(type)').run()

    const now = Date.now()
    db.prepare('INSERT OR REPLACE INTO orchestrator_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      'schema_version', '2.0.0', now,
    )
    db.prepare('INSERT OR REPLACE INTO orchestrator_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      'created_at', now.toString(), now,
    )

    const expectedTables = ['orchestrator_meta', 'sessions', 'settings', 'ui_state', 'templates', 'device_keys']
    for (const tableName of expectedTables) {
      db.prepare(`SELECT count(*) as count FROM ${tableName}`).get()
    }

    console.log('[ORCHESTRATOR DB] Schema created successfully')
  } catch (error: any) {
    console.error('[ORCHESTRATOR DB] Failed to create schema:', error)
    throw new Error(`Database schema creation failed: ${error?.message || error}`)
  }
}

/**
 * Apply pending schema migrations on existing databases (idempotent).
 */
function migrateSchema(db: any): void {
  // Migration v2: add device_keys table if absent (for DBs created before v2.0.0)
  try {
    db.prepare('SELECT count(*) FROM device_keys').get()
  } catch {
    console.log('[ORCHESTRATOR DB] Migrating schema: adding device_keys table')
    db.prepare(`
      CREATE TABLE IF NOT EXISTS device_keys (
        key_id TEXT PRIMARY KEY,
        algorithm TEXT NOT NULL,
        public_key_b64 TEXT NOT NULL,
        private_key_enc BLOB NOT NULL,
        enc_nonce BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        migrated_from TEXT
      )
    `).run()
    console.log('[ORCHESTRATOR DB] device_keys table added')
  }

  // Update schema_version if still at 1.0.0
  const meta = db.prepare('SELECT value FROM orchestrator_meta WHERE key = ?').get('schema_version') as { value: string } | undefined
  if (!meta || meta.value === '1.0.0') {
    db.prepare('INSERT OR REPLACE INTO orchestrator_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      'schema_version', '2.0.0', Date.now(),
    )
    console.log('[ORCHESTRATOR DB] schema_version updated to 2.0.0')
  }
}
