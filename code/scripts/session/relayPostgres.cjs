#!/usr/bin/env node
/**
 * PostgreSQL for the LAN coordination relay (test-infra only): the relay's only store.
 * Prepares the database the way the provisioning tool will:
 *   - a local container of the pinned PostgreSQL image, published on 127.0.0.1 only, its data in
 *     a named volume (kept across restarts; `podman volume rm wrdesk-relay-pg-dev-data` resets it)
 *   - db/bootstrap.sql as superuser, one password file per role (readable by this user only)
 *   - the migrations as relay_owner (dist/pgMigrateCli.js apply)
 * and returns the relay's environment (connected as relay_app). No password is ever passed on a
 * command line or printed. Needs podman (or docker with WRDESK_RELAY_CONTAINER_CLI=docker).
 */
'use strict'

const { spawnSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const IMAGE = 'docker.io/library/postgres@sha256:e7213419f07ddec4185ba84d357ab644cf19c52e7ef95ac59ff37cb6c8e1c763' // 18.7-bookworm
const NAME = 'wrdesk-relay-pg-dev'
const VOLUME = 'wrdesk-relay-pg-dev-data'
const PORT = Number(process.env.WRDESK_RELAY_PG_PORT || 55433)
const DATABASE = 'relay'
const CLI = process.env.WRDESK_RELAY_CONTAINER_CLI || 'podman'
const STATE_DIR = path.join(os.homedir(), '.wrdesk-relay-pg-dev')
const ROLES = ['relay_owner', 'relay_app', 'relay_monitor', 'relay_backup']

function run(args, opts = {}) {
  const r = spawnSync(CLI, args, { encoding: 'utf8', ...opts })
  if (r.error) throw new Error(`${CLI} is not available: ${r.error.message}`)
  return r
}

/** One line naming what to start when no container runtime answers. */
function requireContainerRuntime() {
  const r = spawnSync(CLI, ['info'], { encoding: 'utf8' })
  if (r.error || r.status !== 0) {
    throw new Error(
      `the relay runs on PostgreSQL in a container and ${CLI} does not answer: start it first ` +
        `(${CLI === 'podman' ? 'podman machine start' : `start ${CLI}`}), or set WRDESK_RELAY_CONTAINER_CLI=docker with Docker running`,
    )
  }
}

function secretFile(name) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
  const p = path.join(STATE_DIR, `${name}.pw`)
  if (!fs.existsSync(p)) fs.writeFileSync(p, crypto.randomBytes(24).toString('hex') + '\n', { mode: 0o600, flag: 'wx' })
  return p
}

const readSecret = (p) => fs.readFileSync(p, 'utf8').trim()

function psql(sql, database = 'postgres') {
  const r = run(['exec', '-i', NAME, 'psql', '-v', 'ON_ERROR_STOP=1', '-q', '-tA', '-U', 'postgres', '-d', database], { input: sql })
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr.trim()}`)
  return r.stdout
}

function ensureContainer() {
  requireContainerRuntime()
  const adminPw = secretFile('postgres')
  const state = run(['inspect', '--format', '{{.State.Running}}', NAME])
  if (state.status === 0 && state.stdout.trim() === 'true') return
  if (state.status === 0) {
    const started = run(['start', NAME])
    if (started.status !== 0) throw new Error(`starting ${NAME} failed: ${started.stderr}`)
  } else {
    const envFile = path.join(STATE_DIR, 'container.env')
    fs.writeFileSync(envFile, `POSTGRES_PASSWORD=${readSecret(adminPw)}\n`, { mode: 0o600 })
    try {
      const r = run([
        'run', '-d', '--name', NAME,
        '-p', `127.0.0.1:${PORT}:5432`,
        '--env-file', envFile,
        '-v', `${VOLUME}:/var/lib/postgresql`,
        IMAGE,
      ])
      if (r.status !== 0) throw new Error(`creating ${NAME} failed: ${r.stderr}`)
    } finally {
      fs.rmSync(envFile, { force: true })
    }
  }
  const deadline = Date.now() + 90_000
  for (;;) {
    // Ready on its TCP socket (the image's first start runs initdb on a local socket only).
    const ready = run(['exec', NAME, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'])
    if (ready.status === 0) return
    if (Date.now() > deadline) throw new Error(`${NAME} did not become ready`)
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},500)'])
  }
}

/**
 * Make sure the dev database exists, is bootstrapped and migrated with this build's migrations.
 * Returns the environment for the relay process.
 */
function prepareRelayPostgres({ coordPkg, electronBin }) {
  ensureContainer()
  const exists = psql(`SELECT 1 FROM pg_database WHERE datname = '${DATABASE}'`).trim() === '1'
  if (!exists) psql(`CREATE DATABASE ${DATABASE}`)
  const bootstrap = fs.readFileSync(path.join(coordPkg, 'db', 'bootstrap.sql'), 'utf8')
  const passwords = ROLES.map((role) => {
    const file = secretFile(role)
    const quoted = readSecret(file).replace(/'/g, "''")
    return `ALTER ROLE ${role} LOGIN PASSWORD '${quoted}';`
  }).join('\n')
  psql(`${bootstrap}\n${passwords}\n`, DATABASE)

  const common = {
    COORD_PG_HOST: '127.0.0.1',
    COORD_PG_PORT: String(PORT),
    COORD_PG_DATABASE: DATABASE,
    COORD_PG_SSLMODE: 'disable',
  }
  const migrate = spawnSync(electronBin, [path.join(coordPkg, 'dist', 'pgMigrateCli.js'), 'apply'], {
    cwd: coordPkg,
    encoding: 'utf8',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      ...common,
      COORD_PG_MIGRATE_USER: 'relay_owner',
      COORD_PG_MIGRATE_PASSWORD_FILE: secretFile('relay_owner'),
    },
  })
  if (migrate.status !== 0) {
    throw new Error(`relay schema migration failed:\n${migrate.stdout ?? ''}${migrate.stderr ?? ''}`)
  }
  return {
    ...common,
    COORD_STORE: 'postgres',
    COORD_PG_USER: 'relay_app',
    COORD_PG_PASSWORD_FILE: secretFile('relay_app'),
  }
}

module.exports = { prepareRelayPostgres, RELAY_PG_CONTAINER: NAME, RELAY_PG_PORT: PORT }
