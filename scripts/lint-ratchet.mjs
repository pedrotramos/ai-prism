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

/**
 * Repo-relative, posix-separated path; case is preserved (paths are case sensitive on
 * Linux, so two names that differ only by case are two files). `root` may be a posix or a
 * Windows path. Used only to build dedupe keys: the baseline holds counts, never paths.
 */
export function normalizePath(p, root = '') {
  let out = String(p ?? '').replace(/\\/g, '/')
  const r = String(root).replace(/\\/g, '/').replace(/\/+$/, '')
  if (r && out.startsWith(`${r}/`)) out = out.slice(r.length + 1)
  return out.replace(/^(\.\/)+/, '')
}

const shapeError = (tool, want) => new Error(`${tool}: unexpected output shape (no \`${want}\` array); the scanner did not report`)

/** oxlint `--format json` output -> counts. Each distinct finding (file, rule, message, position) counts once. */
export function countOxlint(json, rootDir = root) {
  if (!Array.isArray(json?.diagnostics)) throw shapeError('oxlint', 'diagnostics')
  const seen = new Map()
  for (const d of json.diagnostics) {
    const span = d.labels?.[0]?.span ?? {}
    seen.set([normalizePath(d.filename, rootDir), d.code, d.message, span.line, span.column].join('\0'), d.severity)
  }
  const sev = [...seen.values()]
  return { errors: sev.filter((x) => x === 'error').length, warnings: sev.filter((x) => x === 'warning').length }
}

/** knip `--reporter json` output -> counts for KNIP_CATEGORIES. Each distinct (file, name) counts once per category. */
export function countKnip(json, rootDir = root) {
  if (!Array.isArray(json?.issues)) throw shapeError('knip', 'issues')
  const out = Object.fromEntries(KNIP_CATEGORIES.map((c) => [c, 0]))
  for (const c of KNIP_CATEGORIES) {
    const keys = new Set()
    for (const issue of json.issues) {
      if (!Array.isArray(issue[c])) continue
      for (const item of issue[c]) {
        const names = (Array.isArray(item) ? item : [item]).map((x) => normalizePath(x?.name ?? x, rootDir)).sort()
        keys.add(`${normalizePath(issue.file, rootDir)}\0${names.join('\0')}`)
      }
    }
    out[c] = keys.size
  }
  return out
}

/**
 * A scanner run is trustworthy only if it ran to completion and printed its report.
 * Both tools exit 1 when they REPORT findings (documented), so that is not a failure; a
 * crash, a signal, a spawn error, a config-error exit code (2+), a payload of the wrong
 * shape, or exit 1 with nothing found (the tool failed, it did not find anything) is.
 */
export function validateScannerRun(tool, result, json, findings) {
  if (result.error) throw new Error(`${tool}: could not run: ${result.error.message}`)
  if (result.signal) throw new Error(`${tool}: killed by ${result.signal}`)
  if (result.status !== 0 && result.status !== 1) throw new Error(`${tool}: failed with exit ${result.status}`)
  const key = tool === 'knip' ? 'issues' : 'diagnostics'
  if (!Array.isArray(json?.[key])) throw shapeError(tool, key)
  if (result.status === 1 && findings === 0) throw new Error(`${tool}: exit 1 with no findings; the scanner failed`)
}

function runScanner(tool, args, count) {
  const r = spawnSync('npx', ['--no-install', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  let json = null
  try {
    json = JSON.parse(r.stdout)
  } catch {
    // validateScannerRun reports it with the exit status
  }
  const counts = json && (Array.isArray(json.diagnostics) || Array.isArray(json.issues)) ? count(json) : null
  const total = counts ? Object.values(counts).reduce((x, y) => x + y, 0) : 0
  try {
    validateScannerRun(tool, r, json, total)
  } catch (e) {
    throw new Error(`${e.message}${r.stderr ? ` | stderr: ${r.stderr.slice(0, 300)}` : ''}`)
  }
  return counts
}

function main() {
  let current
  try {
    current = {
      oxlint: runScanner('oxlint', ['oxlint', '--format', 'json'], countOxlint),
      knip: runScanner('knip', ['knip', '--reporter', 'json'], countKnip),
    }
  } catch (e) {
    console.error(`lint-ratchet: SCANNER FAILURE: ${e.message}`)
    return 1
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
