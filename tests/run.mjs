#!/usr/bin/env node
// Unit-test entry point for `npm test` and CI. Discovers every *.test.js /
// *.test.mjs / *.test.ts / *.test.mts under server, shared, scripts, tests and client/src, runs them in
// ONE `node --test` call with an explicit file list, and checks the result.
//
// Why not plain `node --test`: with no file arguments (or an empty list from a
// shell that lacks `mapfile`) Node falls back to its default glob, which also
// matches scripts/load-test.mjs (`*-test.mjs`) and runs it as a "test".
//
//   node tests/run.mjs                         # local: skips are reported, not fatal
//   node tests/run.mjs --fail-on-skip \
//     --expect server/isolation.test.js=19     # CI: no skips, isolation 19/19 (+ rls 16)
//                                            # (an '[infra-skip:' skip reason is a ::warning::, not an error)
//   node tests/run.mjs --list                  # print the discovered files
//   node tests/run.mjs --shard 2/4 ...         # CI: run only shard 2 of 4 (deterministic partition,
//                                              # see partitionFiles); --expect entries for files that
//                                              # live in another shard are not checked here
//
// Files run one at a time (--test-concurrency=1): the isolation and route
// suites both create the schema on a fresh database, and two concurrent
// CREATE TABLE IF NOT EXISTS can race on pg_type.
import { readdirSync, readFileSync, statSync, mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { requirePgPort } from './helpers/requirePgPort.mjs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const TEST_DIRS = ['server', 'shared', 'scripts', 'tests', 'client/src']
// .test.ts / .test.mts run natively: Node >= 22.18 strips the (erasable-only) types.
const TEST_FILE_RE = /\.test\.m?[jt]s$/
const FULL_RUN_TIMEOUT_MS = 60 * 60 * 1000
const SHARD_FLOOR_TIMEOUT_MS = 15 * 60 * 1000

/**
 * The watchdog budget of one `node --test` run. The whole suite takes ~15 min on an idle machine and well over 30 on a busy
 * one (the shell-driven schedulesOauth alone is ~3 min), so a flat 15 min killed healthy local runs. A run owning 1/n of the
 * suite gets 1/n of the full budget, never less than the 15 min a CI shard has always had. `TEST_RUN_TIMEOUT_MS` (a positive
 * number of ms) overrides it; anything else is ignored rather than turned into NaN or "no watchdog".
 */
export function runTimeoutMs(env, shard) {
  const override = Number(env.TEST_RUN_TIMEOUT_MS)
  if (Number.isFinite(override) && override > 0) return override
  const share = shard ? FULL_RUN_TIMEOUT_MS / shard.count : FULL_RUN_TIMEOUT_MS
  return Math.max(SHARD_FLOOR_TIMEOUT_MS, share)
}

/** Repo-relative, sorted test files under TEST_DIRS (node_modules excluded). */
export function discoverTestFiles(root, dirs = TEST_DIRS) {
  const out = []
  const walk = (rel) => {
    let entries
    try {
      entries = readdirSync(path.join(root, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue
      const child = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(child)
      else if (e.isFile() && TEST_FILE_RE.test(e.name)) out.push(child)
    }
  }
  for (const d of dirs) walk(d)
  return out.sort()
}

/**
 * Deterministic partition of the sorted file list into `count` shards, balanced by
 * file size (a cheap proxy for test count/duration): largest-first greedy into the
 * lightest shard, ties broken by index, so the same checkout always yields the same
 * partition on every CI shard. Returns the files of shard `index` (1-based), sorted.
 * Every file lands in exactly one shard.
 */
export function partitionFiles(files, index, count, root) {
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 1 || index > count) {
    throw new Error(`--shard needs <i>/<n> with 1 <= i <= n, got ${index}/${count}`)
  }
  const sized = files.map((f) => {
    let size = 0
    try {
      size = statSync(path.join(root, f)).size
    } catch {}
    return { f, size }
  })
  sized.sort((a, b) => b.size - a.size || (a.f < b.f ? -1 : 1))
  const load = Array(count).fill(0)
  const buckets = Array.from({ length: count }, () => [])
  for (const { f, size } of sized) {
    let k = 0
    for (let i = 1; i < count; i++) if (load[i] < load[k]) k = i
    buckets[k].push(f)
    load[k] += size + 1
  }
  return buckets[index - 1].sort()
}

/**
 * A skip whose reason starts with this marks a known infrastructure flake that
 * the test itself detected narrowly (e.g. client/src/styles/tokens.browser.test.js
 * when Chrome cannot start in the CI container). --fail-on-skip lets these
 * through, each printed as a ::warning::; every other skip still fails CI.
 */
export const INFRA_SKIP_PREFIX = '[infra-skip:'

/**
 * Totals and per-file pass/fail/skip/todo from tests/summary-reporter.mjs
 * output (one JSON object per line). Suites (describe) are not counted as tests.
 */
export function summarizeEvents(text, root) {
  const totals = { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0 }
  const byFile = {}
  const infraSkips = []
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (e.event === 'start' || e.type === 'suite') continue
    const file = e.file ? path.relative(root, e.file).split(path.sep).join('/') : '(unknown)'
    const f = (byFile[file] ||= { pass: 0, fail: 0, skipped: 0, todo: 0 })
    totals.tests++
    const kind = e.event === 'fail' ? 'fail' : e.skip ? 'skipped' : e.todo ? 'todo' : 'pass'
    totals[kind]++
    f[kind]++
    if (kind === 'skipped' && typeof e.skipReason === 'string' && e.skipReason.startsWith(INFRA_SKIP_PREFIX)) {
      infraSkips.push({ file, name: e.name, reason: e.skipReason })
    }
  }
  return { totals, byFile, infraSkips }
}

/**
 * Which file(s) a shard that hit its time limit was running. node's reporter has no file-level completion event, so the
 * events alone cannot tell "finished its tests but the process never exited" from "stuck before its first test". Files run one
 * at a time (--test-concurrency=1), hence:
 *   - `open`: files with a test that started and never finished (certain: that test was running);
 *   - otherwise `candidates`: the last file that reported (every test done: an open handle keeps its process alive) and the
 *     file after it in `files` (no test reported yet: stuck while loading or in a before hook).
 * Returns { open: string[], candidates: string[] }; both empty when nothing reported and `files` is empty.
 */
export function hangCandidates(text, root, files = []) {
  // the same directory can be spelled two ways (macOS: /tmp and /private/tmp): compare resolved paths, or a spelling mismatch
  // escapes the relative path, misses `files` and turns an ambiguous state into a false certainty
  const real = (p) => {
    try {
      return realpathSync(p)
    } catch {
      return p
    }
  }
  const realRoot = real(root)
  let last = null
  const pending = new Map()
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (!e.file) continue
    const rel = path.relative(realRoot, real(e.file)).split(path.sep).join('/')
    last = rel
    pending.set(rel, (pending.get(rel) || 0) + (e.event === 'start' ? 1 : -1))
  }
  const open = [...pending].filter(([, n]) => n > 0).map(([f]) => f)
  if (open.length) return { open, candidates: [] }
  if (last === null) return { open: [], candidates: files.slice(0, 1) }
  const i = files.indexOf(last)
  const next = i >= 0 ? files[i + 1] : undefined
  return { open: [], candidates: next ? [last, next] : [last] }
}

/** The `::error::` lines that name the culprit of a timed-out shard (see hangCandidates). */
export function hangReport({ open, candidates }) {
  if (open.length) return [`::error::the file still running (a test started and never finished): ${open.join(', ')}`]
  if (candidates.length === 1) return [`::error::the file still running: ${candidates[0]}`]
  if (candidates.length) {
    return [
      `::error::the run cannot tell which of these was still running: ${candidates[0]} (every test finished: an open handle keeps its process alive) or ${candidates[1]} (nothing reported yet: stuck while loading or in a before hook)`,
    ]
  }
  return []
}

/** Gate rules; returns { ok, errors, warnings }. */
export function evaluateRun(summary, { exitCode, failOnSkip = false, expect = {} }) {
  const errors = []
  const infra = summary.infraSkips || []
  const warnings = infra.map((s) => `${s.file} > ${s.name}: skipped: ${s.reason}`)
  if (exitCode !== 0) errors.push(`node --test exited ${exitCode}`)
  if (!summary.totals.tests) errors.push('no tests ran')
  const ordinarySkips = summary.totals.skipped - infra.length
  if (failOnSkip && ordinarySkips) errors.push(`${ordinarySkips} skipped test(s); CI requires 0 (is the Postgres service up?)`)
  if (failOnSkip && summary.totals.todo) errors.push(`${summary.totals.todo} todo test(s); CI requires 0`)
  for (const [file, n] of Object.entries(expect)) {
    const got = summary.byFile[file]?.pass ?? 0
    if (got !== n) errors.push(`${file}: expected ${n} passing, got ${got}`)
  }
  return { ok: errors.length === 0, errors, warnings }
}

function parseArgs(argv) {
  const out = { failOnSkip: false, expect: {}, list: false, shard: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--fail-on-skip') out.failOnSkip = true
    else if (a === '--list') out.list = true
    else if (a === '--shard') {
      const m = /^(\d+)\/(\d+)$/.exec(String(argv[++i] || ''))
      if (!m || Number(m[1]) < 1 || Number(m[1]) > Number(m[2])) throw new Error(`--shard needs <i>/<n> with 1 <= i <= n, got "${argv[i]}"`)
      out.shard = { index: Number(m[1]), count: Number(m[2]) }
    }
    else if (a === '--expect') {
      const [file, n] = String(argv[++i] || '').split('=')
      if (!file || !/^\d+$/.test(n || '')) throw new Error(`--expect needs <file>=<count>, got "${argv[i]}"`)
      out.expect[file] = Number(n)
    } else throw new Error(`unknown option ${a}`)
  }
  return out
}

/** The environment the test processes run in: CI's per-job database is disposable (see tests/helpers/disposableDb.mjs). */
export function testChildEnv(env) {
  return String(env.CI ?? '').trim().toLowerCase() === 'true' ? { ...env, AI_PRISM_TEST_DISPOSABLE_DB: '1' } : env
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`${e.message}\n`)
    return 2
  }
  // the DB suites need an explicit PGPORT; fail before any file starts rather than let each one throw
  if (!args.list) {
    try {
      requirePgPort(process.env)
    } catch (e) {
      process.stderr.write(`${e.message}\n`)
      return 2
    }
  }
  const allFiles = discoverTestFiles(root)
  const files = args.shard ? partitionFiles(allFiles, args.shard.index, args.shard.count, root) : allFiles
  if (args.list) {
    process.stdout.write(files.join('\n') + '\n')
    return 0
  }
  if (!files.length) {
    process.stderr.write('::error::no *.test.js / *.test.mjs files found\n')
    return 1
  }
  for (const file of Object.keys(args.expect)) {
    if (!allFiles.includes(file)) {
      process.stderr.write(`::error::--expect names ${file}, which was not discovered\n`)
      return 1
    }
    // sharded: the expectation is enforced by the shard that runs the file
    if (args.shard && !files.includes(file)) delete args.expect[file]
  }
  if (args.shard) process.stdout.write(`Shard ${args.shard.index}/${args.shard.count}: ${files.length} of ${allFiles.length} files\n`)
  process.stdout.write(`Running ${files.length} test file(s):\n${files.map((f) => `  ${f}`).join('\n')}\n\n`)
  const timeoutMs = runTimeoutMs(process.env, args.shard)
  const dir = mkdtempSync(path.join(tmpdir(), 'ai-prism-tests-'))
  const eventsFile = path.join(dir, 'events.jsonl')
  try {
    const run = spawnSync(
      process.execPath,
      [
        '--test',
        '--test-concurrency=1',
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        `--test-reporter=${path.join(root, 'tests', 'summary-reporter.mjs')}`,
        `--test-reporter-destination=${eventsFile}`,
        ...files,
      ],
      // a hung DB connection must not eat the whole CI job budget
      // CI's database is a per-job service container, so tests that write org-wide rows (tests/helpers/disposableDb.mjs)
      // may run there; locally the guard skips them on the persistent dev database (ai_prism)
      {
        cwd: root,
        stdio: 'inherit',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        env: testChildEnv(process.env),
      }
    )
    const eventsText = readFileSync(eventsFile, 'utf8')
    if (run.error?.code === 'ETIMEDOUT') {
      process.stderr.write(`::error::node --test killed after ${timeoutMs / 60000} min (a slow machine can exceed it: raise TEST_RUN_TIMEOUT_MS before suspecting a hang)\n`)
      for (const l of hangReport(hangCandidates(eventsText, root, files))) process.stderr.write(`${l}\n`)
    }
    const summary = summarizeEvents(eventsText, root)
    const { ok, errors, warnings } = evaluateRun(summary, { exitCode: run.status ?? 1, failOnSkip: args.failOnSkip, expect: args.expect })
    const t = summary.totals
    process.stdout.write(`\n${files.length} files · ${t.tests} tests · ${t.pass} pass · ${t.fail} fail · ${t.skipped} skipped · ${t.todo} todo\n`)
    if (!args.failOnSkip && t.skipped) process.stdout.write(`note: ${t.skipped} skipped (needs a local Postgres with pgvector: npm run local:up)\n`)
    for (const w of warnings) process.stdout.write(`::warning::${w}\n`)
    for (const e of errors) process.stderr.write(`::error::${e}\n`)
    return ok ? 0 : 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main())
}
