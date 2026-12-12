/**
 * Relay allowlist alignment — sealed service RPC v3 (one type string on client, validator and relay).
 */

import { describe, test, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { COORDINATION_RELAY_ALLOWED_CAPSULE_TYPES } from '../../handshake/p2pTransport'
import { SEALED_SERVICE_RPC_CAPSULE_TYPE } from '@repo/ingestion-core'

const electronMain = join(__dirname, '..', '..')
const coordinationServer = join(electronMain, '..', '..', '..', '..', 'packages', 'coordination-service', 'src', 'server.ts')

describe('sealed service RPC relay allowlist alignment', () => {
  test('the wire type is sealed_service_rpc', () => {
    expect(SEALED_SERVICE_RPC_CAPSULE_TYPE).toBe('sealed_service_rpc')
  })

  test('app COORDINATION_RELAY_ALLOWED_CAPSULE_TYPES includes the sealed type', () => {
    expect(COORDINATION_RELAY_ALLOWED_CAPSULE_TYPES).toContain(SEALED_SERVICE_RPC_CAPSULE_TYPE)
  })

  test('coordination-service RELAY_ALLOWED_TYPES uses the shared ingestion-core constant', () => {
    const src = readFileSync(coordinationServer, 'utf8')
    const line = src.split('\n').find((l) => l.includes('RELAY_ALLOWED_TYPES')) ?? ''
    expect(line).toContain('SEALED_SERVICE_RPC_CAPSULE_TYPE')
    expect(line).not.toContain('sealed_service_rpc_v1')
    expect(src).toMatch(/SEALED_SERVICE_RPC_CAPSULE_TYPE,\s*\} from '@repo\/ingestion-core'/)
  })

  test('relay allowlist still excludes critical_job and ingestion_poll plaintext types', () => {
    for (const t of COORDINATION_RELAY_ALLOWED_CAPSULE_TYPES) {
      expect(t.startsWith('critical_job')).toBe(false)
      expect(t.startsWith('ingestion_poll')).toBe(false)
    }
    const src = readFileSync(coordinationServer, 'utf8')
    const line = src.split('\n').find((l) => l.includes('RELAY_ALLOWED_TYPES')) ?? ''
    expect(line).not.toContain('ingestion_poll')
    expect(line).not.toContain('critical_job')
  })
})
