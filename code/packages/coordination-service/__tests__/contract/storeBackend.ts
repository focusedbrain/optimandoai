/**
 * Contract suite — the store the relay under test runs on.
 *
 * This is the only file of the contract suite that knows about a store. The test files never
 * see it: they drive the relay through HTTP and WebSocket only. RELAY_CONTRACT_STORE selects
 * the store (default: sqlite).
 */
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

export type ContractStoreName = 'sqlite'

export interface ContractStore {
  readonly name: ContractStoreName
  /** Store-specific part of the relay configuration; the same for every boot of one relay. */
  readonly config: Record<string, unknown>
  dispose(): Promise<void>
}

export function contractStoreName(): ContractStoreName {
  const v = (process.env.RELAY_CONTRACT_STORE ?? 'sqlite').trim().toLowerCase()
  if (v !== 'sqlite') throw new Error(`RELAY_CONTRACT_STORE=${v}: unknown store`)
  return v
}

export async function createContractStore(): Promise<ContractStore> {
  const name = contractStoreName()
  const dbPath = join(tmpdir(), `coord-contract-${Date.now()}-${randomBytes(6).toString('hex')}.db`)
  return {
    name,
    config: { db_path: dbPath, db_key: randomBytes(32) },
    async dispose() {
      /* temp file is left to the OS */
    },
  }
}
