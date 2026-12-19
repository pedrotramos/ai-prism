// RS-4 tooling: the lint/knip count ratchet and the files that configure it.
// CI runs `npm run lint` and `npm run knip` report-only; the ratchet
// (scripts/lint-ratchet.mjs vs tests/ci/lintBaseline.json) fails only when a
// count GROWS. L6 (the unexport cleanup) lowers the baseline later.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareToBaseline, KNIP_CATEGORIES } from '../../scripts/lint-ratchet.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')
const pkg = JSON.parse(read('package.json'))

const baseline = { oxlint: { errors: 10, warnings: 5 }, knip: { files: 3, exports: 4, types: 2 } }

test('ratchet: equal counts pass', () => {
  const r = compareToBaseline(baseline, baseline)
  assert.equal(r.ok, true)
  assert.deepEqual(r.regressions, [])
})

test('ratchet: a count that shrinks passes and is reported as an improvement', () => {
  const r = compareToBaseline({ oxlint: { errors: 9, warnings: 5 }, knip: { files: 3, exports: 4, types: 2 } }, baseline)
  assert.equal(r.ok, true)
  assert.deepEqual(r.improvements.map((i) => i.key), ['oxlint.errors'])
})

test('ratchet: a count that grows fails and names the key', () => {
  const r = compareToBaseline({ oxlint: { errors: 10, warnings: 5 }, knip: { files: 3, exports: 5, types: 2 } }, baseline)
  assert.equal(r.ok, false)
  assert.deepEqual(r.regressions.map((i) => i.key), ['knip.exports'])
})

test('ratchet: a category missing from the baseline fails (no silent new bucket)', () => {
  const r = compareToBaseline({ oxlint: { errors: 1, warnings: 0 }, knip: { files: 0, exports: 0, types: 0, enumMembers: 1 } }, baseline)
  assert.equal(r.ok, false)
  assert.ok(r.regressions.some((i) => i.key === 'knip.enumMembers'))
})

test('knip categories cover the issue types we track', () => {
  for (const c of ['files', 'dependencies', 'devDependencies', 'unlisted', 'exports', 'types']) assert.ok(KNIP_CATEGORIES.includes(c), c)
})

test('baseline file is well-formed integers for every tracked count', () => {
  const b = JSON.parse(read('tests/ci/lintBaseline.json'))
  assert.ok(Number.isInteger(b.oxlint.errors) && Number.isInteger(b.oxlint.warnings))
  for (const c of KNIP_CATEGORIES) assert.ok(Number.isInteger(b.knip[c]) && b.knip[c] >= 0, c)
})

test('configs and scripts exist; tool versions are exact pins', () => {
  assert.ok(existsSync(path.join(root, 'knip.json')))
  assert.ok(existsSync(path.join(root, '.oxlintrc.json')))
  // report-only locally too: the findings must not turn `npm run lint` / `npm run knip` red
  assert.match(pkg.scripts.lint, /^oxlint( \|\| exit 0)?$/)
  assert.match(pkg.scripts.knip, /^knip --no-exit-code$/)
  assert.equal(pkg.scripts['lint:ratchet'], 'node scripts/lint-ratchet.mjs')
  for (const d of ['knip', 'oxlint', 'oxlint-tsgolint']) {
    assert.match(pkg.devDependencies[d] ?? '', /^\d+\.\d+\.\d+$/, `${d} pinned exactly`)
  }
})

test('lockfile resolves from registry.npmjs.org only', () => {
  assert.doesNotMatch(read('package-lock.json'), /npm-proxy\.cloud\.databricks\.com/)
})

test('CI runs lint and knip report-only plus the ratchet', () => {
  const ci = read('.github/workflows/ci.yml')
  assert.match(ci, /npm run lint/)
  assert.match(ci, /npm run knip/)
  assert.match(ci, /node scripts\/lint-ratchet\.mjs/)
  // report-only: the lint/knip steps must not gate (continue-on-error), the ratchet does
  const step = (name) => ci.split('- name:').find((s) => s.includes(name)) ?? ''
  assert.match(step('npm run lint'), /continue-on-error: true/)
  assert.match(step('npm run knip'), /continue-on-error: true/)
  assert.doesNotMatch(step('lint-ratchet.mjs'), /continue-on-error/)
})
