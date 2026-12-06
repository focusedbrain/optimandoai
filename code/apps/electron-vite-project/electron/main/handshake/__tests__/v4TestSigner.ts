/**
 * Test helper: sign a builder-made initiate (or accept) as the handshake v4 wire a real sender
 * would send. The sender's hybrid key sets live in a throwaway in-memory SQLite database.
 */
import Database from 'better-sqlite3'
import { migrateHandshakeTables } from '../db'
import { createHandshakeHybridKeys, type HandshakeHybridPublicKeys } from '../hybridKeyStore'
import { buildWireV4 } from '../coreV4'
import type { HandshakeWireV4 } from '@repo/ingestion-core'

export interface SignedV4 {
  json: string
  wire: HandshakeWireV4
  coreHash: string
  pub: HandshakeHybridPublicKeys
  signerDb: any
}

export function signFirstContactV4(capsule: object, opts: { initiateCoreHash?: string; signerDb?: any } = {}): SignedV4 {
  const flat = capsule as Record<string, unknown>
  const signerDb = opts.signerDb ?? new Database(':memory:')
  if (!opts.signerDb) migrateHandshakeTables(signerDb)
  const pub = createHandshakeHybridKeys(signerDb, String(flat.handshake_id))
  const built = buildWireV4(signerDb, flat, { prevCoreHash: null, initiateCoreHash: opts.initiateCoreHash })
  return { json: JSON.stringify(built.wire), wire: built.wire, coreHash: built.coreHash, pub, signerDb }
}
