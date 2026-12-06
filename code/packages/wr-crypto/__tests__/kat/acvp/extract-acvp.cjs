#!/usr/bin/env node
/**
 * Extracts the ML-KEM-768 and ML-DSA-65 test groups this project uses from the NIST ACVP
 * `internalProjection.json` files and writes them next to this script, together with SOURCES.md
 * (URL, fetch date, SHA-256 of every original file and every extracted file).
 *
 * Usage: node extract-acvp.cjs <directory with the downloaded files> <fetched-at ISO time> <commit>
 *
 * The originals are NOT committed (≈16 MB). Re-download from the URLs in SOURCES.md at the same
 * commit and re-run this script to reproduce the extracted files byte for byte.
 */
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const [srcDir, fetchedAt, commit] = process.argv.slice(2)
if (!srcDir || !fetchedAt || !commit) {
  console.error('usage: node extract-acvp.cjs <dir> <fetched-at> <commit>')
  process.exit(2)
}
const outDir = __dirname
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

const plan = [
  {
    dir: 'ML-KEM-keyGen-FIPS203',
    out: 'ML-KEM-768-keyGen.json',
    keep: (g) => g.parameterSet === 'ML-KEM-768',
  },
  {
    dir: 'ML-KEM-encapDecap-FIPS203',
    out: 'ML-KEM-768-encapDecap.json',
    keep: (g) => g.parameterSet === 'ML-KEM-768',
  },
  {
    dir: 'ML-DSA-keyGen-FIPS204',
    out: 'ML-DSA-65-keyGen.json',
    keep: (g) => g.parameterSet === 'ML-DSA-65',
  },
  {
    dir: 'ML-DSA-sigGen-FIPS204',
    out: 'ML-DSA-65-sigGen.json',
    // pure external interface (what WR-SIG/1 uses) and the internal message interface;
    // HashML-DSA and external-mu are not used by this project.
    keep: (g) =>
      g.parameterSet === 'ML-DSA-65' &&
      ((g.signatureInterface === 'external' && g.preHash === 'pure') ||
        (g.signatureInterface === 'internal' && g.externalMu === false)),
  },
  {
    dir: 'ML-DSA-sigVer-FIPS204',
    out: 'ML-DSA-65-sigVer.json',
    keep: (g) =>
      g.parameterSet === 'ML-DSA-65' &&
      ((g.signatureInterface === 'external' && g.preHash === 'pure') ||
        (g.signatureInterface === 'internal' && g.externalMu === false)),
  },
]

const rows = []
for (const p of plan) {
  const file = path.join(srcDir, `${p.dir}.internalProjection.json`)
  const raw = fs.readFileSync(file)
  const j = JSON.parse(raw.toString('utf8'))
  const subset = {
    source: `NIST ACVP-Server ${p.dir}/internalProjection.json @ ${commit}`,
    vsId: j.vsId,
    algorithm: j.algorithm,
    mode: j.mode,
    revision: j.revision,
    testGroups: j.testGroups.filter(p.keep),
  }
  const text = JSON.stringify(subset, null, 1) + '\n'
  fs.writeFileSync(path.join(outDir, p.out), text)
  const tests = subset.testGroups.reduce((n, g) => n + g.tests.length, 0)
  rows.push({
    url: `https://raw.githubusercontent.com/usnistgov/ACVP-Server/${commit}/gen-val/json-files/${p.dir}/internalProjection.json`,
    origSha: sha(raw),
    origBytes: raw.length,
    out: p.out,
    outSha: sha(Buffer.from(text, 'utf8')),
    groups: subset.testGroups.map((g) => g.tgId).join(', '),
    tests,
  })
}

const md = [
  '# NIST ACVP test vectors (ML-KEM-768, ML-DSA-65)',
  '',
  'Source: the official NIST ACVP server repository, https://github.com/usnistgov/ACVP-Server,',
  `directory \`gen-val/json-files\`, pinned to commit \`${commit}\`.`,
  `Fetched once on ${fetchedAt} (UTC), as agreed for this project. Only the test groups used by`,
  'this project are kept; `extract-acvp.cjs` reproduces the extracted files from the originals.',
  '',
  '| Original file (URL) | Original SHA-256 | Bytes | Extracted file | Extracted SHA-256 | tgIds kept | Tests |',
  '|---|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.url} | \`${r.origSha}\` | ${r.origBytes} | \`${r.out}\` | \`${r.outSha}\` | ${r.groups} | ${r.tests} |`),
  '',
  'The test `acvp.kat.test.ts` checks the SHA-256 of each extracted file against this table before',
  'using it, so an edited vector file fails loudly instead of silently weakening the test.',
  '',
]
fs.writeFileSync(path.join(outDir, 'SOURCES.md'), md.join('\n'))
console.log(rows.map((r) => `${r.out}: ${r.tests} tests`).join('\n'))
