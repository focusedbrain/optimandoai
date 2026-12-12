/**
 * Contract suite — the store the relay under test runs on.
 *
 * This is the only file of the contract suite that knows about a store. The test files never
 * see it: they drive the relay through HTTP and WebSocket only. RELAY_CONTRACT_STORE selects
 * the store (default: sqlite):
 *   sqlite    an encrypted database file in the temp directory
 *   postgres  a fresh database on the test PostgreSQL (run through scripts/relay-pg-testdb.cjs),
 *             set up by db/bootstrap.sql and the migrations, the relay connected as relay_app
 */
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createTestDatabase } from '../postgres/pgTestDb'

export type ContractStoreName = 'sqlite' | 'postgres'

export interface ContractStore {
  readonly name: ContractStoreName
  /** Store-specific part of the relay configuration; the same for every boot of one relay. */
  readonly config: Record<string, unknown>
  dispose(): Promise<void>
}

export function contractStoreName(): ContractStoreName {
  const v = (process.env.RELAY_CONTRACT_STORE ?? 'sqlite').trim().toLowerCase()
  if (v !== 'sqlite' && v !== 'postgres') throw new Error(`RELAY_CONTRACT_STORE=${v}: unknown store`)
  return v
}

export async function createContractStore(): Promise<ContractStore> {
  const name = contractStoreName()
  if (name === 'postgres') {
    const db = await createTestDatabase()
    return {
      name,
      config: { store: 'postgres', pg: db.app },
      dispose: () => db.drop(),
    }
  }
  const dbPath = join(tmpdir(), `coord-contract-${Date.now()}-${randomBytes(6).toString('hex')}.db`)
  return {
    name,
    config: { store: 'sqlite', db_path: dbPath, db_key: randomBytes(32) },
    async dispose() {
      /* temp file is left to the OS */
    },
  }
}
