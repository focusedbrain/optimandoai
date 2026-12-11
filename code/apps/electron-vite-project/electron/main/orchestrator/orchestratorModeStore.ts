/**
 * Persisted orchestrator role (host vs sandbox), device identity, and connected peers.
 * Single JSON file under Electron userData.
 *
 * This file is **setup / default metadata** and can be stale. **Host AI internal inference** eligibility
 * follows the ACTIVE internal handshake in the ledger (`hasActiveInternalLedgerSandboxToHostForHostAi`, etc.),
 * not `mode` alone — see `shouldMergeHostInternalRowsForGetAvailableModels` and `policy.assert*` for
 * internal P2P (ledger roles are authoritative there).
 */

import { randomInt, randomUUID } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { app } from 'electron'
import type { PairingCodeRegistrationStatus } from '../../../../../packages/shared/src/handshake/pairingCodeRegistration'

const FILE_NAME = 'orchestrator-mode.json'

export interface ConnectedPeer {
  instanceId: string
  deviceName: string
  mode: 'host' | 'sandbox'
  handshakeId: string
  lastSeen: string
  status: 'connected' | 'disconnected'
}

/**
 * One linked-topology entry (Build C, spec 0017 §3.1): "kinds K route over the
 * internal handshake H to a node playing role R". Stored raw here; key-locality
 * (INV-6) validation lives in `critical-jobs/topology.ts` (the seam owns it).
 */
export type SandboxPairingKind = 'local_inner_vm' | 'remote_dedicated'

export interface LinkedTopologyConfigEntry {
  role: 'sandbox' | 'appliance'
  handshakeId: string
  jobKinds: string[]
  /** Prompt 0: co-located inner VM vs remote dedicated sandbox (optional on legacy rows). */
  pairingKind?: SandboxPairingKind
}

export interface OrchestratorModeConfig {
  mode: 'host' | 'sandbox'
  deviceName: string
  instanceId: string
  /**
   * 6-digit decimal pairing code (string, zero-padded), unique per SSO account.
   * Stored without a dash — UI is responsible for "482-917" style display.
   * Persisted lazily: missing on disk triggers generate-and-save on next read.
   */
  pairingCode: string
  connectedPeers: ConnectedPeer[]
  /**
   * Linked-topology for remote-handshake critical-job routing (Build C). Absent
   * on legacy configs (→ `[]`, exactly today's behavior). Validated for
   * key-locality by the seam before it ever becomes a route.
   */
  linked?: LinkedTopologyConfigEntry[]
}

/**
 * Server-side pairing-code registrar. Injected by `main.ts` at startup so
 * the store stays free of HTTP / OIDC dependencies. When unset (e.g. tests
 * or before login), generation/regeneration only updates the local file.
 *
 * Returning `'inserted' | 'idempotent'` means the code is now owned by this
 * device. `'collision'` means the code is already held by another device on
 * the same account and the caller should retry with a new code.
 * `{ result: 'unavailable', reason, retryable }` means the code could not be
 * registered now; `reason` is shown to the user next to the code. `retryable`
 * (default true) marks a cause that clears by itself (sign-in pending, network,
 * 5xx); false marks a definite refusal by the service.
 */
export type PairingCodeRegistrarResult =
  | 'inserted'
  | 'idempotent'
  | 'collision'
  | { result: 'unavailable'; reason: string; retryable?: boolean }

export type PairingCodeRegistrar = (pairingCode: string) => Promise<PairingCodeRegistrarResult>

let pairingCodeRegistrar: PairingCodeRegistrar | null = null

let pairingCodeRegistrationStatus: PairingCodeRegistrationStatus | null = null

function setRegistrationStatus(next: Omit<PairingCodeRegistrationStatus, 'updatedAt'>): void {
  const prev = pairingCodeRegistrationStatus
  pairingCodeRegistrationStatus = { ...next, updatedAt: Date.now() }
  if (!prev || prev.state !== next.state || prev.code !== next.code || prev.reason !== next.reason) {
    console.log('[OrchestratorMode] pairing-code registration:', next.state, next.reason ?? '')
  }
}

/**
 * Registration state of the current pairing code (exposed through getDeviceInfo /
 * getMode). A status recorded for an older code reads as pending for the new one.
 */
export function getPairingCodeRegistrationStatus(): PairingCodeRegistrationStatus {
  const code = getPairingCode()
  const s = pairingCodeRegistrationStatus
  if (s && s.code === code) return s
  return {
    state: 'pending',
    code,
    reason: pairingCodeRegistrar
      ? 'registration with the coordination service has not finished yet'
      : 'this device has not connected to the coordination service yet (sign in to start it)',
    updatedAt: s?.updatedAt ?? Date.now(),
  }
}

/** Test-only: forget the remembered registration. */
export function _resetPairingCodeRegistrationForTests(): void {
  pairingCodeRegistrationStatus = null
  lastRegisteredPairingCode = null
}

export function setPairingCodeRegistrar(fn: PairingCodeRegistrar | null): void {
  pairingCodeRegistrar = fn
}

/** Generate a fresh 6-digit code (zero-padded). Cryptographically random. */
export function generatePairingCode(): string {
  // randomInt is exclusive of `max`, so 0..999_999 inclusive.
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

const PAIRING_CODE_RE = /^[0-9]{6}$/

const MAX_REGISTRATION_ATTEMPTS = 5

function storePath(): string {
  return path.join(app.getPath('userData'), FILE_NAME)
}

function isConnectedPeer(x: unknown): x is ConnectedPeer {
  if (x == null || typeof x !== 'object') return false
  const o = x as Record<string, unknown>
  return (
    typeof o.instanceId === 'string' &&
    o.instanceId.trim().length > 0 &&
    typeof o.deviceName === 'string' &&
    typeof o.handshakeId === 'string' &&
    typeof o.lastSeen === 'string' &&
    (o.mode === 'host' || o.mode === 'sandbox') &&
    (o.status === 'connected' || o.status === 'disconnected')
  )
}

function readRawJson(): unknown {
  try {
    const p = storePath()
    if (!fs.existsSync(p)) return {}
    return JSON.parse(fs.readFileSync(p, 'utf-8'))
  } catch (e) {
    console.warn('[OrchestratorMode] read failed — treating as empty:', e)
    return {}
  }
}

function buildConfigFromRaw(raw: unknown): {
  config: OrchestratorModeConfig
  missingInstanceId: boolean
  missingPairingCode: boolean
} {
  const o = raw != null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}

  let mode: 'host' | 'sandbox' = 'host'
  if (o.mode === 'sandbox' || o.mode === 'host') mode = o.mode

  let instanceId = typeof o.instanceId === 'string' && o.instanceId.trim() ? o.instanceId.trim() : ''
  const missingInstanceId = !instanceId
  if (missingInstanceId) instanceId = randomUUID()

  let deviceName = typeof o.deviceName === 'string' && o.deviceName.trim() ? o.deviceName.trim() : ''
  if (!deviceName) deviceName = os.hostname()

  // Lazy-migrate: legacy on-disk configs predating pairing codes will be
  // missing this field. Generate one and let the caller persist it. Server
  // registration happens on the next call to `ensurePairingCodeRegistered`.
  let pairingCode = typeof o.pairingCode === 'string' && PAIRING_CODE_RE.test(o.pairingCode)
    ? o.pairingCode
    : ''
  const missingPairingCode = !pairingCode
  if (missingPairingCode) pairingCode = generatePairingCode()

  let connectedPeers: ConnectedPeer[] = []
  if (Array.isArray(o.connectedPeers)) {
    connectedPeers = o.connectedPeers.filter(isConnectedPeer)
  }

  // Linked topology (Build C). Loose structural parse only — the seam validates
  // key-locality (INV-6) before any entry becomes a route. Absent → undefined
  // (legacy configs are untouched; the seam treats it as `[]`).
  const linked = Array.isArray(o.linked) ? (o.linked.filter(isLinkedConfigEntry) as LinkedTopologyConfigEntry[]) : undefined

  return {
    config: { mode, deviceName, instanceId, pairingCode, connectedPeers, ...(linked ? { linked } : {}) },
    missingInstanceId,
    missingPairingCode,
  }
}

function isLinkedConfigEntry(x: unknown): x is LinkedTopologyConfigEntry {
  if (x == null || typeof x !== 'object') return false
  const o = x as Record<string, unknown>
  const pk = o.pairingKind
  if (pk !== undefined && pk !== 'local_inner_vm' && pk !== 'remote_dedicated') return false
  return (
    (o.role === 'sandbox' || o.role === 'appliance') &&
    typeof o.handshakeId === 'string' &&
    o.handshakeId.trim().length > 0 &&
    Array.isArray(o.jobKinds) &&
    o.jobKinds.every((k) => typeof k === 'string')
  )
}

function persistConfig(config: OrchestratorModeConfig): void {
  const p = storePath()
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const payload = JSON.stringify(config, null, 2)
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, payload, 'utf-8')
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p)
    } catch {
      /* ignore */
    }
    fs.renameSync(tmp, p)
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
  }
}

/**
 * Persisted `orchestrator-mode.json` in Electron `userData` (UI defaults, server bind hints, etc.).
 * The renderer should use `orchestrator:getMode` (not `localStorage`). For **internal Host AI** and
 * related P2P policy, prefer ledger-derived flags from the same handler over `mode` alone.
 */
export function getOrchestratorMode(): OrchestratorModeConfig {
  const raw = readRawJson()
  const { config, missingInstanceId, missingPairingCode } = buildConfigFromRaw(raw)
  if (missingInstanceId || missingPairingCode) persistConfig(config)
  return config
}

function validatePeer(p: ConnectedPeer): ConnectedPeer {
  if (!p.instanceId?.trim()) throw new Error('OrchestratorMode: peer.instanceId is required')
  if (!p.deviceName?.trim()) throw new Error('OrchestratorMode: peer.deviceName is required')
  if (p.mode !== 'host' && p.mode !== 'sandbox') {
    throw new Error(`OrchestratorMode: peer.mode must be 'host' or 'sandbox'`)
  }
  if (!p.handshakeId?.trim()) throw new Error('OrchestratorMode: peer.handshakeId is required')
  if (!p.lastSeen?.trim()) throw new Error('OrchestratorMode: peer.lastSeen is required')
  if (p.status !== 'connected' && p.status !== 'disconnected') {
    throw new Error(`OrchestratorMode: peer.status must be 'connected' or 'disconnected'`)
  }
  return {
    instanceId: p.instanceId.trim(),
    deviceName: p.deviceName.trim(),
    mode: p.mode,
    handshakeId: p.handshakeId.trim(),
    lastSeen: p.lastSeen.trim(),
    status: p.status,
  }
}

function validateForWrite(config: OrchestratorModeConfig): OrchestratorModeConfig {
  if (!config || typeof config !== 'object') {
    throw new Error('OrchestratorMode: config is required')
  }
  if (config.mode !== 'host' && config.mode !== 'sandbox') {
    throw new Error(`OrchestratorMode: mode must be 'host' or 'sandbox'`)
  }
  const deviceName = typeof config.deviceName === 'string' ? config.deviceName.trim() : ''
  if (!deviceName) {
    throw new Error('OrchestratorMode: deviceName is required')
  }
  const instanceId = typeof config.instanceId === 'string' ? config.instanceId.trim() : ''
  if (!instanceId) {
    throw new Error('OrchestratorMode: instanceId is required')
  }
  // Pairing code must be 6 decimal digits if present. To support code paths
  // (e.g. setOrchestratorMode from legacy callers / extension) that don't
  // know about pairing codes yet, accept missing/empty by minting a fresh
  // one rather than rejecting — this keeps callers backwards-compatible.
  let pairingCode = typeof config.pairingCode === 'string' ? config.pairingCode.trim() : ''
  if (!pairingCode) pairingCode = generatePairingCode()
  if (!PAIRING_CODE_RE.test(pairingCode)) {
    throw new Error('OrchestratorMode: pairingCode must be 6 decimal digits')
  }
  if (!Array.isArray(config.connectedPeers)) {
    throw new Error('OrchestratorMode: connectedPeers must be an array')
  }
  const connectedPeers = config.connectedPeers.map((p) => validatePeer(p))
  // Preserve the linked topology array (Prompt 4 auto-wire). Structural parse
  // only here — key-locality (INV-6) validation lives in critical-jobs/topology.ts.
  const linked = Array.isArray(config.linked)
    ? (config.linked.filter(isLinkedConfigEntry) as LinkedTopologyConfigEntry[])
    : undefined
  return {
    mode: config.mode, deviceName, instanceId, pairingCode, connectedPeers,
    ...(linked && linked.length > 0 ? { linked } : {}),
  }
}

export function setOrchestratorMode(config: OrchestratorModeConfig): void {
  const before = getOrchestratorMode()
  const normalized = validateForWrite(config)
  persistConfig(normalized)
  if (before.mode !== normalized.mode || before.instanceId !== normalized.instanceId) {
    void import('../internalInference/p2pSession/p2pInferenceSessionManager').then((m) => {
      m.closeAllP2pInferenceSessions(m.P2pSessionLogReason.orchestrator_mode_change)
    })
  }
}

/** Persisted `mode === 'host'`. Do not use alone to deny internal Host AI when the ledger proves Sandbox↔Host. */
export function isHostMode(): boolean {
  return getOrchestratorMode().mode === 'host'
}

/** Persisted `mode === 'sandbox'`. Complement: `shouldMergeHostInternalRowsForGetAvailableModels` in listInference. */
export function isSandboxMode(): boolean {
  return getOrchestratorMode().mode === 'sandbox'
}

export function getInstanceId(): string {
  return getOrchestratorMode().instanceId
}

export function getDeviceName(): string {
  return getOrchestratorMode().deviceName
}

export function setDeviceName(name: string): void {
  const trimmed = typeof name === 'string' ? name.trim() : ''
  if (!trimmed) throw new Error('OrchestratorMode: deviceName cannot be empty')
  const c = getOrchestratorMode()
  setOrchestratorMode({ ...c, deviceName: trimmed })
}

/**
 * Read the persisted 6-digit pairing code (zero-padded). Generates and
 * persists one if the on-disk config predates pairing codes.
 */
export function getPairingCode(): string {
  return getOrchestratorMode().pairingCode
}

/** Internal — replace the persisted pairing code without server registration. */
function setPairingCodeLocal(code: string): void {
  if (!PAIRING_CODE_RE.test(code)) {
    throw new Error('OrchestratorMode: pairingCode must be 6 decimal digits')
  }
  const c = getOrchestratorMode()
  if (c.pairingCode === code) return
  setOrchestratorMode({ ...c, pairingCode: code })
}

// Tracks the last code that was successfully confirmed by the coordination
// service ('inserted' or 'idempotent'). Prevents an HTTP POST on every
// 10 s tryP2PStartup tick once the code is already registered.
// Cleared back to null on collision so the new code is always registered.
let lastRegisteredPairingCode: string | null = null

/**
 * Ensure the currently-persisted pairing code is registered with the
 * coordination service. Safe to call repeatedly (idempotent on the server).
 *
 *   - If the registrar reports a collision, generate a new code and retry up
 *     to MAX_REGISTRATION_ATTEMPTS times. Each successful insert replaces the
 *     prior `(user, *) → instance` row server-side.
 *   - If the registrar is unavailable (no token / network), keep the code and
 *     record status 'pending' (or 'failed' for a definite refusal) with the
 *     reason; a later call retries.
 *
 * Every outcome is recorded in the registration status shown next to the code
 * (getPairingCodeRegistrationStatus); none ends only in a console line.
 *
 * Returns the code that ended up being registered (or attempted last).
 */
export async function ensurePairingCodeRegistered(): Promise<string> {
  let current = getPairingCode()
  if (!pairingCodeRegistrar) return current

  // Skip the network call if this exact code was already confirmed registered.
  if (current === lastRegisteredPairingCode) return current

  for (let attempt = 0; attempt < MAX_REGISTRATION_ATTEMPTS; attempt += 1) {
    let result: PairingCodeRegistrarResult
    try {
      result = await pairingCodeRegistrar(current)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setRegistrationStatus({ state: 'failed', code: current, reason: `registration failed with an error (${msg})` })
      return current
    }
    if (result === 'inserted' || result === 'idempotent') {
      lastRegisteredPairingCode = current  // remember success; skip on next tick
      setRegistrationStatus({ state: 'registered', code: current })
      return current
    }
    if (result !== 'collision') {
      // Not registered now — keep the local code and say why; a later call retries.
      const reason = typeof result === 'object' && result.reason ? result.reason : 'the coordination service is not reachable'
      const retryable = typeof result === 'object' ? result.retryable !== false : true
      setRegistrationStatus({ state: retryable ? 'pending' : 'failed', code: current, reason })
      return current
    }
    // collision — pick a new code and try again; reset cache so the new code
    // is confirmed on the next attempt.
    lastRegisteredPairingCode = null
    const next = generatePairingCode()
    setPairingCodeLocal(next)
    current = next
  }

  setRegistrationStatus({
    state: 'failed',
    code: current,
    reason: `every new code was already in use on this account (${MAX_REGISTRATION_ATTEMPTS} attempts); press Regenerate to try again`,
  })
  return current
}

/**
 * Generate a new pairing code, register it with the coordination service
 * (with collision retry), and persist it. Returns the new code.
 *
 * Local persistence happens before the server roundtrip so even if the
 * registrar is offline the new code takes effect locally; a later
 * `ensurePairingCodeRegistered` will sync it.
 */
export async function regeneratePairingCode(): Promise<string> {
  const fresh = generatePairingCode()
  setPairingCodeLocal(fresh)
  return ensurePairingCodeRegistered()
}

export function addConnectedPeer(peer: ConnectedPeer): void {
  const c = getOrchestratorMode()
  const p = validatePeer(peer)
  const others = c.connectedPeers.filter((x) => x.instanceId !== p.instanceId)
  setOrchestratorMode({ ...c, connectedPeers: [...others, p] })
}

export function removeConnectedPeer(instanceId: string): void {
  const id = typeof instanceId === 'string' ? instanceId.trim() : ''
  if (!id) return
  const c = getOrchestratorMode()
  setOrchestratorMode({
    ...c,
    connectedPeers: c.connectedPeers.filter((p) => p.instanceId !== id),
  })
}

/**
 * Prompt 4 (topology auto-wire): idempotently add one linked-topology entry to
 * the persisted config. Adds only if no entry with the same handshakeId exists.
 */
export function addLinkedTopologyEntry(entry: LinkedTopologyConfigEntry): void {
  const hid = entry.handshakeId.trim()
  if (!hid) return
  const c = getOrchestratorMode()
  const existing = Array.isArray(c.linked) ? c.linked : []
  if (existing.some((e) => e.handshakeId === hid)) {
    // Already wired — idempotent.
    return
  }
  const next: LinkedTopologyConfigEntry[] = [...existing, { ...entry, handshakeId: hid }]
  persistConfig({ ...c, linked: next })
}

/**
 * Prompt 4 (topology auto-wire): remove the linked entry for a handshake (on
 * revoke / expiry). Idempotent: no-op if no matching entry exists.
 * Also invalidates the ingestion-ownership cache so the decision updates
 * within the TTL.
 */
export function removeLinkedTopologyEntry(handshakeId: string): void {
  const hid = typeof handshakeId === 'string' ? handshakeId.trim() : ''
  if (!hid) return
  const c = getOrchestratorMode()
  const existing = Array.isArray(c.linked) ? c.linked : []
  const next = existing.filter((e) => e.handshakeId !== hid)
  if (next.length === existing.length) return // nothing changed
  persistConfig({ ...c, linked: next.length > 0 ? next : undefined } as OrchestratorModeConfig)
  // Eagerly drop the cached topology decision so the next ownership check
  // sees the removal within milliseconds rather than waiting the full TTL.
  try {
    void import('../email/opaqueIngestion').then((m) => m.__resetOpaqueIngestionCacheForTests?.())
  } catch {
    /* best-effort — the TTL will expire naturally */
  }
}

export function updatePeerStatus(
  instanceId: string,
  status: 'connected' | 'disconnected',
): void {
  const id = typeof instanceId === 'string' ? instanceId.trim() : ''
  if (!id) return
  const c = getOrchestratorMode()
  const idx = c.connectedPeers.findIndex((p) => p.instanceId === id)
  if (idx === -1) return
  const next = [...c.connectedPeers]
  next[idx] = { ...next[idx], status }
  setOrchestratorMode({ ...c, connectedPeers: next })
}
