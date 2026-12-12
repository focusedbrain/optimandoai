/**
 * Host vs local vs cloud chat submit: shared formatting and IPC resolution (WR Chat + orchestrator top chat).
 * Do not log prompt/result here.
 */

import { isHostInferenceRouteId, parseAnyHostInferenceModelId } from './hostInferenceRouteIds'

/** Dashboard / top chat: Host AI row (route id or `hostAi` / `section: host`). */
export function isHostInternalChatModelId(
  modelId: string,
  available?: ReadonlyArray<{ name: string; hostAi?: boolean; section?: 'local' | 'host' | 'cloud' }>,
): boolean {
  if (isHostInferenceRouteId(modelId)) return true
  const row = available?.find((m) => m.name === modelId)
  return row?.hostAi === true || row?.section === 'host'
}

export type ChatInferenceKind = 'local_ollama' | 'host_internal' | 'cloud'

type AvailableOrchestratorModel = { id: string; type: 'local' | 'cloud' | 'host_internal' }

/** Orchestrator `getAvailableModels` rows — `local` = Ollama, `cloud` = API providers. */
export function resolveChatInferenceKind(
  selectedModel: string,
  availableModels: AvailableOrchestratorModel[],
): ChatInferenceKind {
  if (!selectedModel) return 'local_ollama'
  if (isHostInferenceRouteId(selectedModel)) return 'host_internal'
  const m = availableModels.find((x) => x.id === selectedModel)
  if (m?.type === 'host_internal') return 'host_internal'
  if (m?.type === 'cloud') return 'cloud'
  return 'local_ollama'
}

/** Host AI between devices runs over the encrypted (sealed) connection only — never plain HTTP on the LAN. */
const HOST_AI_ENCRYPTED_ONLY_TEXT =
  'Host AI · this model route is not available. Host AI between devices runs only over the encrypted connection; use Refresh (↻) in the model menu or pick another model.'

/** Typed codes for a sealed request the peer could not open or refused (relay error ack). */
const SEALED_RPC_PEER_TEXT: Readonly<Record<string, string>> = (() => {
  const keys =
    'The Host could not verify this encrypted request: the pairing keys do not match. Pair the Host again, then select a Host model again here.'
  const clock =
    'The encrypted request was outside its valid time window on the Host. Check that the clocks of both devices are correct, then try again.'
  const broken = 'The Host could not read this encrypted request. Try again; if it keeps failing, update both devices to the same build.'
  return {
    E_SEALED_RPC_NO_HANDSHAKE: 'The Host does not have this pairing. Pair the Host again, then select a Host model again here.',
    E_SEALED_RPC_NO_PEER_KEYS: keys,
    E_SEALED_RPC_NO_LOCAL_KEYS: keys,
    E_SEALED_RPC_SIGNER_MISMATCH: keys,
    E_SEALED_RPC_BAD_SIGNATURE: keys,
    E_SEALED_RPC_DECRYPT_FAILED: keys,
    E_SEALED_RPC_WRONG_RECEIVER: 'The encrypted request reached a device that is not its Host. Pair the Host again, then try again.',
    E_SEALED_RPC_EXPIRED: clock,
    E_SEALED_RPC_NOT_YET_VALID: clock,
    E_SEALED_RPC_MALFORMED: broken,
    E_SEALED_RPC_PURPOSE_MISMATCH: broken,
    E_SEALED_RPC_INVALID_INPUT: broken,
    E_SEALED_RPC_PLAINTEXT_REFUSED: broken,
    E_SEALED_RPC_REJECTED_BY_PEER: broken,
    E_SEALED_RPC_SEAL_FAILED: 'This request could not be encrypted for the Host. Try again; if it keeps failing, pair the Host again.',
    E_SEALED_RPC_REPLAY_STORE_UNAVAILABLE: 'The Host could not record this request (its handshake ledger is busy or unavailable). Try again.',
    E_SEALED_RPC_HANDLER_FAILED: 'The Host failed while handling this request. Try again.',
    E_INGESTION_POLL_RELAY_UNAVAILABLE: 'The coordination relay is not configured on this device, so the Host cannot be reached. Check the relay settings.',
    E_INGESTION_POLL_AUTH: 'The coordination relay refused this device (sign-in expired or not allowed). Sign in again, then try again.',
    E_INGESTION_POLL_PROTOCOL: 'The encrypted request was refused before sending. Update both devices to the same build, then try again.',
    E_INGESTION_POLL_LINK_DOWN: 'The coordination relay could not be reached. Check the network connection, then try again.',
  }
})()

export function formatInternalInferenceErrorCode(
  code: string | undefined,
  messageFallback?: string,
): string {
  const c = (code ?? '').trim()
  const M: Record<string, string> = {
    HOST_INFERENCE_DISABLED:
      'That model is turned off on your Host. On the Host machine, enable AI in settings, or ask your admin.',
    HOST_DIRECT_P2P_UNAVAILABLE:
      'Host AI · P2P unavailable. The Host could not be reached on the current path. Check that the Host is online, then try again, or pick another model here.',
    HOST_NO_ACTIVE_LOCAL_LLM:
      'Host AI · no active model. On the Host, pick an active local Ollama model, then try again, or choose another model here.',
    MODEL_UNAVAILABLE:
      'Host AI · no active model, or the chosen model is missing on the Host. On the Host, pick a working model, or choose another model here.',
    PROVIDER_TIMEOUT: 'The model on your Host took too long. Try a shorter message or a different model.',
    PROVIDER_UNAVAILABLE: 'The model software on your Host (for example Ollama) is not running or not reachable. Check the Host machine.',
    REQUEST_TIMEOUT: 'The request to your Host timed out. Try again.',
    PAYLOAD_TOO_LARGE: 'The request is too large for this model. Shorten the message or remove attachments.',
    POLICY_FORBIDDEN:
      "This request isn't allowed for the Host model you selected. Try a different model or check settings on the Host.",
    OLLAMA_UNAVAILABLE: 'Ollama is not running or not reachable on your Host. Start it on the Host machine and try again.',
    PROBE_AUTH_REJECTED: 'Authentication failed. Re-pair to refresh tokens.',
    PROBE_RATE_LIMITED: 'Host is throttling requests. Try again in a moment.',
    PROBE_HOST_ERROR: 'Host orchestrator returned an error.',
    PROBE_HOST_UNREACHABLE: "Host machine isn't reachable on the network.",
    PROBE_INVALID_RESPONSE: "Host responded but the format wasn't recognized.",
    PROBE_TRANSPORT_NOT_READY:
      'Host AI is still connecting. Wait a moment, use Refresh (↻) in the model menu, or pick another model.',
    PROBE_NO_MODELS: 'Host has no AI models installed.',
    PROBE_OLLAMA_UNAVAILABLE: "Host's local AI provider isn't running.",
    MALFORMED_SERVICE_MESSAGE: 'The request could not be sent. Try again or restart the app.',
    SERVICE_RPC_NOT_SUPPORTED:
      'Host AI · P2P unavailable. Check that the Host is online, on a reachable path, and that firewalls or VPN allow the connection, then try again.',
    INTERNAL_INFERENCE_FAILED: 'The Host could not run this request. Try again or pick a different model.',
    RATE_LIMITED: 'Too many requests to your Host. Wait a moment and try again.',
    REQUEST_EXPIRED: 'The request expired. Try again.',
    PROVIDER_BUSY: 'The model on your Host is busy. Try again in a few seconds.',
    NO_ACTIVE_INTERNAL_HOST_HANDSHAKE: 'No Host is paired for this account. In Settings, pair a Host, then select a Host model again here.',
    /** This device's handshake ledger is not open — never shown as "no Host paired". */
    VAULT_LOCKED: 'Vault locked. The handshake ledger on this device is not open. Sign in and unlock the vault, then try again.',
    E_SEALED_RPC_VAULT_LOCKED:
      'Vault locked on the Host. The Host could not open your encrypted request because its handshake ledger is not open. Unlock the vault on the Host, then try again.',
    ...SEALED_RPC_PEER_TEXT,
    /** Former direct LAN lane (`ollama_direct`, plain HTTP): permanently off; any stale code gets one neutral text. */
    OLLAMA_DIRECT_INVALID_ENDPOINT: HOST_AI_ENCRYPTED_ONLY_TEXT,
    OLLAMA_DIRECT_CHAT_UNREACHABLE: HOST_AI_ENCRYPTED_ONLY_TEXT,
    OLLAMA_DIRECT_MODEL_NOT_FOUND: HOST_AI_ENCRYPTED_ONLY_TEXT,
    HOST_AI_OLLAMA_DIRECT_LANE_NOT_READY: HOST_AI_ENCRYPTED_ONLY_TEXT,
    /** BEAP ingest / top-chat path not ready. */
    HOST_AI_DIRECT_PEER_BEAP_MISSING:
      'Host AI · the encrypted connection to your Host is not available on this pairing. Check that the Host is online, then use Refresh (↻) in the model menu.',
    HOST_INTERNAL_REQUIRES_SANDBOX:
      'Host WR Chat (extension) needs this device to be the sandbox peer in an active internal Host handshake (same rule as Hybrid Search). Use dashboard WR Chat or pick a local/cloud model.',
  }
  if (M[c]) return M[c]!
  const fb = messageFallback?.trim()
  if (fb) return fb
  return "This Host model couldn't complete the request. Try again."
}

export function appendHostAiAttributionLine(answer: string, hostComputerName: string): string {
  const h = (hostComputerName || 'Host').trim() || 'Host'
  return `${answer.trimEnd()}\n\n*Generated by Host AI on ${h}*`
}

export function hostModelDisplayNameFromSelection(args: {
  parsedModel: string | undefined
  targetLabel: string | undefined
}): string {
  const m = args.parsedModel?.trim()
  if (m) return m
  const label = args.targetLabel?.trim()
  if (label && /^host ai\s*·/i.test(label)) {
    return label.replace(/^host ai\s*·\s*/i, '').trim() || 'Model'
  }
  return 'Model'
}

/** Params for Host internal direct P2P completion (`internalInference.requestCompletion`). */
export type HostInternalCompletionParams = {
  /** Model row id (e.g. orchestrator route id) — correlation only; not sent as prompt content. */
  targetId: string
  handshakeId: string
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
  model?: string
  /** Default 120_000 when using `requestCompletion`. */
  timeoutMs?: number
  /** LAN Host Ollama — skip BEAP/P2P when `ollama_direct`. */
  execution_transport?: 'ollama_direct'
}

type InternalInfApi = {
  requestCompletion?: (p: unknown) => Promise<unknown>
  requestHostCompletion?: (p: unknown) => Promise<unknown>
  runHostChat?: (p: unknown) => Promise<unknown>
}

/**
 * Host internal inference submit: prefers `requestCompletion` (STEP 5 payload);
 * falls back to `requestHostCompletion` / `runHostChat` on older preloads.
 */
export function getRequestHostCompletion(
  w: typeof window,
): ((params: HostInternalCompletionParams) => Promise<unknown>) | undefined {
  const inf = w.internalInference as InternalInfApi | undefined
  if (typeof inf?.requestCompletion === 'function') {
    return (params: HostInternalCompletionParams) =>
      inf.requestCompletion!({
        provider: 'host_internal' as const,
        target_id: params.targetId,
        handshake_id: params.handshakeId,
        model: params.model,
        messages: params.messages,
        timeout_ms: params.timeoutMs ?? 120_000,
        stream: false,
        execution_transport: params.execution_transport,
      })
  }
  if (typeof inf?.requestHostCompletion === 'function') {
    return (params: HostInternalCompletionParams) =>
      inf.requestHostCompletion!({
        handshakeId: params.handshakeId,
        messages: params.messages,
        model: params.model,
        timeoutMs: params.timeoutMs,
        execution_transport: params.execution_transport,
      })
  }
  if (typeof inf?.runHostChat === 'function') {
    return (params: HostInternalCompletionParams) =>
      inf.runHostChat!({
        handshakeId: params.handshakeId,
        messages: params.messages,
        model: params.model,
        timeoutMs: params.timeoutMs,
        execution_transport: params.execution_transport,
      })
  }
  return undefined
}
