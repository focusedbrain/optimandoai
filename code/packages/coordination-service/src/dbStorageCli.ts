/**
 * Coordination Service — storage commands for scripts/ops/deploy-podman.sh, run in a one-off
 * container from the new image while the relay is stopped (same volume, same key secret):
 *
 *   node packages/coordination-service/dist/dbStorageCli.js migrate
 *   node packages/coordination-service/dist/dbStorageCli.js assert-encrypted
 *   node packages/coordination-service/dist/dbStorageCli.js remove-plaintext-backups
 *
 * Reads COORD_DB_PATH and COORD_DB_KEY_FILE. Prints `[DB_STORAGE] key=value` lines the deploy
 * script parses; never prints the key. Exit code 0 on success, 1 on any failure.
 */

import { readDbKeyFile } from './storageCrypto.js'
import { MigrationFailed, assertRelayDbEncrypted, migrateRelayDbToEncrypted, removePlaintextBackups } from './dbEncryptionMigration.js'

function run(command: string | undefined): number {
  const dbPath = process.env.COORD_DB_PATH ?? './data/coordination.db'
  const key = readDbKeyFile(process.env.COORD_DB_KEY_FILE)
  switch (command) {
    case 'migrate': {
      const r = migrateRelayDbToEncrypted(dbPath, key)
      console.log(`[DB_STORAGE] MIGRATION_RESULT=${r.result}`)
      if (r.result === 'migrated') console.log(`[DB_STORAGE] MIGRATION_BACKUP=${r.backupPath}`)
      if (r.result !== 'fresh') {
        for (const [table, n] of Object.entries(r.tables)) console.log(`[DB_STORAGE] rows ${table}=${n}`)
      }
      return 0
    }
    case 'assert-encrypted': {
      console.log(`[DB_STORAGE] STORAGE_STATE=${assertRelayDbEncrypted(dbPath, key)}`)
      return 0
    }
    case 'remove-plaintext-backups': {
      const removed = removePlaintextBackups(dbPath, key)
      for (const r of removed) console.log(`[DB_STORAGE] REMOVED ${r.path} (${r.reason})`)
      console.log(`[DB_STORAGE] REMOVED_COUNT=${removed.length}`)
      return 0
    }
    default:
      console.error('[DB_STORAGE] usage: dbStorageCli.js migrate | assert-encrypted | remove-plaintext-backups')
      return 1
  }
}

try {
  process.exitCode = run(process.argv[2])
} catch (e: any) {
  if (e instanceof MigrationFailed) {
    console.error(`[DB_STORAGE] MIGRATION_FAILED original_in_place=${e.originalInPlace} backup=${e.backupPath ?? '-'}`)
  }
  console.error(`[DB_STORAGE] FAILED ${e?.message ?? e}`)
  process.exitCode = 1
}
