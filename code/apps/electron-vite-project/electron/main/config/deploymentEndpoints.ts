/**
 * Deployment endpoints: coordination relay (HTTP + WebSocket) and the OIDC issuer / client id.
 *
 * Self-hosted installations point the app at their own relay and Keycloak. Values are resolved
 * per field, first match wins:
 *
 *   1. environment variable (see {@link DEPLOYMENT_ENDPOINT_ENV})
 *   2. settings file `deployment-endpoints.json` in Electron userData
 *      (path overridable with WRDESK_DEPLOYMENT_CONFIG_FILE), e.g.
 *        { "coordinationUrl": "https://relay.example.org",
 *          "coordinationWsUrl": "wss://relay.example.org/beap/ws",
 *          "oidcIssuer": "https://id.example.org/realms/wrdesk",
 *          "oidcClientId": "wrdesk-orchestrator" }
 *   3. production defaults ({@link PRODUCTION_DEPLOYMENT_ENDPOINTS})
 *
 * If only the coordination URL is overridden, the WebSocket URL is derived from it
 * (`https://host/...` → `wss://host/beap/ws`). Invalid values are ignored with a warning.
 * There is no UI for this yet.
 */

import fs from 'fs'
import path from 'path'
import { app } from 'electron'

export interface DeploymentEndpoints {
  coordinationUrl: string
  coordinationWsUrl: string
  oidcIssuer: string
  oidcClientId: string
}

export type DeploymentEndpointKey = keyof DeploymentEndpoints
export type DeploymentEndpointSource = 'env' | 'file' | 'derived' | 'default'

export interface ResolvedDeploymentEndpoints {
  values: DeploymentEndpoints
  sources: Record<DeploymentEndpointKey, DeploymentEndpointSource>
  /** Human-readable reasons for ignored values (never contains secrets; these are public URLs/ids). */
  warnings: string[]
}

export const PRODUCTION_DEPLOYMENT_ENDPOINTS: Readonly<DeploymentEndpoints> = Object.freeze({
  coordinationUrl: 'https://relay.optirando.com',
  coordinationWsUrl: 'wss://relay.optirando.com/beap/ws',
  oidcIssuer: 'https://auth.optirando.com/realms/wrdesk',
  oidcClientId: 'wrdesk-orchestrator',
})

export const DEPLOYMENT_ENDPOINT_ENV: Readonly<Record<DeploymentEndpointKey, string>> = Object.freeze({
  coordinationUrl: 'WRDESK_COORDINATION_URL',
  coordinationWsUrl: 'WRDESK_COORDINATION_WS_URL',
  oidcIssuer: 'WRDESK_OIDC_ISSUER',
  oidcClientId: 'WRDESK_OIDC_CLIENT_ID',
})

export const DEPLOYMENT_CONFIG_FILE_ENV = 'WRDESK_DEPLOYMENT_CONFIG_FILE'
export const DEPLOYMENT_CONFIG_FILE_NAME = 'deployment-endpoints.json'

const KEYS: DeploymentEndpointKey[] = ['coordinationUrl', 'coordinationWsUrl', 'oidcIssuer', 'oidcClientId']

function normalizeUrl(raw: string, allowedProtocols: string[]): string | null {
  try {
    const u = new URL(raw.trim())
    if (!allowedProtocols.includes(u.protocol)) return null
    if (u.username || u.password) return null
    return u.toString().replace(/\/+$/, '')
  } catch {
    return null
  }
}

function normalizeValue(key: DeploymentEndpointKey, raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s) return null
  switch (key) {
    case 'coordinationUrl':
    case 'oidcIssuer':
      return normalizeUrl(s, ['https:', 'http:'])
    case 'coordinationWsUrl':
      return normalizeUrl(s, ['wss:', 'ws:'])
    case 'oidcClientId':
      return /^[A-Za-z0-9._:-]{1,128}$/.test(s) ? s : null
  }
}

/** `https://relay.example.org[/x]` → `wss://relay.example.org/beap/ws` */
export function deriveCoordinationWsUrl(coordinationUrl: string): string {
  const u = new URL(coordinationUrl)
  const proto = u.protocol === 'http:' ? 'ws:' : 'wss:'
  return `${proto}//${u.host}/beap/ws`
}

/**
 * Pure resolver (no I/O): environment map + parsed settings-file object → endpoints.
 */
export function resolveDeploymentEndpoints(
  env: Record<string, string | undefined>,
  fileSettings: Record<string, unknown> | null,
): ResolvedDeploymentEndpoints {
  const values: DeploymentEndpoints = { ...PRODUCTION_DEPLOYMENT_ENDPOINTS }
  const sources = {} as Record<DeploymentEndpointKey, DeploymentEndpointSource>
  const warnings: string[] = []

  for (const key of KEYS) {
    sources[key] = 'default'
    const envName = DEPLOYMENT_ENDPOINT_ENV[key]
    const envRaw = env[envName]
    if (typeof envRaw === 'string' && envRaw.trim() !== '') {
      const v = normalizeValue(key, envRaw)
      if (v) {
        values[key] = v
        sources[key] = 'env'
        continue
      }
      warnings.push(`${envName} is not a valid value for ${key}; ignored`)
    }
    if (fileSettings && Object.prototype.hasOwnProperty.call(fileSettings, key)) {
      const v = normalizeValue(key, fileSettings[key])
      if (v) {
        values[key] = v
        sources[key] = 'file'
        continue
      }
      warnings.push(`${DEPLOYMENT_CONFIG_FILE_NAME}: "${key}" is not a valid value; ignored`)
    }
  }

  if (sources.coordinationWsUrl === 'default' && sources.coordinationUrl !== 'default') {
    values.coordinationWsUrl = deriveCoordinationWsUrl(values.coordinationUrl)
    sources.coordinationWsUrl = 'derived'
  }

  return { values, sources, warnings }
}

/** Settings-file path: WRDESK_DEPLOYMENT_CONFIG_FILE, else `<userData>/deployment-endpoints.json`. */
export function getDeploymentConfigFilePath(env: Record<string, string | undefined> = process.env): string | null {
  const explicit = env[DEPLOYMENT_CONFIG_FILE_ENV]?.trim()
  if (explicit) return explicit
  try {
    const dir = app?.getPath ? app.getPath('userData') : null
    return dir ? path.join(dir, DEPLOYMENT_CONFIG_FILE_NAME) : null
  } catch {
    return null
  }
}

export function readDeploymentConfigFile(filePath: string | null): {
  settings: Record<string, unknown> | null
  warning: string | null
} {
  if (!filePath) return { settings: null, warning: null }
  try {
    if (!fs.existsSync(filePath)) return { settings: null, warning: null }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { settings: null, warning: `${filePath}: expected a JSON object; ignored` }
    }
    return { settings: parsed as Record<string, unknown>, warning: null }
  } catch (e) {
    return { settings: null, warning: `${filePath}: could not be read (${(e as Error).message}); ignored` }
  }
}

let cached: ResolvedDeploymentEndpoints | null = null

/**
 * Effective endpoints for this process. The settings file is read once; call
 * {@link resetDeploymentEndpointsCache} after changing it (tests, future UI).
 */
export function getResolvedDeploymentEndpoints(): ResolvedDeploymentEndpoints {
  if (cached) return cached
  const { settings, warning } = readDeploymentConfigFile(getDeploymentConfigFilePath())
  const resolved = resolveDeploymentEndpoints(process.env, settings)
  if (warning) resolved.warnings.unshift(warning)
  for (const w of resolved.warnings) console.warn('[DEPLOYMENT-ENDPOINTS]', w)
  const overridden = KEYS.filter((k) => resolved.sources[k] !== 'default')
  if (overridden.length > 0) {
    console.log(
      '[DEPLOYMENT-ENDPOINTS] Non-default endpoints:',
      overridden.map((k) => `${k}=${resolved.values[k]} (${resolved.sources[k]})`).join(', '),
    )
  }
  cached = resolved
  return resolved
}

export function getDeploymentEndpoints(): DeploymentEndpoints {
  return getResolvedDeploymentEndpoints().values
}

export function resetDeploymentEndpointsCache(): void {
  cached = null
}
