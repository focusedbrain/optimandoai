'use strict'

const path = require('path')
const fs = require('fs')

const appDir = __dirname
/** Application identifier, shared with electron/main.ts (setAppUserModelId). */
const { appId } = require('./electron/app-id.json')

/**
 * Parsed by scripts/kill-wr-desk.cjs — must contain a line matching:
 *   return 'C:\\build-output\\build017'
 */
function windowsOutputDirMarker() {
  return 'C:\\build-output\\build017'
}

/**
 * `pnpm run build:wrc-test` packages into its own `…-wrc-test` folder, so an
 * existing release build is kept. The Windows build scripts apply the same suffix.
 */
const WRC_TEST_OUTPUT_SUFFIX = process.env.WRDESK_WRC_BUILD_FLAVOR === 'wrc-test' ? '-wrc-test' : ''

const workspaceRoot = path.resolve(appDir, '../..')

function findFile(candidates) {
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

function tesseractCoreWasmPath() {
  return findFile([
    path.join(appDir, 'node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js'),
    path.join(workspaceRoot, 'node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js'),
    path.join(workspaceRoot, 'node_modules/.pnpm/tesseract.js-core@5.1.1/node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js'),
  ])
}

// worker.min.js is the browser build — NOT used in Electron (Node worker_threads).
// tesseract.js resolves its own Node-compatible worker from the asarUnpacked package.
// Only the WASM core needs to be extracted as an extraResource.

/**
 * EXTERNAL_MAIL_PARKED (packages/shared/src/externalMail/external-mail-switch.json): while parked the
 * gitignored Google OAuth client files are left out of the package even if they exist locally.
 * With the switch off they are included as before (required; checked by prepare-google-oauth-resource.cjs).
 */
const { readExternalMailParked } = require('./scripts/prepare-google-oauth-resource.cjs')
const EXTERNAL_MAIL_PARKED = readExternalMailParked()

const extraResources = [
  {
    from: 'resources',
    to: '.',
    filter: EXTERNAL_MAIL_PARKED
      ? ['**/*', '!google-oauth-client-id.txt', '!google-oauth-client-secret.txt']
      : ['**/*'],
  },
]

const wasm = tesseractCoreWasmPath()
if (wasm) {
  extraResources.push({
    from: wasm,
    to: 'tesseract-worker/tesseract-core-simd-lstm.wasm.js',
  })
}

const tesseractLang = path.join(appDir, 'tesseract-lang')
if (fs.existsSync(tesseractLang)) {
  extraResources.push({ from: 'tesseract-lang', to: 'tesseract-lang', filter: ['**/*'] })
}

module.exports = {
  /** pnpm hoists `electron` to the workspace root; electron-builder looks in app/node_modules first. */
  electronVersion: '30.5.1',
  appId,
  productName: 'WR Desk™',
  copyright: 'Copyright © Optimando AI',
  /** Avoid winCodeSign tool download/extract (fails on Windows without symlink privilege for darwin symlinks in the archive). */
  forceCodeSigning: false,
  directories: {
    output:
      process.platform === 'win32'
        ? windowsOutputDirMarker() + WRC_TEST_OUTPUT_SUFFIX
        : path.join(appDir, 'dist', `release${WRC_TEST_OUTPUT_SUFFIX}`),
    buildResources: 'build',
  },
  files: [
    'dist/**/*',
    '!dist/release/**',
    '!dist/release-wrc-test/**',
    'dist-electron/**/*',
    'package.json',
    'node_modules/**/*',
  ],
  asarUnpack: [
    // pdfjs worker: file-URL load + Node fake-worker; unpacked avoids edge cases inside app.asar
    'node_modules/pdfjs-dist/**',
    'node_modules/pg/**',
    'node_modules/pg-*/**',
    'node_modules/pgpass/**',
    'node_modules/postgres-*/**',
    'node_modules/pg-int8/**',
    'node_modules/tesseract.js/**',
    'node_modules/tesseract.js-core/**',
    'node_modules/node-fetch/**',
    'node_modules/whatwg-url/**',
    'node_modules/tr46/**',
    'node_modules/webidl-conversions/**',
    'node_modules/better-sqlite3-multiple-ciphers/**',
  ],
  extraResources,
  win: {
    /**
     * `dir` — dev/unpacked artifact (`win-unpacked` + WRDeskT.exe).
     * `nsis` — production installer with role page + host seed (build/installer/).
     * Do NOT add `portable` here: run `pnpm run build:portable` separately.
     */
    target: [
      { target: 'dir', arch: ['x64'] },
      { target: 'nsis', arch: ['x64'] },
    ],
    /** ASCII-only, no spaces — spaces in the .exe name have caused 0-byte or broken PE files on some Windows pack runs. */
    artifactName: 'WR-Desk-Setup-${version}.${ext}',
    executableName: 'WRDeskT',
    /** Optirando icon; NSIS installer and uninstaller default to it (MUI_ICON / MUI_UNICON). */
    icon: 'public/optirando-icon.ico',
    signAndEditExecutable: false,
    signDlls: false,
    verifyUpdateCodeSignature: false,
  },
  linux: {
    icon: 'public/optirando-icon-512.png',
  },
  nsis: {
    /** Installer registry keys derive from this GUID. Must not change once the product is released. */
    guid: '82976bb6-9fef-589c-9cdb-a1831b091d24',
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    /** Custom role page, edition notices, orchestrator-mode.json seed — see build/installer/ */
    include: 'installer/installer.nsh',
  },
  /**
   * Host AI HTTP safety net: `p2pInferenceFlags.ts` defaults `WRDESK_P2P_INFERENCE_HTTP_FALLBACK`
   * and `WRDESK_P2P_INFERENCE_HTTP_INTERNAL_COMPAT` to **on** when unset (direct-LAN HTTP + compat;
   * WebRTC for cross-network; HTTP fallback catches transient DC failures).
   * Electron-builder cannot inject main-process env — for packaged installs that must pin behavior,
   * set explicitly at launch, e.g. `WRDESK_P2P_INFERENCE_HTTP_FALLBACK=1` and
   * `WRDESK_P2P_INFERENCE_HTTP_INTERNAL_COMPAT=1` (redundant with defaults but documents intent).
   * See `docs/HOST_AI_DIAGNOSTIC_LOGS.md`.
   */
}
