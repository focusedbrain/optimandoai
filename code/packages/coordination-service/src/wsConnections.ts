/**
 * Life cycle rules for relay WebSocket connections: how a socket is ended, and what is logged
 * when connections end early. Log lines carry no content, token, device id or address.
 */
import type { WebSocket } from 'ws'

/** How long a socket that is being closed may take to finish the closing handshake. */
export const WS_CLOSE_WAIT_MS = 2_000

/** At most one log line per event in this window; the next line says how many were left out. */
const LOG_WINDOW_MS = 60_000

/** Terminate the socket if it is still open after the closing wait. */
export function endAfterCloseWait(ws: WebSocket, waitMs: number = WS_CLOSE_WAIT_MS): void {
  const timer = setTimeout(() => ws.terminate(), waitMs)
  timer.unref()
  ws.once('close', () => clearTimeout(timer))
}

export type ConnectionLog = (event: string) => void

/** One short line per event and window, so that the log stays readable whatever clients do. */
export function createConnectionLog(
  write: (line: string) => void = (line) => console.warn(line),
  now: () => number = Date.now,
): ConnectionLog {
  const seen = new Map<string, { since: number; omitted: number }>()
  return (event) => {
    const t = now()
    const last = seen.get(event)
    if (last && t - last.since < LOG_WINDOW_MS) {
      last.omitted++
      return
    }
    write(`[Coordination] ${event}${last?.omitted ? ` (${last.omitted} more since the last line)` : ''}`)
    seen.set(event, { since: t, omitted: 0 })
  }
}
