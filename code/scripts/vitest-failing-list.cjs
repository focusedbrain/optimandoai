#!/usr/bin/env node
/**
 * The failing tests of a full-suite run, as a sorted list, so that runs can be compared with a
 * committed list instead of with a measurement in a temporary folder.
 *
 *   node scripts/vitest-electron.cjs run --passWithNoTests --reporter=json --outputFile=<run.json>
 *   node scripts/vitest-failing-list.cjs list <run.json> [header text]      prints the list
 *   node scripts/vitest-failing-list.cjs compare <list.txt> <run.json>      new and no longer failing
 *
 * Line format: "TEST <file relative to code/> > <full test name>" for a failing test, and
 * "FILE <file>" for a test file that failed without a failing test (it did not load or run).
 * Lines starting with "#" are comments. compare exits 1 if there is a new failure.
 */
'use strict'
const fs = require('fs')

function failuresOfRun(jsonPath) {
  const run = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
  const out = new Set()
  for (const file of run.testResults) {
    const rel = file.name.replace(/.*?code[\\/]/, '').replace(/\\/g, '/')
    const failed = file.assertionResults.filter((a) => a.status === 'failed')
    if (file.status === 'failed' && failed.length === 0) out.add(`FILE ${rel}`)
    for (const a of failed) out.add(`TEST ${rel} > ${a.fullName}`)
  }
  return { run, failures: [...out].sort() }
}

function failuresOfList(listPath) {
  return new Set(
    fs
      .readFileSync(listPath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.startsWith('#')),
  )
}

const [cmd, a, b] = process.argv.slice(2)
if (cmd === 'list' && a) {
  const { run, failures } = failuresOfRun(a)
  const header = process.argv.slice(4).join(' ')
  if (header) for (const l of header.split('\\n')) console.log(`# ${l}`)
  console.log(
    `# tests ${run.numTotalTests}, passed ${run.numPassedTests}, failed ${run.numFailedTests}, pending ${run.numPendingTests}, todo ${run.numTodoTests}, failed files ${run.numFailedTestSuites}`,
  )
  for (const l of failures) console.log(l)
} else if (cmd === 'compare' && a && b) {
  const before = failuresOfList(a)
  const { failures } = failuresOfRun(b)
  const now = new Set(failures)
  const added = failures.filter((l) => !before.has(l))
  const gone = [...before].filter((l) => !now.has(l))
  console.log(`NEW FAILURES ${added.length}`)
  for (const l of added) console.log(`  + ${l}`)
  console.log(`NO LONGER FAILING ${gone.length}`)
  for (const l of gone) console.log(`  - ${l}`)
  process.exit(added.length ? 1 : 0)
} else {
  console.error('usage: vitest-failing-list.cjs list <run.json> [header] | compare <list.txt> <run.json>')
  process.exit(2)
}
