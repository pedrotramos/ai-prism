// "Meus agendamentos": the pure helpers of the page (sched-t5). node --test client/src/lib/scheduleUi.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cadenceLabel, scheduleState, canRunNow, errorKeyOf } from './scheduleUi.ts'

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
  assert.equal(errorKeyOf('frequency_too_high'), 'schedules.error.frequencyTooHigh')
  assert.equal(errorKeyOf('frequency_below_floor'), 'schedules.error.frequencyBelowFloor')
  assert.equal(errorKeyOf('cadence_cap'), 'schedules.error.generic')
  assert.equal(errorKeyOf('not_activated'), 'schedules.error.notActivated')
  assert.equal(errorKeyOf('schedules_off'), 'schedules.error.schedulesOff')
  assert.equal(errorKeyOf('weird'), 'schedules.error.generic')
  assert.equal(errorKeyOf(undefined), 'schedules.error.generic')
})

// ---- the last run's status: a tone for the dot and a reason for a failure (sched-last-run-status) ----
import { runTone, runReasonKey, runStatusKey } from './scheduleUi.ts'

test('runTone: success is green, failed is red, everything else (skipped, running, waiting, unknown, none) is neutral', () => {
  assert.equal(runTone('succeeded'), 'success')
  assert.equal(runTone('failed'), 'failed')
  for (const s of ['skipped', 'running', 'claimed', 'dispatched', 'something_new', '', null, undefined]) assert.equal(runTone(s as string | null | undefined), 'neutral', String(s))
})

test('the labels of every status the server writes (schedule_runs.status) are catalog keys, and the success label is not "Done"', () => {
  assert.equal(runStatusKey('succeeded'), 'schedules.run.succeeded')
  assert.equal(runStatusKey('failed'), 'schedules.run.failed')
  assert.equal(runStatusKey('skipped'), 'schedules.run.skipped')
  assert.equal(runStatusKey('running'), 'schedules.run.running')
  assert.equal(runStatusKey('claimed'), 'schedules.run.waiting')
  assert.equal(runStatusKey('dispatched'), 'schedules.run.waiting')
  assert.equal(runStatusKey('whatever'), 'schedules.run.unknown')
})

test('runReasonKey: a failure code becomes one of a few fixed reasons, never the raw code; no code is "unknown"', () => {
  const expect: Record<string, string> = {
    not_authorized: 'schedules.reason.authorization',
    token_expired: 'schedules.reason.authorization',
    app_access_revoked: 'schedules.reason.authorization',
    app_access_check_failed: 'schedules.reason.authorization',
    sp_no_user_credentials: 'schedules.reason.authorization',
    cost_cap: 'schedules.reason.cost',
    turn_limit: 'schedules.reason.turnLimit',
    timeout: 'schedules.reason.timeout',
    dispatch_timeout: 'schedules.reason.timeout',
    gateway_error: 'schedules.reason.service',
    sp_unavailable: 'schedules.reason.service',
    db_error: 'schedules.reason.service',
    lease_lost: 'schedules.reason.service',
    lease_expired: 'schedules.reason.service',
    turn_start_failed: 'schedules.reason.service',
    turn_failed: 'schedules.reason.service',
    shutdown: 'schedules.reason.service',
    cancelled: 'schedules.reason.service',
    tool_not_admitted: 'schedules.reason.notAllowed',
    model_not_allowed: 'schedules.reason.notAllowed',
    sp_model_denied: 'schedules.reason.notAllowed',
    approval_expired: 'schedules.reason.notAllowed',
    approval_changed: 'schedules.reason.notAllowed',
  }
  for (const [code, key] of Object.entries(expect)) assert.equal(runReasonKey(code), key, code)
  for (const c of [null, undefined, '', 'some_future_code', '<script>', 'x'.repeat(200)]) assert.equal(runReasonKey(c as string | null | undefined), 'schedules.reason.unknown', String(c).slice(0, 12))
})

test('runStatusKey treats prototype property names as unknown statuses', () => {
  for (const status of ['constructor', 'toString', '__proto__']) assert.equal(runStatusKey(status), 'schedules.run.unknown')
})
