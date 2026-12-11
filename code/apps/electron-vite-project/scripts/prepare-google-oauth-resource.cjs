/**
 * Runs before `vite build` / electron-builder (see package.json `prebuild`, `predist`, etc.).
 *
 * The Google OAuth Desktop client id and client secret are NOT tracked in git. They come from:
 *   1. environment: GOOGLE_OAUTH_CLIENT_ID / WR_DESK_GOOGLE_OAUTH_CLIENT_ID and
 *      GOOGLE_OAUTH_CLIENT_SECRET / WR_DESK_GOOGLE_OAUTH_CLIENT_SECRET (env wins), or
 *   2. untracked local files resources/google-oauth-client-id.txt and
 *      resources/google-oauth-client-secret.txt (see the *.example files beside them; both are gitignored).
 *
 * When a value comes from the environment it is written to the matching resources file so that
 * electron-builder's extraResources picks it up. If either value is missing or still a placeholder,
 * the build fails with exit code 1. Values are never printed; only a fingerprint of the client id is.
 *
 * EXTERNAL_MAIL_PARKED (packages/shared/src/externalMail/external-mail-switch.json, default true):
 * while parked this step requires no client id or secret, writes no resources file and prints one
 * line saying that external mail is parked. electron-builder.config.cjs and vite.config.ts then
 * bundle no client. With the switch off the step behaves exactly as before.
 */

const fs = require('fs')
const path = require('path')

const SWITCH_FILE = path.join(__dirname, '..', '..', '..', 'packages', 'shared', 'src', 'externalMail', 'external-mail-switch.json')

/** Reads EXTERNAL_MAIL_PARKED from the one switch file. Missing or unreadable file counts as parked. */
function readExternalMailParked(file = SWITCH_FILE) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).EXTERNAL_MAIL_PARKED !== false
  } catch {
    return true
  }
}

const PARKED_LINE = '[prepare-google-oauth] External mail is parked (EXTERNAL_MAIL_PARKED): no Google OAuth client required or bundled.'

function firstDataLine(text) {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim().replace(/^﻿/, '')
    if (!t || t.startsWith('#')) continue
    return t
  }
  return ''
}

function isPlaceholderLine(line) {
  if (!line || !line.endsWith('.apps.googleusercontent.com')) return true
  const lower = line.toLowerCase()
  return (
    lower.includes('replace_with') ||
    lower.includes('your_client') ||
    lower.includes('placeholder') ||
    lower.startsWith('unconfigured') ||
    lower.includes('paste_')
  )
}

function isPlaceholderSecretLine(line) {
  if (!line || line.length < 10) return true
  const lower = line.toLowerCase()
  return (
    lower.includes('replace_with') ||
    lower.includes('your_secret') ||
    lower.includes('placeholder') ||
    lower.startsWith('unconfigured') ||
    lower.includes('paste_') ||
    lower.includes('localdevbypass')
  )
}

function oauthClientIdFingerprint(id) {
  const t = String(id).trim()
  if (!t) return '(empty)'
  if (t.length <= 20) return `${t.slice(0, 6)}…(${t.length}ch)`
  return `${t.slice(0, 12)}…${t.slice(-8)}`
}

function readFileValue(p) {
  try {
    return fs.existsSync(p) ? firstDataLine(fs.readFileSync(p, 'utf8')) : ''
  } catch {
    return ''
  }
}

function writeValue(p, value) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, `${value}\n`, 'utf8')
}

/**
 * @param {{ root?: string, env?: Record<string, string|undefined>, parked?: boolean, log?: Function, error?: Function }} [opts]
 * @returns {number} process exit code
 */
function prepareGoogleOAuth(opts = {}) {
  const root = opts.root || path.join(__dirname, '..')
  const env = opts.env || process.env
  const parked = opts.parked === undefined ? readExternalMailParked() : opts.parked
  const log = opts.log || console.log
  const error = opts.error || console.error
  if (parked) {
    log(PARKED_LINE)
    return 0
  }
  const targetId = path.join(root, 'resources', 'google-oauth-client-id.txt')
  const targetSecret = path.join(root, 'resources', 'google-oauth-client-secret.txt')

  const envId = (env.GOOGLE_OAUTH_CLIENT_ID || env.WR_DESK_GOOGLE_OAUTH_CLIENT_ID || '').trim()
  const envSecret = (
    env.GOOGLE_OAUTH_CLIENT_SECRET || env.WR_DESK_GOOGLE_OAUTH_CLIENT_SECRET || ''
  ).trim()

  const problems = []

  // --- client id ---
  if (envId) {
    if (isPlaceholderLine(envId)) {
      problems.push('GOOGLE_OAUTH_CLIENT_ID is set but is not a valid "*.apps.googleusercontent.com" client id.')
    } else {
      writeValue(targetId, envId)
      log('[prepare-google-oauth] Client id taken from environment; fingerprint:', oauthClientIdFingerprint(envId))
    }
  } else {
    const line = readFileValue(targetId)
    if (isPlaceholderLine(line)) {
      problems.push(
        'Google OAuth client id missing: set GOOGLE_OAUTH_CLIENT_ID (or WR_DESK_GOOGLE_OAUTH_CLIENT_ID), ' +
          'or create resources/google-oauth-client-id.txt from resources/google-oauth-client-id.txt.example.',
      )
    } else {
      log('[prepare-google-oauth] Client id taken from local resources file; fingerprint:', oauthClientIdFingerprint(line))
    }
  }

  // --- client secret ---
  if (envSecret) {
    if (isPlaceholderSecretLine(envSecret)) {
      problems.push('GOOGLE_OAUTH_CLIENT_SECRET is set but looks like a placeholder.')
    } else {
      writeValue(targetSecret, envSecret)
      log('[prepare-google-oauth] Client secret taken from environment (value not printed).')
    }
  } else {
    const line = readFileValue(targetSecret)
    if (isPlaceholderSecretLine(line)) {
      problems.push(
        'Google OAuth client secret missing: set GOOGLE_OAUTH_CLIENT_SECRET (or WR_DESK_GOOGLE_OAUTH_CLIENT_SECRET), ' +
          'or create resources/google-oauth-client-secret.txt from resources/google-oauth-client-secret.txt.example.',
      )
    } else {
      log('[prepare-google-oauth] Client secret taken from local resources file (value not printed).')
    }
  }

  if (problems.length > 0) {
    error('')
    error('[prepare-google-oauth] BUILD STOPPED: the Google OAuth Desktop client is not configured.')
    for (const p of problems) error('  - ' + p)
    error('  Both files are gitignored and must never be committed.')
    error('')
    return 1
  }
  return 0
}

module.exports = { prepareGoogleOAuth, readExternalMailParked, PARKED_LINE, SWITCH_FILE }

if (require.main === module) {
  process.exitCode = prepareGoogleOAuth()
}
