// sched-g-t8: SCHEDULES_IDENTITY is gone (the grant is the only identity). A leftover `bridge` in an old deploy's env is IGNORED, logged once, and never fails boot.
import test from 'node:test'
import assert from 'node:assert/strict'
import * as gd from './grantDispatch.ts'

const spy = () => {
  const lines: string[] = []
  return { lines, log: { info: (m: string) => void lines.push(m), warn: (m: string) => void lines.push(m) } }
}

test('the identity switch is gone: no schedulesIdentity, no router, no claim gate keyed on a bridge', () => {
  const m = gd as Record<string, unknown>
  assert.equal(m.schedulesIdentity, undefined)
  assert.equal(m.createScheduleDispatchRouter, undefined)
  assert.equal(m.grantClaimGate, undefined)
  assert.equal(typeof m.createGrantDispatcher, 'function')
})

test('a leftover SCHEDULES_IDENTITY=bridge is logged once per process and ignored; it never throws', () => {
  const note = (gd as Record<string, unknown>).noteLegacySchedulesIdentity as (env: Record<string, string | undefined>, log: unknown) => boolean
  assert.equal(typeof note, 'function')
  const s = spy()
  assert.equal(note({ SCHEDULES_IDENTITY: 'bridge' }, s.log), true)
  assert.equal(note({ SCHEDULES_IDENTITY: ' Bridge ' }, s.log), true)
  assert.equal(s.lines.length, 1, 'logged once, however many times it is asked')
  assert.match(s.lines[0]!, /SCHEDULES_IDENTITY/)
  assert.doesNotMatch(s.lines[0]!, /token|secret/i)
})

test('unset, grant or any other value logs nothing and does not throw', () => {
  const note = (gd as Record<string, unknown>).noteLegacySchedulesIdentity as (env: Record<string, string | undefined>, log: unknown) => boolean
  for (const v of [undefined, '', 'grant', 'nonsense']) {
    const s = spy()
    assert.doesNotThrow(() => note({ SCHEDULES_IDENTITY: v }, s.log))
    assert.equal(s.lines.length, 0, String(v))
  }
})
