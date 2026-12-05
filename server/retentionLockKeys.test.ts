// Advisory-lock keys must be distinct across server/: two sweeps that share a key skip each other
// (pg_try_advisory_*lock returns false for the second), so one silently never runs while the other is held.
// The share sweep used to share 0x41505234 ("APR4") with the agent scheduler claim.
//
// The scan reads every non-test source under server/ and collects each `[export] const X_LOCK_KEY[: type] = <number>`
// (also `X_LOCK`), exported or not, typed or not, hex or decimal, with numeric separators. Values are evaluated to a
// number before comparing, so 0x41505235 and 1095782965 are the same key.
//
//   node --test server/retentionLockKeys.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SHARE_SWEEP_LOCK_KEY } from './retention.ts'

const SERVER = path.dirname(fileURLToPath(import.meta.url))
// the fixed-value lock constants in server/ today: migrate, retention x3, agent scheduler, bootstrap audit
const MIN_EXPECTED = 6

const LOCK_DECL =
  /\b(?:export\s+)?const\s+([A-Z0-9_]*_LOCK(?:_KEY)?)(?:\s*:\s*[^=\n]+)?\s*=\s*(0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*)\b/g

function lockKeys(text: string): { name: string; value: number }[] {
  return [...text.matchAll(LOCK_DECL)].map((m) => ({ name: m[1]!, value: Number(m[2]!.replaceAll('_', '')) }))
}

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...sourceFiles(p))
    else if (/\.(ts|js|mjs|mts)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p)
  }
  return out
}

function duplicates(files: { where: string; text: string }[]): string[] {
  const seen = new Map<number, string>()
  const dups: string[] = []
  for (const f of files) {
    for (const k of lockKeys(f.text)) {
      const where = `${k.name} (${f.where})`
      const prev = seen.get(k.value)
      if (prev) dups.push(`lock key 0x${k.value.toString(16)} is shared by ${prev} and ${where}`)
      else seen.set(k.value, where)
    }
  }
  return dups
}

test('every *_LOCK_KEY constant in server/ has a distinct value', () => {
  const files = sourceFiles(SERVER).map((f) => ({ where: path.relative(SERVER, f), text: fs.readFileSync(f, 'utf8') }))
  const count = files.reduce((n, f) => n + lockKeys(f.text).length, 0)
  assert.ok(count >= MIN_EXPECTED, `the scan found ${count} lock constants, expected at least ${MIN_EXPECTED}; the pattern drifted`)
  assert.deepEqual(duplicates(files), [])
})

test('the scan catches a duplicate in any declaration form, and compares numeric values', () => {
  const decl = (line: string) => [
    { where: 'a.ts', text: 'export const A_LOCK_KEY = 0x41505235' },
    { where: 'b.ts', text: line },
  ]
  for (const line of [
    'const DECOY_LOCK_KEY: number = 0x41505235', // unexported + typed (the QA r1 decoy)
    'export const DECOY_LOCK_KEY: number = 0x41505235',
    'const DECOY_LOCK_KEY = 0x41505235',
    'const DECOY_LOCK_KEY = 1095782965', // decimal spelling of the same number
    'const DECOY_LOCK_KEY = 0x4150_5235', // numeric separator
    'const DECOY_LOCK = 0x41505235', // *_LOCK without _KEY
  ]) assert.equal(duplicates(decl(line)).length, 1, line)
  assert.deepEqual(duplicates(decl('const OTHER_LOCK_KEY: number = 0x41505299')), [])
  assert.deepEqual(duplicates(decl('const LOCK_TIMEOUT = 0x41505235')), []) // not a lock key
})

test('the share sweep lock key is "APR5"', () => {
  assert.equal(SHARE_SWEEP_LOCK_KEY, 0x41505235)
})
