/**
 * Log lines carry identifiers, sizes, states and error codes — never content.
 *
 * Drives the real `inbox:aiAnalyzeMessageStream` IPC handler: a marker string sits in the sender name,
 * subject and body of the stored message, and the (fake) model answers with the marker in its summary.
 * Positive controls prove the marker went into the model request and came back to the UI; the test
 * then asserts the marker appears in no log output (console.log / info / warn / error / debug).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const MARKER = 'ZQX-LOG-MARKER-7f31c9'

const handlers = new Map<string, (...args: any[]) => any>()

vi.mock('electron', () => {
  const noop = () => undefined
  return {
    ipcMain: {
      handle: (ch: string, fn: (...args: any[]) => any) => handlers.set(ch, fn),
      removeHandler: (ch: string) => handlers.delete(ch),
      on: noop,
      once: noop,
      removeAllListeners: noop,
      removeListener: noop,
    },
    app: {
      getPath: () => require('node:os').tmpdir(),
      isPackaged: false,
      on: noop,
      getVersion: () => '0.0.0-test',
      whenReady: () => Promise.resolve(),
    },
    BrowserWindow: Object.assign(function BrowserWindow() {}, { getAllWindows: () => [], getFocusedWindow: () => null }),
    safeStorage: { isEncryptionAvailable: () => false, encryptString: noop, decryptString: noop },
    dialog: { showMessageBox: async () => ({ response: 0 }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: { openExternal: async () => undefined },
    Notification: function Notification() {},
    net: { request: noop },
    webContents: { getAllWebContents: () => [] },
  }
})

vi.mock('../../llm/resolveAiExecutionContext', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>
  return {
    ...orig,
    resolveAiExecutionContextForLlm: async () => ({
      ok: true,
      ctx: { lane: 'local', model: 'test-model', baseUrl: 'http://127.0.0.1:1', models: [] },
    }),
    isEffectiveSandboxSideForAiExecution: async () => false,
  }
})

vi.mock('../inboxLlmChat', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>
  return { ...orig, resolveInboxLlmSettings: () => ({ provider: 'ollama', model: 'test-model' }) }
})

vi.mock('../../inference/inferenceGate', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>
  return {
    ...orig,
    assertGpuInferenceAvailable: async () => undefined,
    assertGpuInferenceAvailableForRemoteOllama: async () => undefined,
  }
})

/** Minimal DB stand-in: the message row carries the marker; everything else is empty. */
function makeDb() {
  const row = {
    from_address: 'sender@example.invalid',
    from_name: `Sender ${MARKER}`,
    subject: `Subject ${MARKER}`,
    body_text: `Body text with ${MARKER} inside.`,
    received_at: '2026-12-11T10:00:00Z',
    source_type: 'email_plain',
    handshake_id: null,
    depackaged_json: null,
    depackaged_metadata: null,
    beap_package_json: null,
  }
  const stmt = (sql: string) => ({
    get: () => (/FROM inbox_messages WHERE id/i.test(sql) && /body_text/i.test(sql) ? row : undefined),
    all: () => [],
    run: () => ({ changes: 0, lastInsertRowid: 0 }),
    iterate: function* () {},
    pluck: () => stmt(sql),
    raw: () => stmt(sql),
  })
  return {
    prepare: (sql: string) => stmt(sql),
    exec: () => undefined,
    pragma: () => [],
    transaction: (fn: (...a: any[]) => any) => (...a: any[]) => fn(...a),
    open: true,
  }
}

/** The fake model streams its answer (marker in the summary) as OpenAI SSE lines. */
function sseResponse(): Response {
  const answer = JSON.stringify({
    needsReply: false,
    needsReplyReason: 'No reply needed.',
    summary: `The message mentions ${MARKER}.`,
    urgencyScore: 2,
    urgencyReason: 'Low.',
    actionItems: [],
    archiveRecommendation: 'keep',
    archiveReason: 'Keep.',
    draftReply: null,
  })
  const parts = [answer.slice(0, 40), answer.slice(40)]
  const lines = parts.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(new TextEncoder().encode(lines), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

describe('inbox AI request path writes no content to logs', () => {
  const logged: string[] = []
  const fetchBodies: string[] = []

  beforeEach(() => {
    logged.length = 0
    fetchBodies.length = 0
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        logged.push(
          args
            .map((a) => {
              if (typeof a === 'string') return a
              if (a instanceof Error) return `${a.message}\n${a.stack ?? ''}`
              try {
                return JSON.stringify(a)
              } catch {
                return String(a)
              }
            })
            .join(' '),
        )
      })
    }
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      fetchBodies.push(String(init?.body ?? ''))
      return sseResponse()
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('marker reaches the model and the UI, but no log line', async () => {
    const { registerInboxHandlers } = await import('../ipc')
    const db = makeDb()
    registerInboxHandlers(() => db)
    const handler = handlers.get('inbox:aiAnalyzeMessageStream')
    expect(handler, 'stream handler registered').toBeTypeOf('function')

    const sent: Array<{ channel: string; payload: unknown }> = []
    const event = { sender: { isDestroyed: () => false, send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } }
    await handler!(event, 'msg-marker-1', { manual: true, supersede: true })

    // Positive controls: the marker went into the model request and came back to the renderer.
    expect(fetchBodies.join('\n')).toContain(MARKER)
    const toUi = JSON.stringify(sent.filter((s) => s.channel === 'inbox:aiAnalyzeMessageChunk'))
    expect(toUi).toContain(MARKER)
    expect(sent.some((s) => s.channel === 'inbox:aiAnalyzeMessageDone')).toBe(true)
    expect(logged.length).toBeGreaterThan(0)

    const hits = logged.filter((l) => l.includes(MARKER))
    expect(hits.map((l) => l.slice(0, 80)), 'log lines containing the marker (first 80 chars)').toEqual([])
  })
})
