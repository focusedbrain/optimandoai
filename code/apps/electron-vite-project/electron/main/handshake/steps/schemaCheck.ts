import type { PipelineStep } from '../types'
import { ReasonCode } from '../types'

// 4 = handshake core v4 (signed core; see coreV4.ts). Its signature and hash are checked in enforcement.
const SUPPORTED_SCHEMA_VERSIONS = new Set([1, 2, 4])

export const checkSchemaVersion: PipelineStep = {
  name: 'check_schema_version',
  execute(ctx) {
    if (!SUPPORTED_SCHEMA_VERSIONS.has(ctx.input.schema_version)) {
      return { passed: false, reason: ReasonCode.UNSUPPORTED_SCHEMA }
    }
    return { passed: true }
  },
}
