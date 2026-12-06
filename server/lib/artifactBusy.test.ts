// versioning-v2: the 409 <kind>_busy answer is one shape for the three kinds, whoever raised it (the route's own lease check or the database's 55006 backstop):
// { error, code, message, phase, retryAfterMs } and nothing else, so it can never carry content. SQLSTATE 55006 (object_in_use) from any head write
// maps to it, never to a 500.
import test from 'node:test'
import assert from 'node:assert/strict'
import { isLeaseBusy, busyBody } from './artifactBusy.ts'
import { sendDeckBusy } from './deckRevision.ts'
import { sendBusy } from './artifactRevision.ts'

const fakeRes = () => {
  const out: { status?: number; body?: Record<string, unknown> } = {}
  return { out, res: { status: (s: number) => ((out.status = s), { json: (b: Record<string, unknown>) => void (out.body = b) }) } }
}

test('isLeaseBusy: only SQLSTATE 55006 (the head trigger\'s lock) is a busy artifact; the message is irrelevant, nothing else is', () => {
  assert.equal(isLeaseBusy(Object.assign(new Error('the artifact is being edited'), { code: '55006' })), true)
  assert.equal(isLeaseBusy(Object.assign(new Error('whatever'), { code: '55006', detail: 'reviewing' })), true)
  for (const e of [new Error('the artifact is being edited'), Object.assign(new Error('x'), { code: '42501' }), Object.assign(new Error('x'), { code: '23514' }), null, undefined, 'x', {}]) assert.equal(isLeaseBusy(e), false)
})

test('busyBody: the phase is generating or reviewing, retryAfterMs a positive integer; anything else falls back to generating / 2 s; the keys are exactly these', () => {
  assert.deepEqual(busyBody('deck', { phase: 'reviewing', retryAfterMs: 4200 }), { error: 'deck_busy', code: 'deck_busy', message: busyBody('deck', null).message, phase: 'reviewing', retryAfterMs: 4200 })
  assert.deepEqual(Object.keys(busyBody('document', null)).sort(), ['code', 'error', 'message', 'phase', 'retryAfterMs'])
  assert.equal(busyBody('spreadsheet', null).code, 'spreadsheet_busy')
  assert.equal(busyBody('spreadsheet', null).phase, 'generating')
  assert.equal(busyBody('spreadsheet', null).retryAfterMs, 2000)
  assert.equal(busyBody('deck', { phase: 'idle' as never, retryAfterMs: -5 }).phase, 'generating')
  assert.equal(busyBody('deck', { phase: 'idle' as never, retryAfterMs: -5 }).retryAfterMs, 2000)
  assert.equal(busyBody('deck', { phase: 'generating', retryAfterMs: 1e12 }).retryAfterMs, 120_000, 'never more than the lease')
})

test('sendDeckBusy and sendBusy answer 409 with that body; without info they still carry a phase and a delay', () => {
  const a = fakeRes()
  sendDeckBusy(a.res, { phase: 'reviewing', retryAfterMs: 3000 })
  assert.equal(a.out.status, 409)
  assert.deepEqual(a.out.body, busyBody('deck', { phase: 'reviewing', retryAfterMs: 3000 }))
  const b = fakeRes()
  sendBusy(b.res, 'document')
  assert.equal(b.out.status, 409)
  assert.deepEqual(b.out.body, busyBody('document', null))
  const c = fakeRes()
  sendBusy(c.res, 'spreadsheet', { phase: 'generating', retryAfterMs: 900 })
  assert.deepEqual(c.out.body, busyBody('spreadsheet', { phase: 'generating', retryAfterMs: 900 }))
})
