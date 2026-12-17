// sched-k4 D3: ONE card per state on "Meus agendamentos". Not configured: a person sees the hover, an administrator sees the setup note instead (never both), and the
// "not paused" sentence is only for a user who HAS schedules.
//   node --test client/src/lib/scheduleOffCard.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { offCardKeys } from './scheduleOffCard.ts'

test('sched-k4 D3: a person, in every off state, gets the one hover card', () => {
  for (const kind of ['feature_off', 'admin_off', 'not_configured'] as const) {
    assert.deepEqual(offCardKeys({ kind, isAdmin: false, hasSchedules: true }), ['schedules.off.hover'], kind)
    assert.deepEqual(offCardKeys({ kind, isAdmin: false, hasSchedules: false }), ['schedules.off.hover'], kind)
  }
})

test('sched-k4 D3: an administrator on not_configured gets the setup note INSTEAD of the hover, and the "not paused" sentence only with schedules', () => {
  assert.deepEqual(offCardKeys({ kind: 'not_configured', isAdmin: true, hasSchedules: false }), ['schedules.grant.adminNote'])
  assert.deepEqual(offCardKeys({ kind: 'not_configured', isAdmin: true, hasSchedules: true }), ['schedules.grant.adminNote', 'schedules.grant.adminNotePaused'])
})

test('sched-k4 D3: an administrator in the other off states is not told about the account setup', () => {
  assert.deepEqual(offCardKeys({ kind: 'feature_off', isAdmin: true, hasSchedules: true }), ['schedules.off.hover'])
  assert.deepEqual(offCardKeys({ kind: 'admin_off', isAdmin: true, hasSchedules: true }), ['schedules.off.hover'])
})

test('sched-k4 D3: states that are not off have no off card', () => {
  for (const kind of ['active', 'none', 'invalid', 'expiring', 'unavailable', 'quiet']) assert.equal(offCardKeys({ kind, isAdmin: true, hasSchedules: true }), null, kind)
})

type Parts = Record<string, Record<string, Record<string, string>>>
test('sched-k4 D3: the admin note no longer claims anything about pausing; the sentence is its own key, in pt, en and es', async () => {
  const { PARTS } = (await import('./locales/index.ts')) as unknown as { PARTS: Parts }
  for (const lang of ['pt', 'en', 'es']) {
    const c = PARTS[lang]!.schedules!
    assert.doesNotMatch(c['schedules.grant.adminNote']!, /pausad|paused|pausaron/i, `${lang} adminNote`)
    assert.match(c['schedules.grant.adminNotePaused']!, /pausad|paused|pausaron/i, `${lang} adminNotePaused`)
  }
})

test('sched-k4 D2: the readiness copy of the admin panel exists in pt, en and es and points at the deploy with --account-profile', async () => {
  const { PARTS } = (await import('./locales/index.ts')) as unknown as { PARTS: Parts }
  for (const lang of ['pt', 'en', 'es']) {
    const c = PARTS[lang]!.admin!
    for (const k of ['schedAdmin.readiness.title', 'schedAdmin.readiness.integration', 'schedAdmin.readiness.keyStore', 'schedAdmin.readiness.action', 'schedAdmin.readiness.ready']) assert.ok(c[k], `${lang} ${k}`)
    assert.match(c['schedAdmin.readiness.action']!, /--account-profile/, lang)
  }
})
