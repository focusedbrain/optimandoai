// ============================================================================
// WRVault — Typed Electron RPC Layer
// ============================================================================
//
// Replaces the generic ELECTRON_API_PROXY with a strict, typed message
// passing system between extension pages and the background script.
//
// Security properties:
//   - No dynamic endpoint construction — every RPC method maps to exactly
//     one hardcoded URL.
//   - No arbitrary HTTP method — GET / POST / DELETE are fixed per method.
//   - No passthrough of caller-supplied headers.
//   - Payload validated with Zod schemas before dispatch.
//   - Sender validated: only messages from the same extension ID are accepted.
//   - Background script is the only process that holds the launch secret;
//     extension pages never see it.
//
// ============================================================================

import { z } from 'zod'
import type { PairingCodeRegistrationStatus } from '@shared/handshake/pairingCodeRegistration'

/** Keep in sync with `electron/main/llm/types.ts` (`LocalLlmRuntimeInfo`). */
export interface LlmLocalRuntimeInfo {
  classification: 'gpu_capable' | 'gpu_unconfirmed' | 'cpu_likely' | 'unknown'
  summary: string
  evidence?: string
  runtimeObservation?: 'none' | 'recent_warm_loads'
}

// ============================================================================
// §1  RPC Method Registry
// ============================================================================
//
// Each entry defines:
//   method  — stable string identifier (sent as msg.method)
//   schema  — Zod schema for the payload (or z.void() for no payload)
//   route   — the Electron HTTP endpoint (hardcoded, no interpolation)
//   http    — the HTTP method (GET, POST, DELETE)
//   build   — optional function to build the URL from validated params
//             (for routes with path params like /models/:id)
//
// ============================================================================

// ── Database (BackendConfigLightbox) ──

const DbTestConnection = {
  method: 'db.testConnection' as const,
  schema: z.object({
    host: z.string(),
    port: z.number().int().positive(),
    database: z.string(),
    user: z.string(),
    password: z.string().optional(),
    ssl: z.boolean().optional(),
  }),
  http: 'POST' as const,
  route: '/api/db/test-connection',
}

const DbTestDataStats = {
  method: 'db.testDataStats' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/db/test-data-stats',
}

const DbInsertTestData = {
  method: 'db.insertTestData' as const,
  schema: z.object({
    postgresConfig: z.object({
      host: z.string(),
      port: z.number().int().positive(),
      database: z.string(),
      user: z.string(),
      password: z.string().optional(),
      ssl: z.boolean().optional(),
    }),
  }),
  http: 'POST' as const,
  route: '/api/db/insert-test-data',
}

const DbLaunchDbeaver = {
  method: 'db.launchDbeaver' as const,
  schema: z.object({
    postgresConfig: z.object({
      host: z.string(),
      port: z.number().int().positive(),
      database: z.string(),
      user: z.string(),
      password: z.string().optional(),
      ssl: z.boolean().optional(),
    }),
  }),
  http: 'POST' as const,
  route: '/api/db/launch-dbeaver',
}

// ── LLM (LlmSettings) ──

const LlmHardware = {
  method: 'llm.hardware' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/llm/hardware',
}

const LlmStatus = {
  method: 'llm.status' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/llm/status',
}

const LlmCatalog = {
  method: 'llm.catalog' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/llm/catalog',
}

const LlmStart = {
  method: 'llm.start' as const,
  schema: z.void(),
  http: 'POST' as const,
  route: '/api/llm/start',
}

const LlmImportModelFromPicker = {
  method: 'llm.importModelFromPicker' as const,
  schema: z.void(),
  http: 'POST' as const,
  route: '/api/llm/models/import-pick',
}

const LlmDownloadModelFromUrl = {
  method: 'llm.downloadModelFromUrl' as const,
  schema: z.object({ url: z.string().url().max(4000) }),
  http: 'POST' as const,
  route: '/api/llm/models/download-from-url',
}

const LlmCancelModelDownload = {
  method: 'llm.cancelModelDownload' as const,
  schema: z.void(),
  http: 'POST' as const,
  route: '/api/llm/models/download-cancel',
}

const LlmDeleteModel = {
  method: 'llm.deleteModel' as const,
  schema: z.object({ modelId: z.string().min(1).max(200) }),
  http: 'DELETE' as const,
  build: (p: { modelId: string }) => `/api/llm/models/${encodeURIComponent(p.modelId)}`,
}

const LlmActivateModel = {
  method: 'llm.activateModel' as const,
  schema: z.object({ modelId: z.string().min(1).max(200) }),
  http: 'POST' as const,
  route: '/api/llm/models/activate',
}

const LlmPerformance = {
  method: 'llm.performance' as const,
  schema: z.object({ modelId: z.string().min(1).max(200) }),
  http: 'GET' as const,
  build: (p: { modelId: string }) => `/api/llm/performance/${encodeURIComponent(p.modelId)}`,
}

const LlmInstallProgress = {
  method: 'llm.installProgress' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/llm/install-progress',
}

// ── B0: llama-server binary provisioning ──

const LlmBinaryStatus = {
  method: 'llm.binaryStatus' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/llm/binary/status',
}

const LlmInstallLlamaServerBinary = {
  method: 'llm.installLlamaServerBinary' as const,
  schema: z.object({ variant: z.enum(['cpu', 'cuda', 'vulkan']) }),
  http: 'POST' as const,
  route: '/api/llm/binary/install',
}

const LlmBinaryInstallProgress = {
  method: 'llm.binaryInstallProgress' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/llm/binary/install-progress',
}

const LlmCancelBinaryInstall = {
  method: 'llm.cancelBinaryInstall' as const,
  schema: z.void(),
  http: 'POST' as const,
  route: '/api/llm/binary/install-cancel',
}

// ── build038: llama-server inference settings ──

const LlmServerConfigGet = {
  method: 'llm.serverConfigGet' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/llm/server-config',
}

const LlmServerConfigSet = {
  method: 'llm.serverConfigSet' as const,
  schema: z.object({
    ctxMode: z.enum(['standard', 'long', 'max']).optional(),
    parallel: z.union([z.literal(1), z.literal(2), z.literal(4)]).optional(),
    reasoningEnabled: z.boolean().optional(),
  }),
  http: 'POST' as const,
  route: '/api/llm/server-config',
}

const LlmServerRestart = {
  method: 'llm.serverRestart' as const,
  schema: z.void(),
  http: 'POST' as const,
  route: '/api/llm/server-restart',
}

const LlmSetAiExecutionContext = {
  method: 'llm.setAiExecutionContext' as const,
  schema: z.object({
    lane: z.enum(['local', 'ollama_direct', 'beap']),
    model: z.string().min(1).max(512),
    baseUrl: z.string().max(2000).optional(),
    handshakeId: z.string().max(200).optional(),
    peerDeviceId: z.string().max(200).optional(),
    beapReady: z.boolean().optional(),
    ollamaDirectReady: z.boolean().optional(),
    models: z.array(z.string().max(200)).max(500).optional(),
    selectionSource: z.enum(['user', 'auto']).optional(),
    wrchat_origin: z.string().max(64).optional(),
    origin: z.enum(['sidebar_wrchat', 'popup_wrchat', 'agent_box']).optional(),
    agentId: z.string().max(200).optional(),
    boxId: z.string().max(200).optional(),
    modelSource: z
      .enum(['agent_fixed', 'agent_user_selected', 'wrchat_inherited', 'default'])
      .optional(),
  }),
  http: 'POST' as const,
  route: '/api/llm/ai-execution-context',
}

// ── Dashboard ──

const DashboardOpen = {
  method: 'dashboard.open' as const,
  schema: z.void(),
  http: 'POST' as const,
  route: '/api/dashboard/open',
}

const DashboardStatus = {
  method: 'dashboard.status' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/dashboard/status',
}

// ── Orchestrator host / sandbox (Extension Settings) ──

/**
 * Orchestrator mode config returned by GET /api/orchestrator/mode.
 *
 * Shape mirrors a subset of `OrchestratorModeConfig` in
 * `electron/main/orchestrator/orchestratorModeStore.ts`. The HTTP handler
 * (`main.ts` GET `/api/orchestrator/mode`) returns the full object inside
 * `{ ok: true, config }` — this interface intentionally excludes
 * `instanceId` so the extension is type-prevented from rendering the raw
 * UUID. Pairing codes are the only device identifier the extension UI
 * should ever surface to the user; deeper handshake routing happens in the
 * Electron host where the UUID is available.
 */
export interface OrchestratorMode {
  mode: 'host' | 'sandbox'
  deviceName: string
  /** 6-digit decimal pairing code, stored without a dash (e.g. "482917"). */
  pairingCode: string
  connectedPeers: unknown[]
  /** Whether the coordination service has the code on record; absent from older desktop builds. */
  pairingCodeRegistration?: PairingCodeRegistrationStatus
}

/** Full response envelope of `orchestrator.getMode`. */
export type OrchestratorGetModeResponse =
  | { ok: true; config: OrchestratorMode }
  | { ok: false; error?: string }

const OrchestratorGetMode = {
  method: 'orchestrator.getMode' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/orchestrator/mode',
}

const OrchestratorSetMode = {
  method: 'orchestrator.setMode' as const,
  schema: z
    .object({
      mode: z.enum(['host', 'sandbox']),
      deviceName: z.string().optional(),
      instanceId: z.string().optional(),
      pairingCode: z.string().optional(),
      connectedPeers: z.array(z.unknown()).optional(),
    })
    .passthrough(),
  http: 'POST' as const,
  route: '/api/orchestrator/mode',
}

/**
 * Rotate this device's 6-digit pairing code. Returns the new code; the
 * old code is invalidated server-side (subsequent resolve calls return
 * 404). Idempotent local persistence — even if the coordination service
 * is unreachable the new code takes effect locally.
 */
export type OrchestratorRegeneratePairingCodeResponse =
  | { ok: true; pairingCode: string; pairingCodeRegistration?: PairingCodeRegistrationStatus }
  | { ok: false; error?: string }

const OrchestratorRegeneratePairingCode = {
  method: 'orchestrator.regeneratePairingCode' as const,
  schema: z.void(),
  http: 'POST' as const,
  route: '/api/orchestrator/regenerate-pairing-code',
}

// ── Custom WR Chat modes (shared main-process store) ──

const customModeDraftSchema = z
  .object({
    name: z.string().optional(),
    description: z.string().optional(),
    icon: z.string().optional(),
    modelProvider: z.string().optional(),
    modelName: z.string().optional(),
    endpoint: z.string().optional(),
    sessionId: z.string().nullable().optional(),
    sessionMode: z.enum(['shared', 'dedicated', 'fresh']).optional(),
    searchFocus: z.string().optional(),
    ignoreInstructions: z.string().optional(),
    intervalSeconds: z.number().nullable().optional(),
    metadata: z.record(z.unknown()).optional(),
  })
  .passthrough()

const CustomModesList = {
  method: 'customModes.list' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/custom-modes',
}

const CustomModesGetMigrationStatus = {
  method: 'customModes.getMigrationStatus' as const,
  schema: z.void(),
  http: 'GET' as const,
  route: '/api/custom-modes/migration-status',
}

const CustomModesCreate = {
  method: 'customModes.create' as const,
  schema: z.object({ draft: customModeDraftSchema }),
  http: 'POST' as const,
  route: '/api/custom-modes',
}

const CustomModesUpdate = {
  method: 'customModes.update' as const,
  schema: z.object({
    id: z.string().min(1).max(200),
    patch: customModeDraftSchema,
  }),
  http: 'PATCH' as const,
  build: (p: { id: string }) => `/api/custom-modes/${encodeURIComponent(p.id)}`,
}

const CustomModesDelete = {
  method: 'customModes.delete' as const,
  schema: z.object({ id: z.string().min(1).max(200) }),
  http: 'DELETE' as const,
  build: (p: { id: string }) => `/api/custom-modes/${encodeURIComponent(p.id)}`,
}

const CustomModesImport = {
  method: 'customModes.import' as const,
  schema: z.object({
    modes: z.array(z.record(z.unknown())).max(500),
    origin: z.enum(['dashboard', 'extension']),
  }),
  http: 'POST' as const,
  route: '/api/custom-modes/import',
}

// Pairing-code resolution intentionally has no extension-facing RPC. The 6-digit
// code is forwarded through the existing handshake initiate / buildForDownload IPC
// (`counterparty_pairing_code`) and resolved on the Electron side via the
// coordination service, keeping the OIDC token off the renderer.

// ============================================================================
// §2  Full Registry + Type Extraction
// ============================================================================

const RPC_REGISTRY = [
  DbTestConnection,
  DbTestDataStats,
  DbInsertTestData,
  DbLaunchDbeaver,
  LlmHardware,
  LlmStatus,
  LlmCatalog,
  LlmStart,
  LlmImportModelFromPicker,
  LlmDownloadModelFromUrl,
  LlmCancelModelDownload,
  LlmDeleteModel,
  LlmActivateModel,
  LlmPerformance,
  LlmInstallProgress,
  LlmBinaryStatus,
  LlmInstallLlamaServerBinary,
  LlmBinaryInstallProgress,
  LlmCancelBinaryInstall,
  LlmServerConfigGet,
  LlmServerConfigSet,
  LlmServerRestart,
  LlmSetAiExecutionContext,
  DashboardOpen,
  DashboardStatus,
  OrchestratorGetMode,
  OrchestratorSetMode,
  OrchestratorRegeneratePairingCode,
  CustomModesList,
  CustomModesGetMigrationStatus,
  CustomModesCreate,
  CustomModesUpdate,
  CustomModesDelete,
  CustomModesImport,
] as const

type RpcDef = (typeof RPC_REGISTRY)[number]
export type RpcMethod = RpcDef['method']

/** Build a lookup map: method → definition.  Used by the background handler. */
const REGISTRY_MAP = new Map<string, RpcDef>(
  RPC_REGISTRY.map(d => [d.method, d])
)

// ============================================================================
// §3  Message Types (wire format)
// ============================================================================

/** Message sent from extension page → background script. */
export interface ElectronRpcRequest {
  type: 'ELECTRON_RPC'
  method: RpcMethod
  params?: unknown
  timeout?: number
}

/** Response from background script → extension page. */
export interface ElectronRpcResponse {
  success: boolean
  status?: number
  data?: unknown
  error?: string
}

// ============================================================================
// §4  Background Handler (called from chrome.runtime.onMessage)
// ============================================================================

/**
 * Handle an incoming ELECTRON_RPC message in the background script.
 *
 * Security checks (in order):
 *   1. Sender must be this extension (sender.id === chrome.runtime.id)
 *   2. Method must exist in the registry (no arbitrary strings)
 *   3. Payload must pass the Zod schema for that method
 *   4. URL is built from hardcoded route, not from caller input
 *   5. Launch secret injected by this function, never exposed to caller
 *
 * @returns true if the message was handled (keeps channel open for async)
 */
/**
 * Core RPC dispatch (registry lookup, schema validation, localhost fetch).
 * Used by MV3 background (`handleElectronRpc`) and dashboard chrome shim.
 */
export async function executeElectronRpcRequest(
  msg: Pick<ElectronRpcRequest, 'method' | 'params' | 'timeout'>,
  launchSecret: string | null,
  electronBaseUrl: string,
): Promise<ElectronRpcResponse> {
  const def = REGISTRY_MAP.get(msg.method)
  if (!def) {
    console.warn(`[RPC] Rejected: unknown method "${msg.method}"`)
    return { success: false, error: `Unknown RPC method: ${msg.method}` }
  }

  let validatedParams: unknown = undefined
  if ('parse' in def.schema && def.schema !== z.void()) {
    const result = (def.schema as z.ZodType).safeParse(msg.params)
    if (!result.success) {
      const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
      console.warn(
        `[RPC] Rejected: schema validation failed for "${msg.method}": ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.code}`).join('; ')}`,
      )
      return { success: false, error: `Invalid params: ${issues}` }
    }
    validatedParams = result.data
  }

  try {
    let url: string
    if ('build' in def && typeof def.build === 'function') {
      url = `${electronBaseUrl}${(def.build as (p: unknown) => string)(validatedParams)}`
    } else if ('route' in def) {
      url = `${electronBaseUrl}${(def as { route: string }).route}`
    } else {
      return { success: false, error: 'Internal: no route defined' }
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (launchSecret) {
      headers['X-Launch-Secret'] = launchSecret
    }

    const fetchOptions: RequestInit = {
      method: def.http,
      headers,
      signal: AbortSignal.timeout(msg.timeout ?? 15000),
    }

    if (def.http !== 'GET' && def.http !== 'DELETE' && validatedParams !== undefined) {
      if (def.http === 'PATCH' && def.method === 'customModes.update') {
        const p = validatedParams as { id?: string; patch?: unknown }
        fetchOptions.body = JSON.stringify({ patch: p.patch ?? {} })
      } else {
        fetchOptions.body = JSON.stringify(validatedParams)
      }
    }
    if (def.http === 'POST' && validatedParams !== undefined) {
      fetchOptions.body = JSON.stringify(validatedParams)
    }

    const response = await fetch(url, fetchOptions)
    const text = await response.text()
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }

    return {
      success: response.ok,
      status: response.status,
      data,
      error: response.ok ? undefined : `HTTP ${response.status}`,
    }
  } catch (e: unknown) {
    const error = e instanceof Error ? e.message : String(e)
    console.error(`[RPC] Error in "${msg.method}":`, error)
    return { success: false, error }
  }
}

export function handleElectronRpc(
  msg: ElectronRpcRequest,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: ElectronRpcResponse) => void,
  launchSecret: string | null,
  electronBaseUrl: string,
): boolean {
  // ── Gate 1: Sender validation ──
  if (sender.id !== chrome.runtime.id) {
    console.warn(`[RPC] Rejected: sender.id=${sender.id} !== ${chrome.runtime.id}`)
    sendResponse({ success: false, error: 'Forbidden: sender not trusted' })
    return true
  }

  void executeElectronRpcRequest(msg, launchSecret, electronBaseUrl).then(sendResponse)
  return true // Keep channel open for async response
}

// ============================================================================
// §5  Client Helper (used by extension pages)
// ============================================================================

/**
 * Call an Electron RPC method from an extension page.
 *
 * This replaces the old `electronApiCall()` function.  The endpoint is
 * specified by method name, not by URL string.  The background script
 * resolves the method to a hardcoded URL.
 *
 * @example
 *   const result = await electronRpc('db.testConnection', { host: 'localhost', port: 5432, ... })
 *   const stats = await electronRpc('db.testDataStats')
 */
export async function electronRpc<M extends RpcMethod>(
  method: M,
  params?: unknown,
  timeout?: number,
): Promise<ElectronRpcResponse> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return { success: false, error: 'Chrome runtime not available' }
  }

  return new Promise<ElectronRpcResponse>((resolve) => {
    const timer = setTimeout(() => {
      resolve({ success: false, error: 'RPC timeout' })
    }, (timeout ?? 15000) + 2000)

    chrome.runtime.sendMessage(
      {
        type: 'ELECTRON_RPC',
        method,
        params,
        timeout,
      } satisfies ElectronRpcRequest,
      (result: ElectronRpcResponse | undefined) => {
        clearTimeout(timer)
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message })
        } else if (result) {
          resolve(result)
        } else {
          resolve({ success: false, error: 'Empty response from background' })
        }
      },
    )
  })
}
