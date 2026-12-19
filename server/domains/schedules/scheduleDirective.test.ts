// sched-intent: the system prompt states the scheduling capability, so no model claims it "cannot schedule" when it can, and says an admin must enable it when it is off.
//
//   node --test server/domains/schedules/scheduleDirective.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

type Loose = any
const { scheduleCapabilityState, scheduleDirective } = (await import('./scheduleDirective.ts')) as Loose

test('state: on only with the integration flag, the org policy and the admin envelope', () => {
  assert.equal(scheduleCapabilityState({ flag: '1', policyAllowed: true, envelope: true }), 'on')
  assert.equal(scheduleCapabilityState({ flag: '1', policyAllowed: true, envelope: false }), 'admin_off')
  assert.equal(scheduleCapabilityState({ flag: undefined, policyAllowed: true, envelope: true }), 'unavailable')
  assert.equal(scheduleCapabilityState({ flag: '1', policyAllowed: false, envelope: true }), 'admin_off')
})

test('on: the prompt names the tool, says the user confirms on a card, and forbids "I cannot schedule"', () => {
  for (const lang of ['pt', 'en', 'es']) {
    const d: string = scheduleDirective('on', lang)
    assert.match(d, /propose_schedule/)
    assert.doesNotMatch(d, /administrador|administrator|administrad/i)
    assert.ok(d.length < 900, `${lang} directive is ${d.length} chars`)
  }
  assert.match(scheduleDirective('on', 'pt'), /NUNCA/)
  assert.match(scheduleDirective('on', 'en'), /NEVER/)
})

test('off: the prompt says an admin must enable it instead of denying the capability, and does not mention the tool as callable', () => {
  assert.match(scheduleDirective('admin_off', 'pt'), /administrador/i)
  assert.match(scheduleDirective('admin_off', 'en'), /administrator/i)
  assert.match(scheduleDirective('admin_off', 'es'), /administrador/i)
  assert.match(scheduleDirective('unavailable', 'en'), /administrator/i)
  assert.doesNotMatch(scheduleDirective('admin_off', 'en'), /call propose_schedule/i)
})

test('no schedule turn → no directive (a "2+2" prompt does not grow)', () => {
  assert.equal(scheduleDirective('on', 'pt', { wanted: false }), null)
  assert.equal(scheduleDirective('admin_off', 'pt', { wanted: false }), null)
})
