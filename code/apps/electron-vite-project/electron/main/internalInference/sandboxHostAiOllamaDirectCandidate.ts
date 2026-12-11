/**
 * Sandbox-side validation of Host `ollama_direct_*` capability fields — candidate metadata only (no HTTP fetch).
 *
 * GATE (author decision 2026-12-11): the plain-HTTP direct LAN path to another device's model server
 * is permanently off. {@link getSandboxOllamaDirectRouteCandidate} is the single gate every direct
 * selection, probe and use reads (target list, route select, capability merge, chat execution); it
 * never yields a candidate and no candidate is ever stored. Host AI between devices goes through the
 * sealed path only. There is no setting that re-enables it.
 */

import { HOST_AI_ROUTE_KIND_OLLAMA_DIRECT } from './hostAiOllamaDirect'
import { getHostLanIpCandidates } from './hostAiOllamaDirectLanIp'
import type { InternalInferenceCapabilitiesResultWire } from './types'

import { DEFAULT_LLAMACPP_PORT } from '../llm/localLlmPaths'

const DEFAULT_ALLOWED_PORTS = new Set([DEFAULT_LLAMACPP_PORT])

function readAllowedPortsFromEnv(): Set<number> {
  const raw = (process.env.WRDESK_HOST_AI_OLLAMA_DIRECT_ALLOWED_PORTS ?? '').trim()
  if (!raw) return new Set(DEFAULT_ALLOWED_PORTS)
  const next = new Set<number>()
  for (const part of raw.split(',')) {
    const n = parseInt(part.trim(), 10)
    if (Number.isFinite(n) && n > 0 && n <= 65535) next.add(n)
  }
  return next.size > 0 ? next : new Set(DEFAULT_ALLOWED_PORTS)
}

function portExplicitlyAllowed(port: number): boolean {
  return readAllowedPortsFromEnv().has(port)
}

/** Canonical LAN IPv4 addresses on this machine (Sandbox); reused from Host LAN helper — same OS semantics. */
function sandboxLanIpv4Set(): Set<string> {
  return new Set(getHostLanIpCandidates().map((s) => s.trim().toLowerCase()))
}

function normalizeHostname(raw: string): string {
  let h = raw.trim().toLowerCase()
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1)
  }
  return h
}

function isForbiddenLoopbackHostname(h: string): boolean {
  const n = normalizeHostname(h)
  if (n === 'localhost') return true
  if (n === '127.0.0.1') return true
  if (n === '::1') return true
  return false
}

export type SandboxOllamaDirectRouteCandidate = {
  route_kind: typeof HOST_AI_ROUTE_KIND_OLLAMA_DIRECT
  handshake_id: string
  base_url: string
  endpoint_owner_device_id: string
  peer_host_device_id: string
  validated_at_ms: number
}

/** Why every direct candidate is refused — logged on each evaluation. */
export const SANDBOX_DIRECT_PATH_DISABLED_REASON = 'direct_lan_path_disabled_plain_http' as const

/**
 * THE GATE: the sandbox never selects, probes or uses a direct (`ollama_direct`) target on another
 * device. Always `undefined`.
 */
export function getSandboxOllamaDirectRouteCandidate(_handshakeId: string): SandboxOllamaDirectRouteCandidate | undefined {
  return undefined
}

/** Kept for existing test setups; there is nothing to clear. */
export function clearSandboxOllamaDirectRouteCandidatesForTests(): void {}

export type SbxHostAiOllamaDirectSelectedLogPayload = {
  handshake_id: string
  current_device_id: string
  peer_host_device_id: string
  endpoint_owner_device_id: string | undefined
  base_url: string | undefined
  accepted: boolean
  rejected_reason: string | null
  reason: string
}

function logSbxHostAiOllamaDirectSelected(p: SbxHostAiOllamaDirectSelectedLogPayload): void {
  console.log(`[SBX_HOST_AI_OLLAMA_DIRECT_SELECTED] ${JSON.stringify(p)}`)
}

function parseAndValidateDirectBaseUrl(
  baseUrlRaw: string,
  sandboxLan: Set<string>,
): { ok: true; normalizedUrl: string } | { ok: false; rejected_reason: string; reason: string } {
  let u: URL
  try {
    u = new URL(baseUrlRaw)
  } catch {
    return { ok: false, rejected_reason: 'invalid_url', reason: 'url_parse_failed' }
  }
  const proto = u.protocol.toLowerCase()
  if (proto !== 'http:' && proto !== 'https:') {
    return { ok: false, rejected_reason: 'invalid_protocol', reason: `protocol_${proto.replace(':', '') || 'empty'}` }
  }
  const host = u.hostname
  if (!host?.trim()) {
    return { ok: false, rejected_reason: 'missing_host', reason: 'empty_hostname' }
  }
  if (isForbiddenLoopbackHostname(host)) {
    return { ok: false, rejected_reason: 'localhost_or_loopback_host', reason: `host_${normalizeHostname(host)}` }
  }
  const hostNorm = normalizeHostname(host)
  if (hostNorm.includes(':')) {
    /** IPv6 — only block ::1; other v6 not compared to sandbox LAN v4 list without v6 enumeration. */
    if (hostNorm === '::1') {
      return { ok: false, rejected_reason: 'localhost_or_loopback_host', reason: 'ipv6_loopback' }
    }
  } else {
    /** IPv4 or hostname: reject if IPv4 equals a sandbox LAN address from interfaces. */
    if (sandboxLan.has(hostNorm)) {
      return { ok: false, rejected_reason: 'base_url_host_is_sandbox_lan_ip', reason: `host_matches_sandbox_lan_${hostNorm}` }
    }
  }
  let port = u.port ? parseInt(u.port, 10) : NaN
  if (!Number.isFinite(port) || port <= 0) {
    port = proto === 'https:' ? 443 : 80
  }
  if (!portExplicitlyAllowed(port)) {
    return {
      ok: false,
      rejected_reason: 'port_not_allowed',
      reason: `port_${port}_not_in_allowed_set`,
    }
  }
  return { ok: true, normalizedUrl: baseUrlRaw.trim() }
}

/**
 * Core validation logic shared by wire-based and policy-response-based evaluation.
 */
function evaluateSandboxHostAiOllamaDirectCore(p: {
  hid: string
  cur: string
  peer: string
  ownerRaw: string
  baseUrlRaw: string
  avail: boolean
}): void {
  // Whatever the Host advertises, no candidate is stored: the direct LAN path is plain HTTP.
  logSbxHostAiOllamaDirectSelected({
    handshake_id: p.hid,
    current_device_id: p.cur,
    peer_host_device_id: p.peer || '(missing)',
    endpoint_owner_device_id: p.ownerRaw || undefined,
    base_url: p.baseUrlRaw || undefined,
    accepted: false,
    rejected_reason: SANDBOX_DIRECT_PATH_DISABLED_REASON,
    reason: p.avail ? 'host_advertised_direct_ignored' : 'advertisement_off',
  })
}

/**
 * Validates Host `ollama_direct_*` fields and stores an internal route candidate when accepted.
 * Does not GET Ollama; does not affect chat execution.
 */
export function evaluateSandboxHostAiOllamaDirectFromCapabilitiesWire(p: {
  handshakeId: string
  currentDeviceId: string
  peerHostDeviceId: string
  wire: InternalInferenceCapabilitiesResultWire
}): void {
  const w = p.wire
  evaluateSandboxHostAiOllamaDirectCore({
    hid: String(p.handshakeId ?? '').trim(),
    cur: String(p.currentDeviceId ?? '').trim(),
    peer: String(p.peerHostDeviceId ?? '').trim(),
    ownerRaw: typeof w.endpoint_owner_device_id === 'string' ? w.endpoint_owner_device_id.trim() : '',
    baseUrlRaw: typeof w.ollama_direct_base_url === 'string' ? w.ollama_direct_base_url.trim() : '',
    avail: w.ollama_direct_available === true,
  })
}

/**
 * Same validation as {@link evaluateSandboxHostAiOllamaDirectFromCapabilitiesWire} but accepts flat fields
 * sourced from the HTTP policy response (GET /beap/internal-inference-policy) rather than the P2P wire.
 * Called when the P2P capability exchange is unavailable and the policy fallback succeeds.
 */
export function evaluateSandboxHostAiOllamaDirectFromPolicyResponse(p: {
  handshakeId: string
  currentDeviceId: string
  peerHostDeviceId: string
  ollamaDirectAvailable: boolean
  ollamaDirectBaseUrl: string
  endpointOwnerDeviceId: string
}): void {
  evaluateSandboxHostAiOllamaDirectCore({
    hid: String(p.handshakeId ?? '').trim(),
    cur: String(p.currentDeviceId ?? '').trim(),
    peer: String(p.peerHostDeviceId ?? '').trim(),
    ownerRaw: String(p.endpointOwnerDeviceId ?? '').trim(),
    baseUrlRaw: String(p.ollamaDirectBaseUrl ?? '').trim(),
    avail: p.ollamaDirectAvailable === true,
  })
}
