// The bundle budget gate (scripts/check-chart-chunks.mjs): pass/fail on a fixture dist, so CI can trust its exit code.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { INITIAL_BASELINE_GZ, CHUNK_LIMIT_GZ, evaluate } from '../scripts/check-chart-chunks.mjs'

const script = path.resolve('scripts/check-chart-chunks.mjs')
// incompressible bytes: gzip size ~= raw size
const noise = (n) => randomBytes(n)

function fixture({ entryBytes, chartBytes }) {
  const dist = mkdtempSync(path.join(tmpdir(), 'chunk-gate-'))
  mkdirSync(path.join(dist, '.vite'), { recursive: true })
  mkdirSync(path.join(dist, 'assets'))
  writeFileSync(path.join(dist, 'assets/index.js'), noise(entryBytes))
  writeFileSync(path.join(dist, 'assets/chart.js'), noise(chartBytes))
  writeFileSync(path.join(dist, '.vite/manifest.json'), JSON.stringify({
    'index.html': { file: 'assets/index.js', isEntry: true },
    'src/components/blocks/ChartView.tsx': { file: 'assets/chart.js', src: 'src/components/blocks/ChartView.tsx' },
  }))
  return dist
}
const run = (dist) => spawnSync(process.execPath, [script, dist], { encoding: 'utf8' })

void test('evaluate: the entry over the baseline fails, at it passes', () => {
  assert.equal(evaluate({ entry: { file: 'e.js', gz: INITIAL_BASELINE_GZ }, chart: [] }), 0)
  assert.equal(evaluate({ entry: { file: 'e.js', gz: INITIAL_BASELINE_GZ + 1 }, chart: [] }), 1)
  assert.equal(evaluate({ entry: null, chart: [] }), 1)
})

void test('evaluate: a chart chunk over 250 KB fails', () => {
  assert.equal(evaluate({ entry: { file: 'e.js', gz: 1 }, chart: [{ file: 'c.js', src: 'c', why: 'x', gz: CHUNK_LIMIT_GZ + 1 }] }), 1)
})

void test('script exits 0 on a dist inside the budget', () => {
  const r = run(fixture({ entryBytes: 50_000, chartBytes: 50_000 }))
  assert.equal(r.status, 0, r.stdout)
})

void test('script exits 1 when the entry grew past the baseline', () => {
  const r = run(fixture({ entryBytes: INITIAL_BASELINE_GZ + 20_000, chartBytes: 1000 }))
  assert.equal(r.status, 1)
  assert.match(r.stdout, /initial bundle grew/)
  assert.doesNotMatch(r.stdout, /chart chunk\(s\) over/)
})

void test('script exits 1 when a chart chunk is over 250 KB', () => {
  const r = run(fixture({ entryBytes: 1000, chartBytes: CHUNK_LIMIT_GZ + 20_000 }))
  assert.equal(r.status, 1)
})
