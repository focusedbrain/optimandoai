#!/usr/bin/env node
/**
 * Install the Electron prebuilt binary of better-sqlite3-multiple-ciphers, the desktop app's
 * only SQLite driver (encrypted databases, see apps/electron-vite-project/electron/main/db/sqlite.ts).
 *
 * The package's own install script builds from C sources with node-gyp when no prebuild matches
 * the running Node, which fails on machines without a C toolchain. pnpm therefore does not run it
 * (the package is not in allowBuilds / onlyBuiltDependencies), and this script fetches the
 * published prebuild for the app's Electron version instead (prebuild-install, from the package's
 * GitHub release; the binary's ABI matches Electron, not plain Node).
 *
 * Usage: node scripts/install-sqlite-ciphers.cjs [--strict]
 *   --strict  exit non-zero on failure (packaging); default: warn only (postinstall)
 */
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.join(__dirname, '..')
const strict = process.argv.includes('--strict')
const PKG = 'better-sqlite3-multiple-ciphers'

function fail(msg) {
  const line = `[install-sqlite-ciphers] ${msg}`
  if (strict) {
    console.error(line)
    process.exit(1)
  }
  console.warn(line + ' (the desktop app cannot open its databases until this succeeds)')
  process.exit(0)
}

function resolveFrom(dirs, rel) {
  for (const d of dirs) {
    const p = path.join(d, rel)
    if (fs.existsSync(p)) return p
  }
  return null
}

const searchDirs = [
  path.join(root, 'apps', 'electron-vite-project', 'node_modules'),
  path.join(root, 'node_modules'),
]

const pkgJson = resolveFrom(searchDirs, path.join(PKG, 'package.json'))
if (!pkgJson) fail(`${PKG} is not installed`)
const pkgDir = path.dirname(pkgJson)

const electronJson = resolveFrom(searchDirs, path.join('electron', 'package.json'))
if (!electronJson) fail('electron is not installed; cannot pick the prebuild ABI')
const electronVersion = JSON.parse(fs.readFileSync(electronJson, 'utf8')).version

const prebuildBin = resolveFrom([path.join(pkgDir, 'node_modules'), ...searchDirs], path.join('prebuild-install', 'bin.js'))
if (!prebuildBin) fail('prebuild-install is not installed')

const res = spawnSync(
  process.execPath,
  [prebuildBin, '--runtime', 'electron', '--target', electronVersion, '--arch', process.arch],
  { cwd: pkgDir, stdio: 'inherit', env: process.env },
)
if (res.status !== 0) fail(`prebuild-install failed for Electron ${electronVersion} (${process.platform}-${process.arch})`)

const binary = path.join(pkgDir, 'build', 'Release', 'better_sqlite3.node')
if (!fs.existsSync(binary)) fail(`binary missing after install: ${binary}`)
console.log(`[install-sqlite-ciphers] ${PKG} ready for Electron ${electronVersion} (${process.platform}-${process.arch})`)
