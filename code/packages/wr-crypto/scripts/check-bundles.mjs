#!/usr/bin/env node
/**
 * Proves that the two consumers bundle @repo/wr-crypto with the pinned noble versions:
 *  - desktop main: Vite SSR/Node build, everything bundled (like vite-plugin-electron's main build)
 *  - extension:    Vite browser build (ES2022)
 * Each build uses the alias from that app's vite.config.ts and the app directory as Vite root.
 * The bundles are then run under Electron's Node and check themselves against the golden vectors
 * (scripts/bundle-probe.ts). The script also lists the noble package versions Rollup actually
 * bundled and fails if any differs from the pins in packages/wr-crypto/package.json.
 *
 * Usage (from code/):  node packages/wr-crypto/scripts/check-bundles.mjs
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')
const codeRoot = path.resolve(pkgRoot, '..', '..')
const require = createRequire(path.join(codeRoot, 'package.json'))
const viteDir = path.dirname(require.resolve('vite/package.json'))
const { build, version: viteVersion } = await import(pathToFileURL(path.join(viteDir, 'dist', 'node', 'index.js')).href)
const electronBin = require('electron')

const alias = { '@repo/wr-crypto': path.join(pkgRoot, 'src', 'index.ts') }
const entry = path.join(here, 'bundle-probe.ts')
const outBase = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-crypto-bundles-'))
const pins = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).dependencies

const targets = [
  {
    name: 'desktop-main',
    root: path.join(codeRoot, 'apps', 'electron-vite-project'),
    config: {
      build: { ssr: entry, target: 'node20', minify: false, rollupOptions: { output: { format: 'es', entryFileNames: 'probe.mjs' } } },
      ssr: { noExternal: true, target: 'node' },
    },
  },
  {
    name: 'extension',
    root: path.join(codeRoot, 'apps', 'extension-chromium'),
    config: {
      build: { target: 'es2022', minify: false, lib: { entry, formats: ['es'], fileName: () => 'probe.mjs' } },
    },
  },
]

const NOBLE_DIR = /^(.*[\\/]node_modules[\\/]@noble[\\/][^\\/]+)[\\/]/

/** Collects name@version of every @noble package whose files end up in the bundle. */
function nobleRecorder(found) {
  return {
    name: 'record-noble-versions',
    generateBundle(_opts, bundle) {
      for (const chunk of Object.values(bundle)) {
        for (const id of Object.keys(chunk.modules ?? {})) {
          const m = NOBLE_DIR.exec(id)
          if (!m) continue
          const pj = JSON.parse(fs.readFileSync(path.join(m[1], 'package.json'), 'utf8'))
          found.add(`${pj.name}@${pj.version}`)
        }
      }
    },
  }
}

let failed = false
for (const t of targets) {
  const outDir = path.join(outBase, t.name)
  const found = new Set()
  await build({
    root: t.root,
    configFile: false,
    logLevel: 'warn',
    resolve: { alias },
    plugins: [nobleRecorder(found)],
    ...t.config,
    build: { ...t.config.build, outDir, emptyOutDir: true, sourcemap: false },
  })
  const file = path.join(outDir, 'probe.mjs')
  const code = fs.readFileSync(file, 'utf8')
  const runner = `import(${JSON.stringify(pathToFileURL(file).href)}).then(m => m.runProbe()).then(r => console.log(r), e => { console.error(e); process.exit(1) })`
  const res = spawnSync(electronBin, ['-e', runner], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' })
  const externals = [...code.matchAll(/^import .* from ["']([^"'.][^"']*)["'];?$/gm)].map((m) => m[1])
  const versions = [...found].sort()
  const wrong = versions.filter((v) => {
    const at = v.lastIndexOf('@')
    return pins[v.slice(0, at)] !== v.slice(at + 1)
  })
  console.log(`[${t.name}] ${(code.length / 1024).toFixed(0)} KiB, bare imports left: ${externals.length ? externals.join(', ') : 'none'}`)
  console.log(`[${t.name}] bundled: ${versions.join(', ') || 'NO @noble MODULES FOUND'}${wrong.length ? '  WRONG: ' + wrong.join(', ') : ''}`)
  console.log(`[${t.name}] probe: ${res.status === 0 ? res.stdout.trim() : 'FAILED\n' + res.stderr}`)
  if (res.status !== 0 || wrong.length || versions.length === 0 || externals.length) failed = true
}
console.log(`vite ${viteVersion}; pins: ${Object.entries(pins).map(([k, v]) => `${k}@${v}`).join(', ')}`)
fs.rmSync(outBase, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
