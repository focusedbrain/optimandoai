/**
 * Inference transport policy (author decision 2026-12-11): an inference request never travels as
 * plain HTTP to another machine.
 *
 *   - `http:`  is allowed only to a loopback address (127.0.0.0/8, ::1, localhost): a device talking
 *     to its own model server.
 *   - `https:` is allowed (cloud providers).
 *   - Everything else is refused BEFORE any network I/O.
 *
 * Host AI between devices goes through the sealed path only; the former plain-HTTP direct LAN path
 * (`ollama_direct`, `http://<host-LAN-IP>:8080`) is closed at its gate in
 * `internalInference/sandboxHostAiOllamaDirectCandidate.ts`. There is no setting that changes this.
 *
 * Every inference/model-server request in Electron main goes through {@link inferenceFetch}; the
 * guard test `__tests__/inferencePlainHttpGuard.test.ts` fails if a sink calls `fetch` directly.
 */

export class PlainHttpInferenceRefusedError extends Error {
  readonly code = 'PLAIN_HTTP_INFERENCE_REFUSED' as const
  constructor(
    readonly surface: string,
    readonly host: string,
  ) {
    super(`plain HTTP inference to a non-loopback address is refused (${surface}, host ${host})`)
    this.name = 'PlainHttpInferenceRefusedError'
  }
}

function normalizeHost(hostname: string): string {
  let h = hostname.trim().toLowerCase()
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1)
  return h
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = normalizeHost(hostname)
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  if (h.startsWith('::ffff:127.')) return true
  return false
}

/** `null` when the URL may carry an inference request; otherwise the refusal reason. */
export function inferenceUrlRefusal(url: string): string | null {
  let u: URL
  try {
    u = new URL(String(url ?? '').trim())
  } catch {
    return 'invalid_url'
  }
  const proto = u.protocol.toLowerCase()
  if (proto === 'https:') return null
  if (proto === 'http:') return isLoopbackHostname(u.hostname) ? null : 'plain_http_non_loopback'
  return `protocol_${proto.replace(':', '') || 'empty'}`
}

/** Throws {@link PlainHttpInferenceRefusedError} unless the URL may carry an inference request. */
export function assertInferenceUrlAllowed(url: string, surface: string): void {
  const reason = inferenceUrlRefusal(url)
  if (reason === null) return
  let host = '(unparsable)'
  try {
    host = new URL(String(url).trim()).hostname
  } catch {
    /* keep placeholder */
  }
  console.warn(`[INFERENCE_PLAIN_HTTP_REFUSED] ${JSON.stringify({ surface, host, reason })}`)
  throw new PlainHttpInferenceRefusedError(surface, host)
}

/**
 * The only way Electron main sends a request to a model server (chat, completions, embeddings,
 * model lists). Refuses plain HTTP to a non-loopback address before any network I/O.
 */
export async function inferenceFetch(surface: string, url: string, init?: RequestInit): Promise<Response> {
  assertInferenceUrlAllowed(url, surface)
  return fetch(url, init)
}
