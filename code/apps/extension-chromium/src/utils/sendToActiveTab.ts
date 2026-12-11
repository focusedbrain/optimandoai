/**
 * Send a message to the content script of the active tab, injecting the content script first if
 * the tab has none (a tab opened before the extension was loaded or reloaded). Resolves to false
 * when the page cannot run the content script (browser pages, the web store, local addresses);
 * callers show a one-sentence message instead of dropping the click silently.
 */

export const ACTIVE_TAB_UNAVAILABLE_MESSAGE = 'This page cannot show Optirando panels, so please switch to a regular website tab.'

const NO_RECEIVER = /Receiving end does not exist|Could not establish connection/i
const PORT_CLOSED = /message port closed before a response was received/i

function sendOnce(tabId: number, message: unknown): Promise<{ ok: boolean; noReceiver: boolean }> {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, () => {
        const err = chrome.runtime.lastError
        if (!err) return resolve({ ok: true, noReceiver: false })
        const text = err.message || ''
        // A listener that sends no reply closes the port: the message was still delivered.
        if (PORT_CLOSED.test(text)) return resolve({ ok: true, noReceiver: false })
        resolve({ ok: false, noReceiver: NO_RECEIVER.test(text) })
      })
    } catch {
      resolve({ ok: false, noReceiver: false })
    }
  })
}

/** Files of the main content script, as declared in the built manifest (the first entry). */
function contentScriptFiles(): string[] {
  const entries = chrome.runtime.getManifest().content_scripts || []
  return entries[0]?.js ?? []
}

async function injectContentScript(tabId: number): Promise<boolean> {
  const files = contentScriptFiles()
  if (files.length === 0 || !chrome.scripting?.executeScript) return false
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files })
    return true
  } catch {
    return false
  }
}

export async function sendToActiveTab(message: unknown): Promise<boolean> {
  const tabs = await new Promise<chrome.tabs.Tab[]>((resolve) =>
    chrome.tabs.query({ active: true, currentWindow: true }, (t) => resolve(t || [])),
  )
  const tabId = tabs[0]?.id
  if (tabId == null) return false

  const first = await sendOnce(tabId, message)
  if (first.ok) return true
  if (!first.noReceiver) return false
  if (!(await injectContentScript(tabId))) return false

  // The injected script registers its listener during start-up; retry briefly.
  for (const delay of [150, 400, 800]) {
    await new Promise((r) => setTimeout(r, delay))
    const again = await sendOnce(tabId, message)
    if (again.ok) return true
    if (!again.noReceiver) return false
  }
  return false
}
