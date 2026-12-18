// The resume intent kept across the same-tab authorization redirect: once, short-lived, ids only.
//   node --test client/src/lib/resumeIntent.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

const store = new Map<string, string>()
;(globalThis as Record<string, unknown>).sessionStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
}
const { setResumeIntent, takeResumeIntent, clearResumeIntent } = await import('./resumeIntent.ts')

test('an intent is taken once, then it is gone', () => {
  setResumeIntent('42', 1000)
  assert.equal(takeResumeIntent(2000), '42')
  assert.equal(takeResumeIntent(2000), null)
})

test('an old intent (over 10 min) or one from the future is not taken', () => {
  setResumeIntent('42', 1000)
  assert.equal(takeResumeIntent(1000 + 10 * 60_000 + 1), null)
  setResumeIntent('42', 5000)
  assert.equal(takeResumeIntent(1000), null)
})

test('only numeric schedule ids are stored; clear removes it; junk in storage is ignored', () => {
  setResumeIntent('../x', 1000)
  assert.equal(takeResumeIntent(1500), null)
  setResumeIntent('7', 1000)
  clearResumeIntent()
  assert.equal(takeResumeIntent(1500), null)
  store.set('aiprism-schedule-resume-intent', '{not json')
  assert.equal(takeResumeIntent(1500), null)
  store.set('aiprism-schedule-resume-intent', JSON.stringify({ id: 'abc', at: 1000 }))
  assert.equal(takeResumeIntent(1500), null)
})
