// No test may reach the owner's dev database (127.0.0.1:55432, `npm run local:up`) by accident: the port
// comes from an explicit PGPORT, never from a default. This file pins (1) the helper every DB test calls,
// (2) the runner failing fast without PGPORT, and (3) a scan that fails when any test code defaults PGPORT
// or hardcodes the dev port.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { requirePgPort, PGPORT_REQUIRED_MESSAGE } from './helpers/requirePgPort.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('requirePgPort throws the clear message when PGPORT is unset or blank', () => {
  assert.equal(
    PGPORT_REQUIRED_MESSAGE,
    'PGPORT is not set: DB tests need an explicit port (local dev: PGPORT=55432 after npm run local:up)'
  )
  for (const env of [{}, { PGPORT: '' }, { PGPORT: '   ' }]) {
    assert.throws(() => requirePgPort(env), { message: PGPORT_REQUIRED_MESSAGE })
  }
})

test('requirePgPort returns the explicit port and never writes a default into the env', () => {
  const env = { PGPORT: '5999' }
  assert.equal(requirePgPort(env), '5999')
  assert.deepEqual(env, { PGPORT: '5999' })
  const unset = {}
  assert.throws(() => requirePgPort(unset))
  assert.equal('PGPORT' in unset, false)
})

test('node tests/run.mjs without PGPORT fails fast with the helper message and runs nothing', () => {
  const env = { ...process.env }
  delete env.PGPORT
  const res = spawnSync(process.execPath, [path.join(ROOT, 'tests', 'run.mjs')], { cwd: ROOT, env, encoding: 'utf8', timeout: 30_000 })
  assert.notEqual(res.status, 0)
  assert.ok(res.stderr.includes(PGPORT_REQUIRED_MESSAGE), `stderr: ${res.stderr}`)
  assert.ok(!res.stdout.includes('Running '), 'no test file may start without PGPORT')
})

// test code = *.test.* anywhere under these roots, plus everything under tests/ (helpers, runner)
const ROOTS = ['server', 'shared', 'scripts', 'tests', 'client/src']
const CODE = /\.(m?js|cjs|m?ts)$/
// the dev-port GUARD and the helper's own message legitimately name the number
const ALLOWED = new Set([
  'tests/helpers/disposableDb.mjs',
  'tests/helpers/disposableDb.test.mjs',
  'tests/helpers/requirePgPort.mjs',
  'tests/pgPortRequired.test.mjs',
])
const SKIP_DIR = new Set(['node_modules', 'dist', '.git', 'fixtures'])

function* walk(dir) {
  for (const name of readdirSync(path.join(ROOT, dir))) {
    if (SKIP_DIR.has(name)) continue
    const rel = `${dir}/${name}`
    if (statSync(path.join(ROOT, rel)).isDirectory()) yield* walk(rel)
    else yield rel
  }
}
const testCode = () =>
  ROOTS.flatMap((r) => [...walk(r)]).filter((f) => CODE.test(f) && (f.startsWith('tests/') || /\.test\./.test(f)) && !ALLOWED.has(f))

test('no test file or test helper defaults PGPORT or mentions the dev port 55432', () => {
  const offenders = []
  for (const f of testCode()) {
    readFileSync(path.join(ROOT, f), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (/PGPORT\s*(\|\||\?\?)/.test(line) || /55432/.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim().slice(0, 100)}`)
      })
  }
  assert.deepEqual(offenders, [], `tests must call requirePgPort(env) instead of defaulting PGPORT:\n${offenders.join('\n')}`)
})
