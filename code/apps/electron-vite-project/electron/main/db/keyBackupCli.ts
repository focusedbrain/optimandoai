/**
 * Command mode of the desktop app for the database key backup (keyBackup.ts). It runs inside the
 * app because only the app can wrap and unwrap keys with its own OS secure-storage identity.
 *
 *   WRDeskT.exe --export-db-keys=<backup file> [--passphrase-file=<file>]
 *   WRDeskT.exe --restore-db-keys=<backup file> [--replace] [--passphrase-file=<file>]
 *
 * The passphrase comes from --passphrase-file (first line) or the WRDESK_DB_KEYS_PASSPHRASE
 * environment variable; it is never logged. The app must be closed (single-instance lock), and
 * the command exits without opening any window or database. The outcome goes to stdout, to
 * ~/.opengiraffe/logs/db-keys.log, and (packaged builds, which have no console) to a message box.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DbKeyBackupError, exportDbKeys, restoreDbKeys } from './keyBackup'
import { SecureStorageUnavailableError } from './wrappedKey'

export const DB_KEYS_PASSPHRASE_ENV = 'WRDESK_DB_KEYS_PASSPHRASE'

export interface DbKeysCommand {
  op: 'export' | 'restore'
  file: string
  replace: boolean
  passphraseFile: string | null
}

function argValue(argv: readonly string[], flag: string): string | null | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === flag) return argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null
    if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1) || null
  }
  return undefined
}

/** The command in `argv`, or null when the app should start normally. Throws on a malformed command. */
export function parseDbKeysCommand(argv: readonly string[]): DbKeysCommand | null {
  const exp = argValue(argv, '--export-db-keys')
  const res = argValue(argv, '--restore-db-keys')
  if (exp === undefined && res === undefined) return null
  if (exp !== undefined && res !== undefined) throw new Error('use either --export-db-keys or --restore-db-keys')
  const file = exp ?? res
  if (!file) throw new Error('the backup file path is missing')
  const pf = argValue(argv, '--passphrase-file')
  if (pf === null) throw new Error('--passphrase-file needs a path')
  return {
    op: exp !== undefined ? 'export' : 'restore',
    file: resolve(file),
    replace: argv.includes('--replace'),
    passphraseFile: pf ? resolve(pf) : null,
  }
}

export interface DbKeysCommandDeps {
  env?: NodeJS.ProcessEnv
  /** Key root (default ~/.opengiraffe). */
  root?: string
  scryptN?: number
  /** Where the outcome is shown in addition to stdout and the log file. */
  notify?: (ok: boolean, text: string) => void | Promise<void>
  logFile?: string | null
}

function readPassphrase(cmd: DbKeysCommand, env: NodeJS.ProcessEnv): string {
  if (cmd.passphraseFile) {
    const first = readFileSync(cmd.passphraseFile, 'utf8').split(/\r?\n/)[0]
    return first
  }
  const v = env[DB_KEYS_PASSPHRASE_ENV]
  delete env[DB_KEYS_PASSPHRASE_ENV]
  if (!v) throw new Error(`no passphrase: set ${DB_KEYS_PASSPHRASE_ENV} or pass --passphrase-file`)
  return v
}

/** Run the command; returns the process exit code (0 ok, 1 failed). Never throws. */
export async function runDbKeysCommand(cmd: DbKeysCommand, deps: DbKeysCommandDeps = {}): Promise<number> {
  const env = deps.env ?? process.env
  let ok = false
  let text: string
  try {
    const passphrase = readPassphrase(cmd, env)
    if (cmd.op === 'export') {
      const r = exportDbKeys(cmd.file, passphrase, { root: deps.root, scryptN: deps.scryptN })
      text = `Exported ${r.names.length} database key(s) to ${r.file}: ${r.names.join(', ')}. Keep the file and the passphrase apart.`
    } else {
      const r = restoreDbKeys(cmd.file, passphrase, { root: deps.root, replace: cmd.replace })
      const parts = [
        r.created.length ? `created ${r.created.join(', ')}` : '',
        r.replaced.length ? `replaced ${r.replaced.join(', ')} (old files kept as .bak)` : '',
        r.unchanged.length ? `unchanged ${r.unchanged.join(', ')}` : '',
      ].filter(Boolean)
      text = `Restored database keys from ${cmd.file}: ${parts.join('; ')}. Start WR Desk normally now.`
    }
    ok = true
  } catch (e: any) {
    if (e instanceof DbKeyBackupError || e instanceof SecureStorageUnavailableError) text = e.message
    else text = `failed: ${String(e?.message ?? e).split('\n')[0]}`
    text = `Database key ${cmd.op} failed. ${text}`
  }
  const line = `[DB-KEYS] ${new Date().toISOString()} ${ok ? 'OK' : 'FAILED'} ${text}`
  ;(ok ? console.log : console.error)(line)
  const logFile = deps.logFile === undefined ? join(homedir(), '.opengiraffe', 'logs', 'db-keys.log') : deps.logFile
  if (logFile) {
    try {
      mkdirSync(join(logFile, '..'), { recursive: true })
      appendFileSync(logFile, line + '\n')
    } catch {
      /* logging must not change the outcome */
    }
  }
  try {
    await deps.notify?.(ok, text)
  } catch {
    /* ignore */
  }
  return ok ? 0 : 1
}
