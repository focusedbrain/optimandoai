/**
 * EXTERNAL_MAIL_PARKED (P2): while parked, the prepare-google-oauth build step needs no Google
 * OAuth client, writes none and prints one line; electron-builder bundles no client file. With
 * the switch off the step behaves exactly as before.
 *
 * Runs against a temporary app root, never the real resources folder.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const scriptPath = path.resolve(__dirname, '..', 'prepare-google-oauth-resource.cjs')
const { prepareGoogleOAuth, readExternalMailParked, PARKED_LINE, SWITCH_FILE } = require(scriptPath)

const VALID_ID = 'testvalue-0000000000.apps.googleusercontent.com'
const VALID_SECRET = 'test-secret-value-0000'

function run(opts: { parked: boolean; env?: Record<string, string> }) {
  const out: string[] = []
  const err: string[] = []
  const code = prepareGoogleOAuth({
    root,
    env: opts.env ?? {},
    parked: opts.parked,
    log: (...a: unknown[]) => out.push(a.join(' ')),
    error: (...a: unknown[]) => err.push(a.join(' ')),
  })
  return { code, out, err }
}

let root: string
const resources = () => path.join(root, 'resources')

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrdesk-prepare-oauth-'))
  fs.mkdirSync(resources())
})
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('prepare-google-oauth — EXTERNAL_MAIL_PARKED', () => {
  it('reads the one switch file; the repository value is parked', () => {
    expect(fs.existsSync(SWITCH_FILE)).toBe(true)
    expect(readExternalMailParked()).toBe(true)
    const off = path.join(root, 'switch-off.json')
    fs.writeFileSync(off, JSON.stringify({ EXTERNAL_MAIL_PARKED: false }))
    expect(readExternalMailParked(off)).toBe(false)
    expect(readExternalMailParked(path.join(root, 'missing.json'))).toBe(true)
  })

  it('parked: passes without client files, prints exactly one line, writes nothing', () => {
    const r = run({ parked: true })
    expect(r.code).toBe(0)
    expect(r.out).toEqual([PARKED_LINE])
    expect(r.err).toEqual([])
    expect(fs.readdirSync(resources())).toEqual([])
  })

  it('parked: a client in the environment is ignored and not written to resources', () => {
    const r = run({ parked: true, env: { GOOGLE_OAUTH_CLIENT_ID: VALID_ID, GOOGLE_OAUTH_CLIENT_SECRET: VALID_SECRET } })
    expect(r.code).toBe(0)
    expect(r.out).toEqual([PARKED_LINE])
    expect(fs.readdirSync(resources())).toEqual([])
  })

  it('switch off, no client: the build stops as before (exit 1)', () => {
    const r = run({ parked: false })
    expect(r.code).toBe(1)
    expect(r.err.join('\n')).toContain('BUILD STOPPED: the Google OAuth Desktop client is not configured.')
  })

  it('switch off, client files present: passes as before and prints no secret', () => {
    fs.writeFileSync(path.join(resources(), 'google-oauth-client-id.txt'), `${VALID_ID}\n`)
    fs.writeFileSync(path.join(resources(), 'google-oauth-client-secret.txt'), `${VALID_SECRET}\n`)
    const r = run({ parked: false })
    expect(r.code).toBe(0)
    expect(r.out.join('\n')).not.toContain(VALID_SECRET)
    expect(r.out.join('\n')).not.toContain(VALID_ID)
  })

  it('switch off, client in the environment: written to resources as before', () => {
    const r = run({ parked: false, env: { GOOGLE_OAUTH_CLIENT_ID: VALID_ID, GOOGLE_OAUTH_CLIENT_SECRET: VALID_SECRET } })
    expect(r.code).toBe(0)
    expect(fs.readFileSync(path.join(resources(), 'google-oauth-client-id.txt'), 'utf8').trim()).toBe(VALID_ID)
  })

  it('electron-builder: while parked the client files are filtered out of extraResources', () => {
    const cfgPath = path.resolve(__dirname, '..', '..', 'electron-builder.config.cjs')
    delete require.cache[cfgPath]
    const cfg = require(cfgPath)
    const res = cfg.extraResources.find((r: any) => r.from === 'resources')
    expect(res.filter).toEqual(['**/*', '!google-oauth-client-id.txt', '!google-oauth-client-secret.txt'])
  })
})
