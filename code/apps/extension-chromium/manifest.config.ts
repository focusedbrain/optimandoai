import { defineManifest } from '@crxjs/vite-plugin'

export default defineManifest({
  name: 'Optirando',
  description: 'Multi-AI-Agenten Workflow Orchestrator mit echten Sidebars',
  version: '0.0.7',
  manifest_version: 3,
  permissions: [
    'activeTab',
    'storage',
    'unlimitedStorage',
    'scripting',
    'windows',
    'system.display',
    'sidePanel',
    'tabs',
    'alarms',
    'notifications'
  ],
  side_panel: {
    default_path: 'src/sidepanel.html'
  },
  host_permissions: [
    '<all_urls>',
    'http://127.0.0.1:*/*',
    'http://localhost:*/*'
  ],
  content_scripts: [
    {
      matches: ['<all_urls>'],
      exclude_matches: [
        'http://localhost/*',
        'http://127.0.0.1/*'
      ],
      js: ['src/content-script.tsx'],
      css: [],
      run_at: 'document_end'
    },
    {
      matches: [
        'https://mail.google.com/*',
        'https://outlook.live.com/*',
        'https://outlook.office.com/*',
        'https://outlook.office365.com/*'
      ],
      exclude_matches: [
        'http://localhost/*',
        'http://127.0.0.1/*'
      ],
      js: ['src/mailguard-content-script.ts'],
      css: [],
      run_at: 'document_end'
    }
  ],
  background: {
    service_worker: 'src/background.ts'
  },
  icons: {
    16: 'optirando-symbol-16.png',
    32: 'optirando-symbol-32.png',
    48: 'optirando-symbol-48.png',
    128: 'optirando-symbol-128.png'
  },
  action: {
    default_title: 'Optirando - Toggle Sidebars',
    default_icon: {
      16: 'optirando-symbol-16.png',
      24: 'optirando-symbol-24.png',
      32: 'optirando-symbol-32.png'
    }
  },
  commands: {
    'toggle-overlay': {
      suggested_key: {
        default: 'Alt+O'
      },
      description: 'Toggle overlay on/off for this domain'
    }
  },
  web_accessible_resources: [
    {
      resources: [
        'wrdesk-logo.png', // Legacy filename; asset displays Optirando branding.
        'optirando-logo.png', // Stacked symbol + Optirando text (transparent)
        'optirando-wordmark.png',
        'optirando-symbol.png',
        'optirando-symbol-256.png',
        // Dedicated small sizes (1x + 2x) for content-script marks — see src/vault/autofill/optirandoMark.ts
        'optirando-symbol-16.png',
        'optirando-symbol-18.png',
        'optirando-symbol-24.png',
        'optirando-symbol-32.png',
        'optirando-symbol-36.png',
        'optirando-symbol-40.png',
        'optirando-symbol-48.png',
        'optirando-symbol-72.png',
        'optirando-symbol-80.png',
        'grid-display.html',
        'grid-display.js',
        'grid-script.js',
        'grid-display-v2.html',
        'grid-script-v2.js',
        'grid-integration-default-badge.js',
        'src/popup-chat.html',
        // Stage 5 sandbox page — loadable by extension renderer frames
        'src/beap-messages/sandbox/sandbox.html'
      ],
      matches: ['<all_urls>']
    }
  ],
  // Stage 5: Annex I §I.2 — Sandbox Sub-Orchestrator isolation boundary.
  // Declares sandbox.html as a sandboxed extension page with its own JS context.
  // Sandboxed pages have no access to chrome.* extension APIs and communicate
  // only via window.postMessage (structured-clone transport).
  sandbox: {
    pages: ['src/beap-messages/sandbox/sandbox.html']
  },
  content_security_policy: {
    extension_pages: "script-src 'self'; object-src 'self'; connect-src 'self' ws://localhost:* ws://127.0.0.1:* wss://localhost:* http://localhost:* http://127.0.0.1:* https://*; img-src 'self' data: https://*;"
  }
})
