/**
 * Routing keys for tests (decision D-A): one fixed key, version 1. The relay reads its keys from
 * COORD_ROUTING_KEY_FILE; tests that build a CoordinationConfig directly use this instead.
 */
import { makeRoutingKeys, type RoutingKeys } from '../src/emailRoute.js'

export const TEST_ROUTING_KEY = Buffer.alloc(32, 0x5a)

export function routingKeysForTests(): RoutingKeys {
  return makeRoutingKeys(1, new Map([[1, TEST_ROUTING_KEY]]))
}
