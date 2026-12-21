// Tests for tests/run.mjs, the unit-test entry point CI and `npm test` use.
// It exists because `node --test` with an EMPTY file list silently falls back
// to its default glob, which also matches scripts/load-test.mjs (`*-test.mjs`).
//   node --test tests/runner.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { discoverTestFiles, summarizeEvents, evaluateRun, hangCandidates, hangReport, runTimeoutMs, TEST_DIRS } from './run.mjs'

test('the suite covers server, shared, scripts, tests and client/src', () => {
  assert.deepEqual(TEST_DIRS, ['server', 'shared', 'scripts', 'tests', 'client/src'])
})

test('discoverTestFiles finds *.test.js/*.test.mjs only, sorted, skipping node_modules and *-test.mjs', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'runner-'))
  const files = [
    'server/a.test.js',
    'server/z.test.mjs',
    'scripts/load-test.mjs',
    'client/src/lib/b.test.js',
    'client/src/node_modules/pkg/c.test.js',
    'client/e2e/flows.spec.mjs',
    'shared/helper.js',
  ]
  for (const f of files) {
    mkdirSync(path.join(root, path.dirname(f)), { recursive: true })
    writeFileSync(path.join(root, f), '')
  }
  assert.deepEqual(discoverTestFiles(root), ['client/src/lib/b.test.js', 'server/a.test.js', 'server/z.test.mjs'])
})

test('discoverTestFiles also finds *.test.ts and *.test.mts (a .test.ts that is not listed would never run)', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'runner-ts-'))
  const files = [
    'server/a.test.ts',
    'shared/b.test.mts',
    'server/c.test.js',
    'server/not-a-test.ts',
    'server/d.test.tsx',
    'server/e.test.ts.bak',
    'server/node_modules/pkg/f.test.ts',
  ]
  for (const f of files) {
    mkdirSync(path.join(root, path.dirname(f)), { recursive: true })
    writeFileSync(path.join(root, f), '')
  }
  assert.deepEqual(discoverTestFiles(root), ['server/a.test.ts', 'server/c.test.js', 'shared/b.test.mts'])
})

// The silent hole: a test file the runner does not list passes forever because
// it never runs. Every tracked *.test.* script under the test dirs, whatever
// its JS/TS flavour, must be in the discovered list.
test('every tracked *.test.<js|mjs|cjs|jsx|ts|mts|cts|tsx> file under the test dirs is discovered', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const tracked = execFileSync('git', ['ls-files', '-z', '--', ...TEST_DIRS], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((f) => /\.test\.[cm]?[jt]sx?$/.test(f) && !f.split('/').includes('node_modules'))
  assert.ok(tracked.length > 100, `expected the repo's test files, got ${tracked.length}`)
  const found = new Set(discoverTestFiles(root))
  assert.deepEqual(tracked.filter((f) => !found.has(f)), [])
})

// One JSON line per finished test, as tests/summary-reporter.mjs writes them.
const ev = (event, file, extra = {}) => JSON.stringify({ event, file, name: 'x', nesting: 0, type: 'test', skip: false, todo: false, ...extra })
const EVENTS = [
  ev('pass', '/repo/server/isolation.test.js'),
  ev('pass', '/repo/server/isolation.test.js', { skip: true }),
  ev('fail', '/repo/tests/routes.test.mjs'),
  ev('pass', '/repo/tests/routes.test.mjs', { type: 'suite' }), // a describe() is not a test
  ev('pass', '/repo/tests/routes.test.mjs', { todo: true, nesting: 1 }),
].join('\n')

test('summarizeEvents counts tests (not suites) overall and per file, including skips and todos', () => {
  const s = summarizeEvents(EVENTS, '/repo')
  assert.deepEqual(s.totals, { tests: 4, pass: 1, fail: 1, skipped: 1, todo: 1 })
  assert.deepEqual(s.byFile['server/isolation.test.js'], { pass: 1, fail: 0, skipped: 1, todo: 0 })
  assert.deepEqual(s.byFile['tests/routes.test.mjs'], { pass: 0, fail: 1, skipped: 0, todo: 1 })
})

test('evaluateRun: skips fail the run only with failOnSkip; expectations need exact passes', () => {
  const s = summarizeEvents(EVENTS.replace('"event":"fail"', '"event":"pass"').split('\n').filter((l) => !l.includes('"todo":true')).join('\n'), '/repo')
  assert.deepEqual(evaluateRun(s, { exitCode: 0 }).errors, [])
  assert.match(evaluateRun(s, { exitCode: 0, failOnSkip: true }).errors.join(' '), /1 skipped/)
  const exp = evaluateRun(s, { exitCode: 0, expect: { 'server/isolation.test.js': 2 } })
  assert.match(exp.errors.join(' '), /server\/isolation\.test\.js: expected 2 passing, got 1/)
  assert.deepEqual(evaluateRun(s, { exitCode: 0, expect: { 'tests/routes.test.mjs': 1 } }).errors, [])
  assert.match(evaluateRun(s, { exitCode: 1 }).errors.join(' '), /node --test exited 1/)
})

test('evaluateRun refuses an empty run', () => {
  const s = summarizeEvents('', '/repo')
  assert.match(evaluateRun(s, { exitCode: 0 }).errors.join(' '), /no tests ran/)
})

// A test skipped with a reason starting '[infra-skip:' is a known infrastructure
// flake (e.g. client/src/styles/tokens.browser.test.js when Chrome cannot start
// in the CI container). --fail-on-skip lets it through as a warning; every other
// skip still fails the run.
const INFRA = '[infra-skip:chrome-launch] Chrome did not start under CI with the dbus launch-flake signature'
const SKIPS = (...reasons) => summarizeEvents([
  ev('pass', '/repo/server/isolation.test.js'),
  ...reasons.map((r) => ev('pass', '/repo/client/src/styles/tokens.browser.test.js', { skip: true, skipReason: r })),
].join('\n'), '/repo')

test('evaluateRun: under failOnSkip an [infra-skip:] skip passes and comes back as a warning', () => {
  const r = evaluateRun(SKIPS(INFRA, INFRA), { exitCode: 0, failOnSkip: true })
  assert.deepEqual(r.errors, [])
  assert.equal(r.ok, true)
  assert.equal(r.warnings.length, 2)
  assert.equal(r.warnings[0], `client/src/styles/tokens.browser.test.js > x: skipped: ${INFRA}`)
})

test('evaluateRun: under failOnSkip an ordinary skip still fails, even next to an [infra-skip:] one', () => {
  for (const other of [undefined, null, 'needs Postgres', 'no Chrome found [infra-skip:chrome-launch]', ' [infra-skip:x]']) {
    const r = evaluateRun(SKIPS(INFRA, other), { exitCode: 0, failOnSkip: true })
    assert.equal(r.ok, false, String(other))
    assert.match(r.errors.join(' '), /1 skipped test\(s\); CI requires 0/, String(other))
  }
})

test('summary reporter records a string skip reason, and null for a bare skip', async () => {
  const { default: reporter } = await import('./summary-reporter.mjs')
  async function* source() {
    yield { type: 'test:pass', data: { file: '/f.test.js', name: 'a', nesting: 0, details: { type: 'test' }, skip: INFRA } }
    yield { type: 'test:pass', data: { file: '/f.test.js', name: 'b', nesting: 0, details: { type: 'test' }, skip: true } }
    yield { type: 'test:pass', data: { file: '/f.test.js', name: 'c', nesting: 0, details: { type: 'test' } } }
  }
  const lines = []
  for await (const l of reporter(source())) lines.push(JSON.parse(l))
  assert.deepEqual(lines.map((l) => [l.skip, l.skipReason]), [[true, INFRA], [true, null], [false, null]])
})

// --shard i/n (CI matrix): a deterministic partition, every file in exactly one shard
import { partitionFiles } from './run.mjs'

test('partitionFiles: every file lands in exactly one shard, deterministically', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const all = discoverTestFiles(root)
  for (const n of [1, 3, 4]) {
    const shards = Array.from({ length: n }, (_, i) => partitionFiles(all, i + 1, n, root))
    assert.deepEqual(shards.flat().sort(), all, `${n} shards cover the suite exactly once`)
    assert.deepEqual(shards, Array.from({ length: n }, (_, i) => partitionFiles(all, i + 1, n, root)), 'same input, same partition')
    if (n > 1) for (const s of shards) assert.ok(s.length > 0, 'no empty shard')
  }
})

test('partitionFiles rejects an out-of-range shard', () => {
  assert.throws(() => partitionFiles(['a.test.js'], 0, 4, '.'), /--shard/)
  assert.throws(() => partitionFiles(['a.test.js'], 5, 4, '.'), /--shard/)
})

test('--list --shard prints only that shard, and rejects a malformed value', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const run = (...a) => execFileSync(process.execPath, ['tests/run.mjs', '--list', ...a], { cwd: root, encoding: 'utf8' }).trim().split('\n')
  const all = run()
  const parts = [1, 2, 3].flatMap((i) => run('--shard', `${i}/3`))
  assert.deepEqual(parts.sort(), all)
  assert.throws(() => run('--shard', '4/3'), /--shard needs/)
  assert.throws(() => run('--shard', 'x'), /--shard needs/)
})

test('hangCandidates: a started-and-unfinished test names its file; start markers are not counted as tests', () => {
  const line = (e) => JSON.stringify(e)
  const files = ['server/a.test.js', 'server/b.test.js', 'server/c.test.js']
  const done = [
    line({ event: 'start', file: '/repo/server/a.test.js', name: 'a', nesting: 0 }),
    line({ event: 'pass', file: '/repo/server/a.test.js', name: 'a', nesting: 0, type: 'test' }),
  ]
  const open = [...done, line({ event: 'start', file: '/repo/server/b.test.js', name: 'suite', nesting: 0 })].join('\n')
  assert.deepEqual(hangCandidates(open, '/repo', files), { open: ['server/b.test.js'], candidates: [] })
  assert.equal(summarizeEvents(open, '/repo').totals.tests, 1)
  assert.deepEqual(hangCandidates('', '/repo', files), { open: [], candidates: ['server/a.test.js'] })
  assert.deepEqual(hangCandidates('not json\n', '/repo'), { open: [], candidates: [] })
})

test('hangCandidates: a root and a reporter path that spell the same directory differently (/tmp vs /private/tmp) still match (QA r2, D104)', (t) => {
  // a real symlink, so the test does not depend on the host: `alias` -> `real`, the reporter prints the resolved spelling
  const base = mkdtempSync(path.join(tmpdir(), 'hang-alias-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const real = path.join(base, 'real')
  const alias = path.join(base, 'alias')
  mkdirSync(path.join(real, 'tests'), { recursive: true })
  writeFileSync(path.join(real, 'tests', 'a.test.mjs'), '')
  symlinkSync(real, alias)
  const events = [
    JSON.stringify({ event: 'start', file: path.join(real, 'tests/a.test.mjs'), name: 'ok', nesting: 0 }),
    JSON.stringify({ event: 'pass', file: path.join(real, 'tests/a.test.mjs'), name: 'ok', nesting: 0, type: 'test' }),
  ].join('\n')
  const got = hangCandidates(events, alias, ['tests/a.test.mjs', 'tests/b.test.mjs'])
  assert.deepEqual(got, { open: [], candidates: ['tests/a.test.mjs', 'tests/b.test.mjs'] })
  // and the other way round: root resolved, reporter path through the alias
  const events2 = events.split(real).join(alias)
  assert.deepEqual(hangCandidates(events2, real, ['tests/a.test.mjs', 'tests/b.test.mjs']), got)
  // a file that no longer exists on disk (deleted mid-run) falls back to the plain spelling instead of throwing
  assert.deepEqual(hangCandidates(JSON.stringify({ event: 'start', file: '/nope/x.test.mjs', name: 'x', nesting: 0 }), '/nope', ['x.test.mjs']).open, ['x.test.mjs'])
})

test('hangCandidates: a file whose tests all passed but whose process stays alive is a candidate, next to the file after it (QA r1)', () => {
  const events = [
    JSON.stringify({ event: 'start', file: '/repo/server/finished.test.mjs', name: 'completed', nesting: 0 }),
    JSON.stringify({ event: 'pass', file: '/repo/server/finished.test.mjs', name: 'completed', nesting: 0, type: 'test' }),
  ].join('\n')
  const got = hangCandidates(events, '/repo', ['server/finished.test.mjs', 'server/next.test.mjs'])
  assert.deepEqual(got, { open: [], candidates: ['server/finished.test.mjs', 'server/next.test.mjs'] })
  const [msg] = hangReport(got)
  assert.match(msg, /cannot tell which/)
  assert.match(msg, /server\/finished\.test\.mjs \(every test finished: an open handle/)
  assert.match(msg, /server\/next\.test\.mjs \(nothing reported yet/)
  // the last file of the shard has no successor
  assert.deepEqual(hangCandidates(events, '/repo', ['server/finished.test.mjs']).candidates, ['server/finished.test.mjs'])
  assert.deepEqual(hangReport({ open: [], candidates: [] }), [])
})

test('the watchdog budget scales with the share of the suite a run owns: 60 min whole, 15 min floor for a CI shard, TEST_RUN_TIMEOUT_MS wins', () => {
  const min = 60 * 1000
  assert.equal(runTimeoutMs({}, null), 60 * min)
  assert.equal(runTimeoutMs({}, { index: 1, count: 2 }), 30 * min)
  assert.equal(runTimeoutMs({}, { index: 3, count: 4 }), 15 * min)
  assert.equal(runTimeoutMs({}, { index: 1, count: 8 }), 15 * min, 'never below the 15 min CI shard budget')
  assert.equal(runTimeoutMs({ TEST_RUN_TIMEOUT_MS: '120000' }, null), 120000)
  assert.equal(runTimeoutMs({ TEST_RUN_TIMEOUT_MS: 'abc' }, null), 60 * min, 'a non-numeric override is ignored, not NaN')
  assert.equal(runTimeoutMs({ TEST_RUN_TIMEOUT_MS: '0' }, null), 60 * min, 'zero would mean no watchdog: ignored')
})
