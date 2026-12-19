#!/usr/bin/env node
// RS-4: count ratchet for `oxlint` and `knip` (both run report-only in CI).
//
//   node scripts/lint-ratchet.mjs            # CI: run both tools, fail only if a count GREW
//   node scripts/lint-ratchet.mjs --update   # rewrite tests/ci/lintBaseline.json from the current counts
//
// The baseline (tests/ci/lintBaseline.json) is the debt we carry today. Counts may
// only go down: the cleanup PR that lowers them also runs --update and commits the
// smaller numbers, so the gain is locked in. A count that grows, or a knip category
// the baseline does not know, fails the step.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE = path.join(root, 'tests/ci/lintBaseline.json')

/** knip issue types we ratchet. */
export const KNIP_CATEGORIES = [
  'files',
  'dependencies',
  'devDependencies',
  'unlisted',
  'binaries',
  'unresolved',
  'exports',
  'types',
  'enumMembers',
  'namespaceMembers',
  'duplicates',
]

/**
 * Pure comparison. `current` and `baseline` are `{ oxlint: {errors, warnings}, knip: {<category>: n} }`.
 * A key absent from the baseline counts as 0, so a new non-zero bucket is a regression.
 */
export function compareToBaseline(current, baseline) {
  const regressions = []
  const improvements = []
  for (const group of Object.keys(current)) {
    for (const [k, cur] of Object.entries(current[group])) {
      const base = baseline?.[group]?.[k] ?? 0
      const key = `${group}.${k}`
      if (cur > base) regressions.push({ key, baseline: base, current: cur })
      else if (cur < base) improvements.push({ key, baseline: base, current: cur })
    }
  }
  return { ok: regressions.length === 0, regressions, improvements }
}

/** oxlint `--format json` output -> counts. */
export function countOxlint(json) {
  const d = Array.isArray(json?.diagnostics) ? json.diagnostics : []
  return {
    errors: d.filter((x) => x.severity === 'error').length,
    warnings: d.filter((x) => x.severity === 'warning').length,
  }
}

/** knip `--reporter json` output -> counts for KNIP_CATEGORIES. */
export function countKnip(json) {
  const out = Object.fromEntries(KNIP_CATEGORIES.map((c) => [c, 0]))
  for (const issue of Array.isArray(json?.issues) ? json.issues : []) {
    for (const c of KNIP_CATEGORIES) if (Array.isArray(issue[c])) out[c] += issue[c].length
  }
  return out
}

function runJson(args) {
  // Both tools exit non-zero when they report findings: that is the point, so only
  // an unparsable stdout is a failure of the run itself.
  const r = spawnSync('npx', ['--no-install', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  try {
    return JSON.parse(r.stdout)
  } catch {
    throw new Error(`could not parse \`${args.join(' ')}\` output (exit ${r.status}): ${(r.stderr || r.stdout || '').slice(0, 400)}`)
  }
}

function main() {
  const current = {
    oxlint: countOxlint(runJson(['oxlint', '--format', 'json'])),
    knip: countKnip(runJson(['knip', '--reporter', 'json'])),
  }
  if (process.argv.includes('--update')) {
    writeFileSync(BASELINE, `${JSON.stringify(current, null, 2)}\n`)
    console.log('lint-ratchet: baseline updated', JSON.stringify(current))
    return 0
  }
  const result = compareToBaseline(current, JSON.parse(readFileSync(BASELINE, 'utf8')))
  for (const i of result.improvements) console.log(`lint-ratchet: improved ${i.key}: ${i.baseline} -> ${i.current} (run --update to lock it in)`)
  for (const r of result.regressions) console.error(`lint-ratchet: REGRESSION ${r.key}: baseline ${r.baseline}, now ${r.current}`)
  if (!result.ok) return 1
  console.log('lint-ratchet: ok', JSON.stringify(current))
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main()
