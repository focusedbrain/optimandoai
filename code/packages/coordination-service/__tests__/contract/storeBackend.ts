/**
 * Contract suite — the store the relay under test runs on.
 *
 * This is the only file of the contract suite that knows about the store. The test files never
 * see it: they drive the relay through HTTP and WebSocket only. The store is PostgreSQL, the
 * relay's only store: a fresh database on the test PostgreSQL (run through
 * scripts/relay-pg-testdb.cjs), set up by db/bootstrap.sql and the migrations, the relay connected
 * as relay_app.
 */
import { createRelayTestDb } from '../relayTestDb'

export type ContractStoreName = 'postgres'

export interface ContractStore {
  readonly name: ContractStoreName
  /** Store-specific part of the relay configuration; the same for every boot of one relay. */
  readonly config: Record<string, unknown>
  dispose(): Promise<void>
}

export function contractStoreName(): ContractStoreName {
  return 'postgres'
}

export async function createContractStore(): Promise<ContractStore> {
  const db = await createRelayTestDb()
  return {
    name: 'postgres',
    config: { pg: db.pg },
    dispose: () => db.dispose(),
  }
}
