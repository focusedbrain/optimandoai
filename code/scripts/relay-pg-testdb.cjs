#!/usr/bin/env node
/**
 * Throwaway PostgreSQL for the relay's tests (contract suite on PostgreSQL, database tests).
 *
 *   node scripts/relay-pg-testdb.cjs up               start the container if it is not running
 *   node scripts/relay-pg-testdb.cjs down             remove the container (its data is in tmpfs)
 *   node scripts/relay-pg-testdb.cjs run -- <cmd...>  start it, then run <cmd> with the test env
 *
 * The container: the official postgres image pinned by digest, published on 127.0.0.1 only, data in
 * tmpfs, fsync off (test data only). Passwords are random per machine and kept in files readable by
 * this user only under <tmp>/wrdesk-relay-pg-test; they are passed to the tests as file paths, never
 * as values. The env given to <cmd>:
 *   RELAY_TEST_PG_HOST / RELAY_TEST_PG_PORT
 *   RELAY_TEST_PG_ADMIN_PASSWORD_FILE   superuser "postgres" (creates a database per relay)
 *   RELAY_TEST_PG_ROLES_PASSWORD_FILE   password given to relay_owner / relay_app / relay_monitor / relay_backup
 *   RELAY_TEST_PG_IMAGE / RELAY_TEST_CONTAINER_CLI   the pinned image and the container CLI (the
 *                                       outage test starts and stops a PostgreSQL of its own)
 * Needs podman (or docker with RELAY_TEST_CONTAINER_CLI=docker).
 */
'use strict'

const { spawnSync } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const IMAGE = 'docker.io/library/postgres@sha256:e7213419f07ddec4185ba84d357ab644cf19c52e7ef95ac59ff37cb6c8e1c763' // 18.7-bookworm
const NAME = 'wrdesk-relay-pg-test'
const PORT = Number(process.env.RELAY_TEST_PG_PORT || 55432)
const CLI = process.env.RELAY_TEST_CONTAINER_CLI || 'podman'
const STATE_DIR = path.join(os.tmpdir(), 'wrdesk-relay-pg-test')
const ADMIN_PW = path.join(STATE_DIR, 'admin.pw')
const ROLES_PW = path.join(STATE_DIR, 'roles.pw')
const ENV_FILE = path.join(STATE_DIR, 'container.env')

function sh(args, opts = {}) {
  const r = spawnSync(CLI, args, { encoding: 'utf8', ...opts })
  if (r.error) throw new Error(`${CLI} not available: ${r.error.message}`)
  return r
}

function secretFile(p) {
  if (!fs.existsSync(p)) {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
    fs.writeFileSync(p, randomBytes(24).toString('hex') + '\n', { mode: 0o600 })
  }
  return fs.readFileSync(p, 'utf8').trim()
}

/** One line naming what to start when no container runtime answers. */
function requireContainerRuntime() {
  const r = spawnSync(CLI, ['info'], { encoding: 'utf8' })
  if (r.error || r.status !== 0) {
    console.error(
      `relay tests need PostgreSQL in a container and ${CLI} does not answer: start it first ` +
        `(${CLI === 'podman' ? 'podman machine start' : `start ${CLI}`}), or set RELAY_TEST_CONTAINER_CLI=docker with Docker running`,
    )
    process.exit(1)
  }
}

function running() {
  const r = sh(['inspect', '--format', '{{.State.Running}}', NAME])
  return r.status === 0 && r.stdout.trim() === 'true'
}

function up() {
  requireContainerRuntime()
  const adminPw = secretFile(ADMIN_PW)
  secretFile(ROLES_PW)
  if (running()) return
  sh(['rm', '-f', NAME])
  fs.writeFileSync(ENV_FILE, `POSTGRES_PASSWORD=${adminPw}\n`, { mode: 0o600 })
  const r = sh([
    'run', '-d', '--name', NAME,
    '-p', `127.0.0.1:${PORT}:5432`,
    '--env-file', ENV_FILE,
    '--tmpfs', '/var/lib/postgresql:rw,size=1024m',
    '--shm-size', '256m',
    IMAGE,
    'postgres', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off',
    '-c', 'max_connections=400',
  ])
  fs.rmSync(ENV_FILE, { force: true })
  if (r.status !== 0) throw new Error(`starting ${NAME} failed:\n${r.stderr}`)
  const deadline = Date.now() + 60_000
  for (;;) {
    const ready = sh(['exec', NAME, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'])
    // The image restarts the server once after initdb; wait for the final one.
    if (ready.status === 0) {
      const logs = sh(['logs', NAME])
      if (/PostgreSQL init process complete/.test(logs.stdout + logs.stderr)) break
    }
    if (Date.now() > deadline) throw new Error(`${NAME} did not become ready`)
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},300)'])
  }
}

function down() {
  sh(['rm', '-f', NAME])
}

function testEnv() {
  return {
    ...process.env,
    RELAY_TEST_PG_HOST: '127.0.0.1',
    RELAY_TEST_PG_PORT: String(PORT),
    RELAY_TEST_PG_ADMIN_PASSWORD_FILE: ADMIN_PW,
    RELAY_TEST_PG_ROLES_PASSWORD_FILE: ROLES_PW,
    RELAY_TEST_PG_IMAGE: IMAGE,
    RELAY_TEST_CONTAINER_CLI: CLI,
  }
}

const [cmd, ...rest] = process.argv.slice(2)
if (cmd === 'up') {
  up()
  console.log(`${NAME} running on 127.0.0.1:${PORT}`)
} else if (cmd === 'down') {
  down()
} else if (cmd === 'run') {
  const sep = rest.indexOf('--')
  const command = sep >= 0 ? rest.slice(sep + 1) : rest
  if (command.length === 0) {
    console.error('usage: relay-pg-testdb.cjs run -- <command...>')
    process.exit(1)
  }
  up()
  const r = spawnSync(command[0], command.slice(1), { stdio: 'inherit', env: testEnv(), shell: process.platform === 'win32' })
  process.exit(r.status ?? 1)
} else {
  console.error('usage: relay-pg-testdb.cjs up | down | run -- <command...>')
  process.exit(1)
}
