// RS-4 r1: the ratchet fails closed on scanner failure, and its counts are OS independent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { countOxlint, countKnip, validateScannerRun, normalizePath } from '../../scripts/lint-ratchet.mjs'

const OK = { status: 0 }
const ox = (files) => ({ diagnostics: files.map((f, i) => ({ severity: 'error', code: 'eslint(no-empty)', filename: f, message: 'm', labels: [{ span: { line: i + 1, column: 1 } }] })) })

test('scanner failure is distinguished from findings', () => {
  // exit 1 WITH findings is the tools' documented "I found something"
  assert.doesNotThrow(() => validateScannerRun('oxlint', { status: 1 }, ox(['a.ts']), 1))
  assert.doesNotThrow(() => validateScannerRun('knip', { status: 0 }, { issues: [] }, 0))
  // crash / config error codes, signals, spawn errors
  assert.throws(() => validateScannerRun('oxlint', { status: 2 }, ox(['a.ts']), 1), /exit 2/)
  assert.throws(() => validateScannerRun('knip', { status: null, signal: 'SIGKILL' }, { issues: [] }, 0), /SIGKILL/)
  assert.throws(() => validateScannerRun('knip', { status: null, error: new Error('ENOENT') }, { issues: [] }, 0), /ENOENT/)
  // exit 1 but nothing found: the tool failed, it did not find anything
  assert.throws(() => validateScannerRun('oxlint', { status: 1 }, ox([]), 0), /no findings/)
  // wrong JSON shape is a failure even on exit 0
  assert.throws(() => validateScannerRun('oxlint', OK, { error: 'x' }, 0), /shape/)
  assert.throws(() => validateScannerRun('knip', OK, { error: 'x' }, 0), /shape/)
  assert.throws(() => validateScannerRun('knip', OK, null, 0), /shape/)
})

test('count helpers reject a payload of the wrong shape instead of counting zero', () => {
  assert.throws(() => countOxlint({ error: 'x' }), /shape/)
  assert.throws(() => countKnip({ error: 'x' }), /shape/)
})

test('normalizePath: posix, repo-relative, case preserved', () => {
  const root = '/work/repo'
  assert.equal(normalizePath('server\\a\\B.ts', root), 'server/a/B.ts')
  assert.equal(normalizePath('./server/a/B.ts', root), 'server/a/B.ts')
  assert.equal(normalizePath('/work/repo/server/a/B.ts', root), 'server/a/B.ts')
  assert.equal(normalizePath('C:\\work\\repo\\server\\a\\B.ts', 'C:\\work\\repo'), 'server/a/B.ts')
  assert.notEqual(normalizePath('server/a/b.ts', root), normalizePath('server/a/B.ts', root))
})

test('oxlint counts are identical for posix, Windows-style, absolute and shuffled input', () => {
  const posix = ox(['server/a.ts', 'server/B.ts', 'client/src/c.tsx'])
  const win = ox(['server\\a.ts', '.\\server\\B.ts', 'client\\src\\c.tsx'])
  const shuffled = { diagnostics: [...posix.diagnostics].reverse() }
  const a = countOxlint(posix)
  assert.deepEqual(countOxlint(win), a)
  assert.deepEqual(countOxlint(shuffled), a)
  assert.deepEqual(a, { errors: 3, warnings: 0 })
})

test('case-differing paths stay distinct (case sensitive), same path twice is one finding', () => {
  const d = { severity: 'error', code: 'eslint(no-empty)', message: 'm', labels: [{ span: { line: 1, column: 1 } }] }
  assert.equal(countOxlint({ diagnostics: [{ ...d, filename: 'server/a.ts' }, { ...d, filename: 'server/A.ts' }] }).errors, 2)
  assert.equal(countOxlint({ diagnostics: [{ ...d, filename: 'server/a.ts' }, { ...d, filename: 'server\\a.ts' }] }).errors, 1)
})

test('knip counts are identical for Windows-style paths and any order', () => {
  const mk = (p1, p2) => ({ issues: [{ file: p1, files: [{ name: p1 }], exports: [{ name: 'x' }, { name: 'y' }] }, { file: p2, types: [{ name: 'T' }] }] })
  const a = countKnip(mk('server/a.ts', 'shared/B.js'))
  assert.deepEqual(countKnip(mk('server\\a.ts', '.\\shared\\B.js')), a)
  assert.deepEqual(countKnip({ issues: [...mk('server/a.ts', 'shared/B.js').issues].reverse() }), a)
  assert.equal(a.files, 1); assert.equal(a.exports, 2); assert.equal(a.types, 1)
})

test('baseline is count-only: no path or string values', () => {
  const walk = (v) => (typeof v === 'object' && v !== null ? Object.values(v).every(walk) : Number.isInteger(v))
  return import('node:fs').then(({ readFileSync }) => {
    const b = JSON.parse(readFileSync(new URL('./lintBaseline.json', import.meta.url), 'utf8'))
    assert.ok(walk(b))
  })
})
