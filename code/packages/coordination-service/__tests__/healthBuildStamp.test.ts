import { describe, expect, test } from 'vitest'
import { relayBuildStamp } from '../src/health.js'

describe('relay /health build stamp', () => {
  test('reports the commit and build time stamped into the image', () => {
    expect(
      relayBuildStamp({ WRDESK_BUILD_COMMIT: 'f9677ac7f9677ac7f9677ac7f9677ac7f9677ac7', WRDESK_BUILD_TIME: '2026-12-12T10:00:00Z' }),
    ).toEqual({ commit: 'f9677ac7f9677ac7f9677ac7f9677ac7f9677ac7', built_at: '2026-12-12T10:00:00Z' })
  })

  test('says unknown instead of omitting the fields when the image is not stamped', () => {
    expect(relayBuildStamp({})).toEqual({ commit: 'unknown', built_at: 'unknown' })
  })
})
