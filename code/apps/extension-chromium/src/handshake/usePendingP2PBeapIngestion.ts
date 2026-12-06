/**
 * usePendingP2PBeapIngestion Hook
 *
 * Desktop main receives, verifies and stores every BEAP package (crypto-design section 6); the
 * extension only mirrors main's inbox. Primary: push notification from Electron
 * (P2P_BEAP_RECEIVED) -> refresh. Fallback: a periodic refresh while the inbox view is mounted.
 */

import { useEffect, useRef } from 'react'
import { useBeapInboxStore } from '../beap-messages/useBeapInboxStore'

/** Fallback refresh cadence — catches any push notifications missed by the WS bridge. */
const FALLBACK_REFRESH_MS = 30_000

export function usePendingP2PBeapIngestion(): void {
  const fallbackRefreshRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    // Fallback: every 30s force a replace-refresh so the inbox is never permanently
    // stale even when a P2P_BEAP_RECEIVED push notification is missed (e.g. WS not
    // yet connected, chrome.runtime.sendMessage had no listener, extension reloaded).
    fallbackRefreshRef.current = setInterval(async () => {
      try {
        await useBeapInboxStore.getState().refreshFromMain({ kind: 'replace' })
      } catch {
        /* non-fatal */
      }
    }, FALLBACK_REFRESH_MS)

    return () => {
      if (fallbackRefreshRef.current) {
        clearInterval(fallbackRefreshRef.current)
        fallbackRefreshRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    const listener = (
      msg: { type?: string; handshakeId?: string },
      _sender: chrome.runtime.MessageSender,
      sendResponse: (r?: unknown) => void,
    ): boolean => {
      if (msg?.type === 'P2P_BEAP_RECEIVED') {
        console.log('[P2P-POLL] Refresh triggered by push notification', msg.handshakeId ?? '')
        void useBeapInboxStore
          .getState()
          .refreshFromMain({ kind: 'replace' })
          .then(
            () => {
              try {
                sendResponse({ ok: true })
              } catch {
                /* channel may be gone */
              }
            },
            () => {
              try {
                sendResponse({ ok: false })
              } catch {
                /* channel may be gone */
              }
            },
          )
        return true
      }
      return false
    }
    chrome.runtime.onMessage.addListener(listener)
    return () => {
      chrome.runtime.onMessage.removeListener(listener)
    }
  }, [])
}
