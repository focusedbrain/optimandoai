/**
 * Capsule hash step (v4 only).
 *
 * A v4 capsule's hash is the hash of its signed core. Enforcement verifies the core signature
 * (against the capsule's own key set on first contact, the pinned peer key set afterwards) and
 * sets v4CoreVerified before the pipeline runs; this step refuses anything else.
 */

import type { PipelineStep } from '../types'
import { ReasonCode } from '../types'

export const verifyCapsuleHash: PipelineStep = {
  name: 'verify_capsule_hash',
  execute(ctx) {
    const { input } = ctx
    if (input.schema_version === 4 && input.v4CoreVerified === true) return { passed: true }
    return { passed: false, reason: ReasonCode.HASH_INTEGRITY_FAILURE }
  },
}
