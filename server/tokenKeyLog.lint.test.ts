// Lint (sched-g-t1): the key ring's modules never print and never interpolate key material into a log line (design-schedules-jobs.md §15.15.4).
// Behaviour is proven by the log-capture tests next to each module; this keeps a later edit from adding a `console.log(value)` or a `log.warn(`...${value}`)`.
//   node --test server/tokenKeyLog.lint.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FILES = ['ucSecrets.ts', 'tokenKeyStore.ts', 'tokenKeys.ts', 'scheduler/keyRotation.ts', 'db/scheduleTokenKeys.ts', 'db/scheduleGrants.ts']
const code = (f: string) => fs.readFileSync(path.join(HERE, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

test('no console or stdio write in the key ring modules', () => {
  for (const f of FILES) assert.doesNotMatch(code(f), /console\.|process\.(stdout|stderr)/, f)
})

test('a log call interpolates only ids, codes and counts: never a value, key, token, secret or body', () => {
  const calls = FILES.flatMap((f) => [...code(f).matchAll(/\blog\.(?:info|warn)\(\s*([^\n]*)\)/g)].map((m) => ({ f, arg: m[1]! })))
  assert.ok(calls.length >= 5, 'the lint sees the log calls')
  for (const { f, arg } of calls) {
    for (const [, expr] of arg.matchAll(/\$\{([^}]*)\}/g)) assert.match(expr!, /^(id|err\.code|ring\.primaryId|r\.error|n|\w*\.length)$/, `${f}: ${arg}`)
  }
})

test('the REST client never builds an error from a response body', () => {
  const src = code('ucSecrets.ts')
  assert.doesNotMatch(src, /new UcSecretsError\([^)]*(res\.|r\.json|text\(|body)/)
})
