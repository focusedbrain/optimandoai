/**
 * Host-side advertisement of the direct LAN model server (`ollama_direct`).
 *
 * Author decision 2026-12-11: inference between devices never travels as plain HTTP. The Host no
 * longer advertises a direct LAN endpoint to its peers: {@link buildHostOllamaDirectAdvertisement}
 * always returns `available: false` with no URL or LAN address, and probes nothing. The rest of this
 * module is unreachable and kept for a separate cleanup.
 */

import { getInstanceId } from '../orchestrator/orchestratorModeStore'
import { InternalInferenceErrorCode } from './errors'
import { buildHostOllamaDirectBaseUrl, selectHostLanIpForPeer } from './hostAiOllamaDirectLanIp'
import {
  fetchLlamacppModelsJson,
  normalizeHostLoopbackOllamaBaseUrl,
  parseLlamacppModelsBody,
} from './hostAiOllamaNativeDiscovery'
import { localLlmManager } from '../llm/local-llm-manager'

export type HostOllamaDirectAdvertisement = {
  transport: 'ollama_direct'
  available: boolean
  base_url: string | null
  host_lan_ip: string | null
  endpoint_owner_device_id: string
  models_count: number
  error_code: string | null
  source: 'host_network_interfaces'
  created_at: string
  /** When LAN responds OK but `/api/tags` has zero models — not policy_disabled. */
  classification?: 'no_models'
}

export type HostOllamaDirectAdvertisementOpts = {
  peer_device_id?: string | null
  /**
   * When set (e.g. after Host loopback `/v1/models` for caps build), reused so we do not duplicate the localhost probe.
   * Must correspond to `GET` against {@link normalizeHostLoopbackOllamaBaseUrl}(manager URL) — i.e. `127.0.0.1:<port>/v1/models`.
   */
  localTagsPrefetch?: { ok: boolean; json: unknown | null }
}

/** Logged on every (non-)advertisement. */
export const HOST_DIRECT_ADVERTISEMENT_DISABLED_REASON = 'direct_lan_path_disabled_plain_http' as const

function isoNow(): string {
  return new Date().toISOString()
}

export function logHostAiOllamaDirectAdvertisement(payload: {
  current_device_id: string
  peer_device_id: string | null
  selected_host_lan_ip: string | null
  base_url: string | null
  local_ollama_ok: boolean
  lan_ollama_ok: boolean
  local_models_count: number
  lan_models_count: number
  advertised: boolean
  error_code: string | null
  reason: string
}): void {
  console.log(`[HOST_AI_OLLAMA_DIRECT_ADVERTISEMENT] ${JSON.stringify(payload)}`)
}

/**
 * Always "not advertised": the Host never publishes a direct LAN URL (`http://<Host LAN IPv4>:port`)
 * to a peer. Probes nothing.
 */
export async function buildHostOllamaDirectAdvertisement(
  peerIp?: string | null,
  opts?: HostOllamaDirectAdvertisementOpts,
): Promise<HostOllamaDirectAdvertisement> {
  const currentDeviceId = getInstanceId().trim()
  const peerDeviceId =
    opts?.peer_device_id != null && String(opts.peer_device_id).trim()
      ? String(opts.peer_device_id).trim()
      : null

  // The direct LAN path is permanently off: never publish a LAN URL or address to a peer.
  logHostAiOllamaDirectAdvertisement({
    current_device_id: currentDeviceId,
    peer_device_id: peerDeviceId,
    selected_host_lan_ip: null,
    base_url: null,
    local_ollama_ok: false,
    lan_ollama_ok: false,
    local_models_count: 0,
    lan_models_count: 0,
    advertised: false,
    error_code: null,
    reason: HOST_DIRECT_ADVERTISEMENT_DISABLED_REASON,
  })
  return {
    transport: 'ollama_direct',
    available: false,
    base_url: null,
    host_lan_ip: null,
    endpoint_owner_device_id: currentDeviceId,
    models_count: 0,
    error_code: null,
    source: 'host_network_interfaces',
    created_at: isoNow(),
  }

}

/**
 * DEAD CODE — the former LAN advertisement, no longer called since the direct LAN path was closed
 * (author decision 2026-12-11). Kept for the separate cleanup.
 */
async function buildHostOllamaDirectLanAdvertisementRetired(
  peerIp: string | null | undefined,
  opts: HostOllamaDirectAdvertisementOpts | undefined,
  currentDeviceId: string,
  peerDeviceId: string | null,
): Promise<HostOllamaDirectAdvertisement> {

  const loopBase = normalizeHostLoopbackOllamaBaseUrl(localLlmManager.getBaseUrl())

  const localFetch = opts?.localTagsPrefetch
    ? { ok: opts.localTagsPrefetch.ok, json: opts.localTagsPrefetch.json }
    : await fetchLlamacppModelsJson(loopBase)

  const localParsed = parseLlamacppModelsBody(localFetch.ok ? localFetch.json : null)
  const localModelsCount = localParsed.rawCount
  const localOk = Boolean(localFetch.ok && localFetch.json != null)

  if (!localOk) {
    const adv: HostOllamaDirectAdvertisement = {
      transport: 'ollama_direct',
      available: false,
      base_url: null,
      host_lan_ip: null,
      endpoint_owner_device_id: currentDeviceId,
      models_count: 0,
      error_code: InternalInferenceErrorCode.OLLAMA_LOCAL_UNREACHABLE,
      source: 'host_network_interfaces',
      created_at: isoNow(),
    }
    logHostAiOllamaDirectAdvertisement({
      current_device_id: currentDeviceId,
      peer_device_id: peerDeviceId,
      selected_host_lan_ip: null,
      base_url: null,
      local_ollama_ok: false,
      lan_ollama_ok: false,
      local_models_count: localModelsCount,
      lan_models_count: 0,
      advertised: false,
      error_code: InternalInferenceErrorCode.OLLAMA_LOCAL_UNREACHABLE,
      reason: 'ollama_local_unreachable',
    })
    return adv
  }

  const hostLanIp = selectHostLanIpForPeer(peerIp)
  const lanBase = buildHostOllamaDirectBaseUrl(peerIp)

  if (!hostLanIp || !lanBase) {
    const adv: HostOllamaDirectAdvertisement = {
      transport: 'ollama_direct',
      available: false,
      base_url: null,
      host_lan_ip: null,
      endpoint_owner_device_id: currentDeviceId,
      models_count: 0,
      error_code: InternalInferenceErrorCode.OLLAMA_LAN_NOT_REACHABLE,
      source: 'host_network_interfaces',
      created_at: isoNow(),
    }
    logHostAiOllamaDirectAdvertisement({
      current_device_id: currentDeviceId,
      peer_device_id: peerDeviceId,
      selected_host_lan_ip: null,
      base_url: null,
      local_ollama_ok: true,
      lan_ollama_ok: false,
      local_models_count: localModelsCount,
      lan_models_count: 0,
      advertised: false,
      error_code: InternalInferenceErrorCode.OLLAMA_LAN_NOT_REACHABLE,
      reason: 'no_host_lan_ipv4_candidate',
    })
    return adv
  }

  const lanModelsCount = localModelsCount
  const lanOk = localOk

  const classification: 'no_models' | undefined = lanModelsCount === 0 ? 'no_models' : undefined

  const adv: HostOllamaDirectAdvertisement = {
    transport: 'ollama_direct',
    available: true,
    base_url: lanBase,
    host_lan_ip: hostLanIp,
    endpoint_owner_device_id: currentDeviceId,
    models_count: lanModelsCount,
    error_code: null,
    source: 'host_network_interfaces',
    created_at: isoNow(),
    ...(classification ? { classification } : {}),
  }

  logHostAiOllamaDirectAdvertisement({
    current_device_id: currentDeviceId,
    peer_device_id: peerDeviceId,
    selected_host_lan_ip: hostLanIp,
    base_url: lanBase,
    local_ollama_ok: true,
    lan_ollama_ok: lanOk,
    local_models_count: localModelsCount,
    lan_models_count: lanModelsCount,
    advertised: true,
    error_code: null,
    reason:
      classification === 'no_models'
        ? 'ollama_direct_ready_empty_tags'
        : 'ollama_direct_ready',
  })

  return adv
}
