// "Meus agendamentos": the pure helpers of the page (sched-t5). node --test client/src/lib/scheduleUi.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cadenceLabel, scheduleState, canRunNow, errorKeyOf, fireCountPerDay } from './scheduleUi.ts'

const T = (k: string, v?: Record<string, string | number>) => (v ? `${k}|${Object.entries(v).map(([a, b]) => `${a}=${b}`).join(',')}` : k)

test('cadenceLabel names every preset in words, never a cron string', () => {
  assert.equal(cadenceLabel({ freq: 'hourly', minute: 15, tz: 'UTC' }, T), 'schedules.cadence.hourly|minute=15')
  assert.equal(cadenceLabel({ freq: 'daily', hour: 8, minute: 5, tz: 'UTC' }, T), 'schedules.cadence.daily|time=08:05')
  assert.equal(cadenceLabel({ freq: 'weekdays', hour: 9, minute: 0, tz: 'UTC' }, T), 'schedules.cadence.weekdays|time=09:00')
  assert.equal(cadenceLabel({ freq: 'weekly', weekday: 1, hour: 8, minute: 0, tz: 'UTC' }, T), 'schedules.cadence.weekly|day=schedules.weekday.1,time=08:00')
  assert.equal(cadenceLabel({ freq: 'monthly', monthday: 1, hour: 9, minute: 0, tz: 'UTC' }, T), 'schedules.cadence.monthly|day=1,time=09:00')
})

test('scheduleState: the label key and the actions a state allows (admin_paused is read-only)', () => {
  assert.deepEqual(scheduleState('active'), { key: 'schedules.state.active', canPause: true, canResume: false, canEdit: true, readOnly: false })
  assert.deepEqual(scheduleState('paused_user'), { key: 'schedules.state.pausedUser', canPause: false, canResume: true, canEdit: true, readOnly: false })
  assert.deepEqual(scheduleState('paused_system'), { key: 'schedules.state.pausedSystem', canPause: false, canResume: true, canEdit: true, readOnly: false })
  assert.deepEqual(scheduleState('paused_admin'), { key: 'schedules.state.pausedAdmin', canPause: false, canResume: false, canEdit: false, readOnly: true })
})

test('canRunNow: only an active schedule (the fire skips a paused one) and only when the bridge is active', () => {
  assert.equal(canRunNow('active', 'active'), true)
  assert.equal(canRunNow('paused_user', 'active'), false)
  assert.equal(canRunNow('paused_admin', 'active'), false)
  assert.equal(canRunNow('active', 'not_activated'), false)
})

test('errorKeyOf maps the route codes to catalog keys, and anything else to the generic one', () => {
  assert.equal(errorKeyOf('run_pending'), 'schedules.error.runPending')
  assert.equal(errorKeyOf('admin_paused'), 'schedules.error.adminPaused')
  assert.equal(errorKeyOf('cadence_cap'), 'schedules.error.cadenceCap')
  assert.equal(errorKeyOf('not_activated'), 'schedules.error.notActivated')
  assert.equal(errorKeyOf('schedules_off'), 'schedules.error.schedulesOff')
  assert.equal(errorKeyOf('weird'), 'schedules.error.generic')
  assert.equal(errorKeyOf(undefined), 'schedules.error.generic')
})

test('fireCountPerDay mirrors the server cap (hourly 24, daily 1, ...)', () => {
  assert.equal(fireCountPerDay({ freq: 'hourly' }), 24)
  assert.equal(fireCountPerDay({ freq: 'daily' }), 1)
})
