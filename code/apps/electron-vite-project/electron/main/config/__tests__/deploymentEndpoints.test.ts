import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEPLOYMENT_CONFIG_FILE_ENV,
  DEPLOYMENT_ENDPOINT_ENV,
  PRODUCTION_DEPLOYMENT_ENDPOINTS,
  getDeploymentEndpoints,
  getResolvedDeploymentEndpoints,
  resetDeploymentEndpointsCache,
  resolveDeploymentEndpoints,
} from '../deploymentEndpoints'
import { oidc } from '../../../../src/auth/oidcConfig'
import { DEFAULT_P2P_CONFIG, getP2PConfig, readStoredP2PConfig, upsertP2PConfig } from '../../p2p/p2pConfig'

const ALL_ENV = [...Object.values(DEPLOYMENT_ENDPOINT_ENV), DEPLOYMENT_CONFIG_FILE_ENV]

describe('resolveDeploymentEndpoints (pure)', () => {
  it('uses the production values when nothing is configured', () => {
    const r = resolveDeploymentEndpoints({}, null)
    expect(r.values).toEqual(PRODUCTION_DEPLOYMENT_ENDPOINTS)
    expect(Object.values(r.sources).every((s) => s === 'default')).toBe(true)
    expect(r.warnings).toEqual([])
  })

  it('production defaults are the current hosts', () => {
    expect(PRODUCTION_DEPLOYMENT_ENDPOINTS).toEqual({
      coordinationUrl: 'https://relay.optirando.com',
      coordinationWsUrl: 'wss://relay.optirando.com/beap/ws',
      oidcIssuer: 'https://auth.optirando.com/realms/wrdesk',
      oidcClientId: 'wrdesk-orchestrator',
    })
  })

  it('environment overrides every field', () => {
    const r = resolveDeploymentEndpoints(
      {
        WRDESK_COORDINATION_URL: 'https://relay.example.org/',
        WRDESK_COORDINATION_WS_URL: 'wss://ws.example.org/beap/ws',
        WRDESK_OIDC_ISSUER: 'https://id.example.org/realms/acme/',
        WRDESK_OIDC_CLIENT_ID: 'acme-desk',
      },
      null,
    )
    expect(r.values).toEqual({
      coordinationUrl: 'https://relay.example.org',
      coordinationWsUrl: 'wss://ws.example.org/beap/ws',
      oidcIssuer: 'https://id.example.org/realms/acme',
      oidcClientId: 'acme-desk',
    })
    expect(r.sources).toEqual({
      coordinationUrl: 'env',
      coordinationWsUrl: 'env',
      oidcIssuer: 'env',
      oidcClientId: 'env',
    })
  })

  it('settings file overrides defaults, environment overrides the file', () => {
    const r = resolveDeploymentEndpoints(
      { WRDESK_OIDC_CLIENT_ID: 'from-env' },
      {
        coordinationUrl: 'https://relay.file.example',
        coordinationWsUrl: 'wss://relay.file.example/beap/ws',
        oidcIssuer: 'https://id.file.example/realms/x',
        oidcClientId: 'from-file',
      },
    )
    expect(r.values.coordinationUrl).toBe('https://relay.file.example')
    expect(r.values.coordinationWsUrl).toBe('wss://relay.file.example/beap/ws')
    expect(r.values.oidcIssuer).toBe('https://id.file.example/realms/x')
    expect(r.values.oidcClientId).toBe('from-env')
    expect(r.sources.oidcClientId).toBe('env')
    expect(r.sources.oidcIssuer).toBe('file')
  })

  it('derives the WebSocket URL when only the coordination URL is overridden', () => {
    expect(resolveDeploymentEndpoints({ WRDESK_COORDINATION_URL: 'https://relay.example.org' }, null).values.coordinationWsUrl).toBe(
      'wss://relay.example.org/beap/ws',
    )
    const local = resolveDeploymentEndpoints({}, { coordinationUrl: 'http://192.168.1.20:51249' })
    expect(local.values.coordinationWsUrl).toBe('ws://192.168.1.20:51249/beap/ws')
    expect(local.sources.coordinationWsUrl).toBe('derived')
  })

  it('ignores invalid values with a warning and keeps the default', () => {
    const r = resolveDeploymentEndpoints(
      {
        WRDESK_COORDINATION_URL: 'ftp://relay.example.org',
        WRDESK_COORDINATION_WS_URL: 'https://not-a-websocket.example',
        WRDESK_OIDC_ISSUER: 'not a url',
        WRDESK_OIDC_CLIENT_ID: 'has spaces in it',
      },
      { oidcIssuer: 42 },
    )
    expect(r.values).toEqual(PRODUCTION_DEPLOYMENT_ENDPOINTS)
    expect(r.warnings.length).toBe(5)
  })

  it('rejects URLs carrying credentials', () => {
    const r = resolveDeploymentEndpoints({ WRDESK_OIDC_ISSUER: 'https://user:pw@id.example.org/realms/x' }, null)
    expect(r.values.oidcIssuer).toBe(PRODUCTION_DEPLOYMENT_ENDPOINTS.oidcIssuer)
    expect(r.warnings.join(' ')).not.toContain('pw')
  })
})

describe('getResolvedDeploymentEndpoints (environment + settings file)', () => {
  const saved: Record<string, string | undefined> = {}
  let dir: string

  beforeEach(() => {
    for (const k of ALL_ENV) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrdesk-deploy-'))
    resetDeploymentEndpointsCache()
  })

  afterEach(() => {
    for (const k of ALL_ENV) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    fs.rmSync(dir, { recursive: true, force: true })
    resetDeploymentEndpointsCache()
  })

  it('reads the settings file named by WRDESK_DEPLOYMENT_CONFIG_FILE', () => {
    const file = path.join(dir, 'deployment-endpoints.json')
    fs.writeFileSync(file, JSON.stringify({ coordinationUrl: 'https://relay.selfhosted.test', oidcIssuer: 'https://id.selfhosted.test/realms/r' }))
    process.env[DEPLOYMENT_CONFIG_FILE_ENV] = file
    const r = getResolvedDeploymentEndpoints()
    expect(r.values.coordinationUrl).toBe('https://relay.selfhosted.test')
    expect(r.values.coordinationWsUrl).toBe('wss://relay.selfhosted.test/beap/ws')
    expect(r.values.oidcIssuer).toBe('https://id.selfhosted.test/realms/r')
    expect(r.values.oidcClientId).toBe('wrdesk-orchestrator')
  })

  it('falls back to defaults when the settings file is missing or malformed', () => {
    process.env[DEPLOYMENT_CONFIG_FILE_ENV] = path.join(dir, 'missing.json')
    expect(getDeploymentEndpoints()).toEqual(PRODUCTION_DEPLOYMENT_ENDPOINTS)
    resetDeploymentEndpointsCache()
    const bad = path.join(dir, 'bad.json')
    fs.writeFileSync(bad, '{ not json')
    process.env[DEPLOYMENT_CONFIG_FILE_ENV] = bad
    const r = getResolvedDeploymentEndpoints()
    expect(r.values).toEqual(PRODUCTION_DEPLOYMENT_ENDPOINTS)
    expect(r.warnings.length).toBe(1)
  })

  it('OIDC config follows the override', () => {
    expect(oidc.issuer).toBe('https://auth.optirando.com/realms/wrdesk')
    expect(oidc.clientId).toBe('wrdesk-orchestrator')
    resetDeploymentEndpointsCache()
    process.env.WRDESK_OIDC_ISSUER = 'https://id.selfhosted.test/realms/r'
    process.env.WRDESK_OIDC_CLIENT_ID = 'selfhosted-desk'
    expect(oidc.issuer).toBe('https://id.selfhosted.test/realms/r')
    expect(oidc.clientId).toBe('selfhosted-desk')
  })

  describe('p2p config', () => {
    const storedRow = {
      enabled: 1,
      port: 51249,
      bind_address: '0.0.0.0',
      tls_enabled: 0,
      relay_mode: 'local',
      coordination_enabled: 1,
      coordination_url: 'https://relay.optirando.com',
      coordination_ws_url: 'wss://relay.optirando.com/beap/ws',
    }
    function fakeDb(row: Record<string, unknown> | undefined) {
      const runs: unknown[][] = []
      return {
        runs,
        prepare: (_sql: string) => ({
          get: () => row,
          run: (...args: unknown[]) => {
            runs.push(args)
          },
        }),
      }
    }

    it('without overrides the stored row is used unchanged', () => {
      const cfg = getP2PConfig(fakeDb({ ...storedRow, coordination_url: 'http://10.0.0.5:51249' }))
      expect(cfg.coordination_url).toBe('http://10.0.0.5:51249')
      expect(getP2PConfig(null).coordination_url).toBe(DEFAULT_P2P_CONFIG.coordination_url)
    })

    it('an explicit override wins over the stored row and the defaults', () => {
      process.env.WRDESK_COORDINATION_URL = 'https://relay.selfhosted.test'
      const cfg = getP2PConfig(fakeDb(storedRow))
      expect(cfg.coordination_url).toBe('https://relay.selfhosted.test')
      expect(cfg.coordination_ws_url).toBe('wss://relay.selfhosted.test/beap/ws')
      expect(getP2PConfig(null).coordination_url).toBe('https://relay.selfhosted.test')
      expect(readStoredP2PConfig(fakeDb(storedRow)).coordination_url).toBe('https://relay.optirando.com')
    })

    it('saving the config does not persist the override into the database', () => {
      process.env.WRDESK_COORDINATION_URL = 'https://relay.selfhosted.test'
      const db = fakeDb(storedRow)
      upsertP2PConfig(db, { port: 51250 })
      expect(db.runs.length).toBe(1)
      const args = db.runs[0]
      expect(args).toContain('https://relay.optirando.com')
      expect(args).toContain('wss://relay.optirando.com/beap/ws')
      expect(args).not.toContain('https://relay.selfhosted.test')
    })
  })
})
