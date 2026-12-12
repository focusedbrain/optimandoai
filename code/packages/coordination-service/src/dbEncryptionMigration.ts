/**
 * Coordination Service — one-time migration of a plaintext relay database to encrypted storage,
 * plus the storage checks scripts/ops/deploy-podman.sh runs while the relay is stopped.
 *
 * migrateRelayDbToEncrypted (plaintext database at the path):
 *   1. checkpoint the WAL into the main file, count the rows of every table, integrity_check
 *   2. backup first: copy the plaintext file to `<db>.bak-<stamp>-plaintext` (counts verified)
 *   3. encrypt a second copy in place (`PRAGMA rekey`, SQLCipher v4 scheme, raw 256-bit key) and
 *      verify it: encrypted on disk, opens with the key, same row count per table, integrity ok
 *   4. atomic swap: rename(copy -> db) replaces the database in one step
 *   5. verify the swapped database again; on any failure the backup is restored atomically
 * A database that is already encrypted is only checked (it must open with the key). No file at
 * the path means a fresh relay: nothing to migrate.
 *
 * The plaintext backup stays until the deploy has verified the new relay (/health reports
 * storage_encrypted); then removePlaintextBackups deletes it together with every older plaintext
 * `<db>.bak-*` file. Nothing here prints the key.
 */

import { copyFileSync, constants as fsConstants, existsSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  RelayStorageError,
  applyRelayCipherKey,
  countRowsPerTable,
  isEncryptedDatabaseFile,
  isPlaintextSqliteFile,
  openEncryptedRelayDb,
  openPlaintextForMigration,
} from './storageCrypto.js'

export type RowCounts = Record<string, number>

export type MigrationResult =
  | { result: 'fresh' }
  | { result: 'already_encrypted'; tables: RowCounts }
  | { result: 'migrated'; tables: RowCounts; backupPath: string }

export class MigrationFailed extends Error {
  constructor(
    message: string,
    /** True when the database at the path is the original plaintext file again (or was never replaced). */
    readonly originalInPlace: boolean,
    readonly backupPath: string | null,
  ) {
    super(message)
    this.name = 'MigrationFailed'
  }
}

export interface MigrationOptions {
  now?: Date
  log?: (line: string) => void
  /** TEST ONLY: runs right after the swap, before the final verification. */
  afterSwapForTest?: (dbPath: string) => void
}

function stampOf(now: Date): string {
  return now.toISOString().replace(/[-:.]/g, '').replace('T', '-').replace('Z', '')
}

function sameCounts(a: RowCounts, b: RowCounts): boolean {
  const ka = Object.keys(a).sort()
  const kb = Object.keys(b).sort()
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false
  return ka.every((k) => a[k] === b[k])
}

function describeCounts(c: RowCounts): string {
  return Object.keys(c)
    .sort()
    .map((k) => `${k}=${c[k]}`)
    .join(' ')
}

function removeIfExists(p: string): void {
  if (existsSync(p)) unlinkSync(p)
}

/** The -wal / -shm companions of `p` must be gone (or empty) before a file is swapped in. */
function clearCompanions(p: string): void {
  const wal = `${p}-wal`
  if (existsSync(wal) && statSync(wal).size > 0) {
    throw new Error(`${wal} still holds frames; refusing to swap the database under it`)
  }
  removeIfExists(wal)
  removeIfExists(`${p}-shm`)
}

function verifyEncrypted(path: string, key: Uint8Array, expected: RowCounts): void {
  if (!isEncryptedDatabaseFile(path)) throw new Error(`${path} is not encrypted on disk`)
  const db = openEncryptedRelayDb(path, key, { readonly: true, fileMustExist: true })
  try {
    const integrity = db.pragma('integrity_check', { simple: true })
    if (integrity !== 'ok') throw new Error(`integrity_check of ${path}: ${String(integrity)}`)
    const after = countRowsPerTable(db)
    if (!sameCounts(expected, after)) {
      throw new Error(`row counts differ: before {${describeCounts(expected)}} after {${describeCounts(after)}}`)
    }
  } finally {
    db.close()
  }
}

/** Restore `backupPath` to `dbPath` atomically (copy beside it, then rename over it). */
function restoreBackup(dbPath: string, backupPath: string, stamp: string): void {
  const staging = `${dbPath}.restore-${stamp}`
  copyFileSync(backupPath, staging)
  removeIfExists(`${dbPath}-wal`)
  removeIfExists(`${dbPath}-shm`)
  renameSync(staging, dbPath)
}

export function migrateRelayDbToEncrypted(dbPath: string, key: Uint8Array, opts: MigrationOptions = {}): MigrationResult {
  const log = opts.log ?? ((line: string) => console.log(line))
  if (!existsSync(dbPath)) {
    log(`[DB_STORAGE] migrate result=fresh path=${dbPath}`)
    return { result: 'fresh' }
  }

  if (!isPlaintextSqliteFile(dbPath)) {
    // Already encrypted (or not a database at all): it must open with this key, otherwise stop.
    const db = openEncryptedRelayDb(dbPath, key, { fileMustExist: true })
    try {
      const tables = countRowsPerTable(db)
      log(`[DB_STORAGE] migrate result=already_encrypted path=${dbPath} ${describeCounts(tables)}`)
      return { result: 'already_encrypted', tables }
    } finally {
      db.close()
    }
  }

  const stamp = stampOf(opts.now ?? new Date())
  const backupPath = `${dbPath}.bak-${stamp}-plaintext`
  const workPath = `${dbPath}.encrypting-${stamp}`

  // 1. Fold the WAL into the main file and take the reference counts.
  let before: RowCounts
  {
    const db = openPlaintextForMigration(dbPath)
    try {
      db.pragma('wal_checkpoint(TRUNCATE)')
      const integrity = db.pragma('integrity_check', { simple: true })
      if (integrity !== 'ok') {
        throw new MigrationFailed(`integrity_check of the plaintext database: ${String(integrity)}`, true, null)
      }
      before = countRowsPerTable(db)
    } finally {
      db.close()
    }
  }
  log(`[DB_STORAGE] migrate plaintext_found path=${dbPath} ${describeCounts(before)}`)

  // 2. Backup first.
  try {
    clearCompanions(dbPath)
    copyFileSync(dbPath, backupPath, fsConstants.COPYFILE_EXCL)
    // The backup is a self-contained file: rollback journal, no -wal/-shm beside it.
    const b = openPlaintextForMigration(backupPath)
    try {
      b.pragma('journal_mode = DELETE')
      if (!sameCounts(before, countRowsPerTable(b))) throw new Error('backup row counts differ from the database')
    } finally {
      b.close()
    }
    clearCompanions(backupPath)
  } catch (e: any) {
    removeIfExists(backupPath)
    throw new MigrationFailed(`backup failed, nothing changed: ${e?.message ?? e}`, true, null)
  }
  log(`[DB_STORAGE] migrate backup_ok backup=${backupPath}`)

  // 3. Encrypt a copy and verify it before it goes anywhere near the live path.
  try {
    copyFileSync(backupPath, workPath, fsConstants.COPYFILE_EXCL)
    const w = openPlaintextForMigration(workPath)
    try {
      w.pragma('journal_mode = DELETE')
      applyRelayCipherKey(w, key, 'rekey')
    } finally {
      w.close()
    }
    verifyEncrypted(workPath, key, before)
  } catch (e: any) {
    removeIfExists(workPath)
    removeIfExists(`${workPath}-journal`)
    throw new MigrationFailed(`encrypting the copy failed, nothing changed: ${e?.message ?? e}`, true, backupPath)
  }

  // 4. Atomic swap, 5. verify in place; restore the backup on any failure.
  try {
    clearCompanions(dbPath)
    renameSync(workPath, dbPath)
    opts.afterSwapForTest?.(dbPath)
    verifyEncrypted(dbPath, key, before)
  } catch (e: any) {
    let restored = false
    try {
      restoreBackup(dbPath, backupPath, stamp)
      restored = isPlaintextSqliteFile(dbPath)
    } catch (re: any) {
      log(`[DB_STORAGE] migrate restore_failed backup=${backupPath} reason=${re?.message ?? re}`)
    }
    removeIfExists(workPath)
    log(`[DB_STORAGE] migrate verify_failed restored=${restored} backup=${backupPath} reason=${e?.message ?? e}`)
    throw new MigrationFailed(`verification after the swap failed (restored=${restored}): ${e?.message ?? e}`, restored, backupPath)
  }

  log(`[DB_STORAGE] migrate result=migrated path=${dbPath} backup=${backupPath} ${describeCounts(before)}`)
  return { result: 'migrated', tables: before, backupPath }
}

/**
 * The database at `dbPath` is absent (fresh relay) or encrypted and opens with `key`.
 * Throws for a plaintext file, a wrong key or a file that is not a database.
 */
export function assertRelayDbEncrypted(dbPath: string, key: Uint8Array): 'fresh' | 'encrypted' {
  if (!existsSync(dbPath)) return 'fresh'
  if (isPlaintextSqliteFile(dbPath)) {
    throw new RelayStorageError('PLAINTEXT_FILE', `plain SQLite file at ${dbPath}`)
  }
  const db = openEncryptedRelayDb(dbPath, key, { readonly: true, fileMustExist: true })
  db.close()
  return 'encrypted'
}

export type RemovedBackup = { path: string; reason: 'plaintext' | 'plaintext_companion' | 'orphan_companion' | 'migration_leftover' }

/**
 * Delete every plaintext backup of the relay database from its directory, after a verified
 * migration: the live database must be encrypted and open with `key`, otherwise nothing is
 * removed. Removed:
 *   - `<db>.bak-*` files that are plain SQLite (deploy backups and the migration backup)
 *   - `<db>-wal.bak-<s>` / `<db>-shm.bak-<s>` whose `<db>.bak-<s>` was plain SQLite, or that have
 *     no main backup at all (useless on their own; their content cannot be told apart)
 *   - leftovers of an interrupted migration (`<db>.encrypting-*`, `<db>.restore-*`) that are plain
 * Encrypted backups are kept. Returns what was removed.
 */
export function removePlaintextBackups(dbPath: string, key: Uint8Array): RemovedBackup[] {
  if (assertRelayDbEncrypted(dbPath, key) !== 'encrypted') {
    throw new RelayStorageError('NOT_ENCRYPTED', `no encrypted database at ${dbPath}; refusing to remove backups`)
  }
  const dir = dirname(dbPath)
  const base = basename(dbPath)
  const names = readdirSync(dir)
  const removed: RemovedBackup[] = []
  const plaintextStamps = new Set<string>()
  const encryptedStamps = new Set<string>()

  const mainPrefix = `${base}.bak-`
  const isCompanionName = (n: string) => /-(wal|shm)$/.test(n)
  for (const name of names) {
    if (!name.startsWith(mainPrefix) || isCompanionName(name)) continue
    const stamp = name.slice(mainPrefix.length)
    const p = join(dir, name)
    if (isPlaintextSqliteFile(p)) {
      unlinkSync(p)
      plaintextStamps.add(stamp)
      removed.push({ path: p, reason: 'plaintext' })
    } else {
      encryptedStamps.add(stamp)
    }
  }
  for (const companion of ['-wal', '-shm']) {
    const prefix = `${base}${companion}.bak-`
    for (const name of names) {
      if (!name.startsWith(prefix)) continue
      const stamp = name.slice(prefix.length)
      const p = join(dir, name)
      if (plaintextStamps.has(stamp)) {
        unlinkSync(p)
        removed.push({ path: p, reason: 'plaintext_companion' })
      } else if (!encryptedStamps.has(stamp)) {
        unlinkSync(p)
        removed.push({ path: p, reason: 'orphan_companion' })
      }
    }
  }
  // `<db>.bak-<s>-wal` / `-shm`: SQLite companions of an opened backup file.
  for (const name of names) {
    if (!name.startsWith(mainPrefix) || !isCompanionName(name)) continue
    const stamp = name.slice(mainPrefix.length, -4)
    const p = join(dir, name)
    if (plaintextStamps.has(stamp)) {
      unlinkSync(p)
      removed.push({ path: p, reason: 'plaintext_companion' })
    } else if (!encryptedStamps.has(stamp)) {
      unlinkSync(p)
      removed.push({ path: p, reason: 'orphan_companion' })
    }
  }
  for (const name of names) {
    if (!name.startsWith(`${base}.encrypting-`) && !name.startsWith(`${base}.restore-`)) continue
    const p = join(dir, name)
    if (existsSync(p) && (isPlaintextSqliteFile(p) || !isEncryptedDatabaseFile(p))) {
      unlinkSync(p)
      removed.push({ path: p, reason: 'migration_leftover' })
    }
  }
  return removed
}
