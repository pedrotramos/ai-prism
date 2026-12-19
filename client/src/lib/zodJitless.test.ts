// The browser bundle runs under an enforced script-src without 'unsafe-eval': zod 4's JIT probes `new Function('')`, which the browser reports as
// an enforced `eval` violation (egress-script.spec, qa-t11-mcp-csp.spec). Jitless must be on BEFORE any schema parses, in every browser entry.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

test('importing the zodJitless module turns zod jitless on', async () => {
  const core = await import('zod/v4/core')
  await import('./zodJitless.ts')
  assert.equal(core.globalConfig.jitless, true)
})

test('the client entry imports zodJitless before anything that can pull in a schema', () => {
  const main = read('../main.tsx')
  const imports = [...main.matchAll(/^import .*$/gm)].map((m) => m[0])
  assert.match(imports[0] ?? '', /zodJitless/, 'zodJitless is the first import of main.tsx')
})

test('the turn-event parser (browser) imports zodJitless before the contract schemas', () => {
  const src = read('./turnEventParse.ts')
  const jit = src.indexOf('zodJitless')
  const schemas = src.indexOf('contracts/turnEvents')
  assert.ok(jit >= 0 && jit < schemas)
})
