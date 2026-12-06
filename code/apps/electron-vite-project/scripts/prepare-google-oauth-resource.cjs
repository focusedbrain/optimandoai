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
 */

const fs = require('fs')
const path = require('path')

const root = path.join(__dirname, '..')
const targetId = path.join(root, 'resources', 'google-oauth-client-id.txt')
const targetSecret = path.join(root, 'resources', 'google-oauth-client-secret.txt')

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

const envId = (process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.WR_DESK_GOOGLE_OAUTH_CLIENT_ID || '').trim()
const envSecret = (
  process.env.GOOGLE_OAUTH_CLIENT_SECRET || process.env.WR_DESK_GOOGLE_OAUTH_CLIENT_SECRET || ''
).trim()

const problems = []

// --- client id ---
if (envId) {
  if (isPlaceholderLine(envId)) {
    problems.push('GOOGLE_OAUTH_CLIENT_ID is set but is not a valid "*.apps.googleusercontent.com" client id.')
  } else {
    writeValue(targetId, envId)
    console.log('[prepare-google-oauth] Client id taken from environment; fingerprint:', oauthClientIdFingerprint(envId))
  }
} else {
  const line = readFileValue(targetId)
  if (isPlaceholderLine(line)) {
    problems.push(
      'Google OAuth client id missing: set GOOGLE_OAUTH_CLIENT_ID (or WR_DESK_GOOGLE_OAUTH_CLIENT_ID), ' +
        'or create resources/google-oauth-client-id.txt from resources/google-oauth-client-id.txt.example.',
    )
  } else {
    console.log('[prepare-google-oauth] Client id taken from local resources file; fingerprint:', oauthClientIdFingerprint(line))
  }
}

// --- client secret ---
if (envSecret) {
  if (isPlaceholderSecretLine(envSecret)) {
    problems.push('GOOGLE_OAUTH_CLIENT_SECRET is set but looks like a placeholder.')
  } else {
    writeValue(targetSecret, envSecret)
    console.log('[prepare-google-oauth] Client secret taken from environment (value not printed).')
  }
} else {
  const line = readFileValue(targetSecret)
  if (isPlaceholderSecretLine(line)) {
    problems.push(
      'Google OAuth client secret missing: set GOOGLE_OAUTH_CLIENT_SECRET (or WR_DESK_GOOGLE_OAUTH_CLIENT_SECRET), ' +
        'or create resources/google-oauth-client-secret.txt from resources/google-oauth-client-secret.txt.example.',
    )
  } else {
    console.log('[prepare-google-oauth] Client secret taken from local resources file (value not printed).')
  }
}

if (problems.length > 0) {
  console.error('')
  console.error('[prepare-google-oauth] BUILD STOPPED: the Google OAuth Desktop client is not configured.')
  for (const p of problems) console.error('  - ' + p)
  console.error('  Both files are gitignored and must never be committed.')
  console.error('')
  process.exit(1)
}

