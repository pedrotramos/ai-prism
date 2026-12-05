// Advisory-lock keys must be distinct across server/: two sweeps that share a key skip each other
// (pg_try_advisory_*lock returns false for the second), so one silently never runs while the other is held.
// The share sweep used to share 0x41505234 ("APR4") with the agent scheduler claim.
//
//   node --test server/retentionLockKeys.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SHARE_SWEEP_LOCK_KEY } from './retention.ts'

const SERVER = path.dirname(fileURLToPath(import.meta.url))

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

test('every *_LOCK_KEY constant in server/ has a distinct value', () => {
  const re = /\b(?:export\s+)?const\s+([A-Z0-9_]*_LOCK_KEY)(?:\s*:\s*[^=]+)?\s*=\s*(0x[0-9a-fA-F_]+|\d[\d_]*)/g
  const seen = new Map<number, string>()
  let count = 0
  for (const file of sourceFiles(SERVER)) {
    const text = fs.readFileSync(file, 'utf8')
    for (const m of text.matchAll(re)) {
      count++
      const value = Number(m[2].replaceAll('_', ''))
      const where = `${m[1]} (${path.relative(SERVER, file)})`
      assert.ok(!seen.has(value), `lock key 0x${value.toString(16)} is shared by ${seen.get(value)} and ${where}`)
      seen.set(value, where)
    }
  }
  assert.ok(count >= 5, `the scan found only ${count} *_LOCK_KEY constants; the pattern drifted`)
})

test('the share sweep lock key is "APR5"', () => {
  assert.equal(SHARE_SWEEP_LOCK_KEY, 0x41505235)
})
