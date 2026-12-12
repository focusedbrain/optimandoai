/**
 * Entry point of the schema migration command (see pgMigrateCommand.ts):
 *   node dist/pgMigrateCli.js status
 *   node dist/pgMigrateCli.js apply [--allow-blocking]
 */

import { runMigrateCli } from './pgMigrateCommand.js'

runMigrateCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((err: unknown) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  })
