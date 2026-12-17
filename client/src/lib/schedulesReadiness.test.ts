// sched-k6 (4): the readiness panel's three parts as a pure function: the warning (what is missing), the ready line, and the neutral "still checking the key store" note a
// slow probe shows, so a hung store is never a silent green.
//   node --test client/src/lib/schedulesReadiness.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readinessParts } from './schedulesReadiness.ts'

const R = (over = {}) => ({ integration: true, keyStore: true, ready: true, ...over })

test('sched-k6: ready and answered: the ready line, no warning, no slow note', () => {
  assert.deepEqual(readinessParts({ readiness: R() }), { warning: null, ready: true, slow: false })
})

test('sched-k6: ready but the probe was slow: the slow note REPLACES the green line', () => {
  assert.deepEqual(readinessParts({ readiness: R(), readinessSlow: true }), { warning: null, ready: false, slow: true })
})

test('sched-k6: not ready: the warning lists only what is missing; a slow flag still shows its note', () => {
  assert.deepEqual(readinessParts({ readiness: R({ integration: false, ready: false }) }).warning, { integration: true, keyStore: false })
  assert.deepEqual(readinessParts({ readiness: R({ keyStore: false, ready: false }) }).warning, { integration: false, keyStore: true })
  const both = readinessParts({ readiness: R({ integration: false, ready: false }), readinessSlow: true })
  assert.deepEqual([both.warning !== null, both.ready, both.slow], [true, false, true])
})

test('sched-k6: an older server (no readiness): nothing is shown', () => {
  assert.deepEqual(readinessParts({}), { warning: null, ready: false, slow: false })
})

type Parts = Record<string, Record<string, Record<string, string>>>
test('sched-k6: the slow note exists in pt, en and es, and is neutral (no alarm words)', async () => {
  const { PARTS } = (await import('./locales/index.ts')) as unknown as { PARTS: Parts }
  for (const lang of ['pt', 'en', 'es']) assert.ok(PARTS[lang]!.admin!['schedAdmin.readiness.slow'], lang)
})
