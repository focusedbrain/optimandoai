#!/usr/bin/env node
/**
 * Tear down the two-box LAN coordination relay started by session:start.
 *
 * Usage: pnpm session:stop
 */
const { stopRelay } = require('./session/lib.cjs')
const { RELAY_PG_CONTAINER } = require('./session/relayPostgres.cjs')

function main() {
  const result = stopRelay()
  if (result.stopped) {
    console.log(`relay stopped (pid ${result.pid})`)
  } else if (result.reason === 'not_running') {
    console.log('relay not running')
  } else {
    console.log('relay not running (stale pid file removed)')
  }
  console.log(`relay database preserved in the ${RELAY_PG_CONTAINER} container's volume`)
}

main()
