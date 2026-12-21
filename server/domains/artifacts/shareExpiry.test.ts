// Share expiry (w1-share, items 6-7): the request is `expiresIn: { value, unit: 'hours' | 'days' } | null` (null = never) or the legacy
// `expiresInDays`; it is validated against the admin policy (maxExpiryDays, allowNeverExpire). Pure: no database.
//
//   node --test server/domains/artifacts/shareExpiry.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveExpiry, expiryLabel } from './shareExpiry.ts'

const policy = { maxExpiryDays: 90, allowNeverExpire: true }
const ERR = { ok: false, error: 'expiry_out_of_range' }

test('nothing sent: the default is the smaller of 30 days and the policy maximum', () => {
  assert.deepEqual(resolveExpiry({}, policy), { ok: true, hours: 720, never: false, label: { value: 30, unit: 'days' } })
  assert.deepEqual(resolveExpiry({}, { ...policy, maxExpiryDays: 10 }), { ok: true, hours: 240, never: false, label: { value: 10, unit: 'days' } })
})

test('legacy expiresInDays keeps working, with its old edges', () => {
  assert.deepEqual(resolveExpiry({ expiresInDays: 7 }, policy), { ok: true, hours: 168, never: false, label: { value: 7, unit: 'days' } })
  for (const d of [0, -1, 91, 1.5, '30', null, NaN]) assert.deepEqual(resolveExpiry({ expiresInDays: d }, policy), ERR, String(d))
})

test('hours: 0 is refused, 1 hour is the minimum, the maximum is maxExpiryDays * 24, one more is refused', () => {
  assert.deepEqual(resolveExpiry({ expiresIn: { value: 0, unit: 'hours' } }, policy), ERR)
  assert.deepEqual(resolveExpiry({ expiresIn: { value: 1, unit: 'hours' } }, policy), { ok: true, hours: 1, never: false, label: { value: 1, unit: 'hours' } })
  assert.deepEqual(resolveExpiry({ expiresIn: { value: 8, unit: 'hours' } }, policy), { ok: true, hours: 8, never: false, label: { value: 8, unit: 'hours' } })
  assert.equal(resolveExpiry({ expiresIn: { value: 2160, unit: 'hours' } }, policy).ok, true)
  assert.deepEqual(resolveExpiry({ expiresIn: { value: 2161, unit: 'hours' } }, policy), ERR)
})

test('days: 1 is the minimum, maxExpiryDays is the maximum, max + 1 is refused', () => {
  assert.deepEqual(resolveExpiry({ expiresIn: { value: 45, unit: 'days' } }, policy), { ok: true, hours: 1080, never: false, label: { value: 45, unit: 'days' } })
  assert.equal(resolveExpiry({ expiresIn: { value: 90, unit: 'days' } }, policy).ok, true)
  assert.deepEqual(resolveExpiry({ expiresIn: { value: 91, unit: 'days' } }, policy), ERR)
  assert.deepEqual(resolveExpiry({ expiresIn: { value: 0, unit: 'days' } }, policy), ERR)
})

test('malformed expiresIn is refused: a non-integer, a string, a negative, an unknown unit, a missing field, an array', () => {
  for (const bad of [{ value: 1.5, unit: 'hours' }, { value: '8', unit: 'hours' }, { value: -3, unit: 'days' }, { value: 3, unit: 'weeks' }, { value: 3 }, { unit: 'days' }, [], 'never', 8, true, { value: Infinity, unit: 'days' }, { value: 1e12, unit: 'hours' }]) {
    assert.deepEqual(resolveExpiry({ expiresIn: bad }, policy), ERR, JSON.stringify(bad))
  }
})

test('null means never, only while the policy allows it', () => {
  assert.deepEqual(resolveExpiry({ expiresIn: null }, policy), { ok: true, hours: null, never: true, label: null })
  assert.deepEqual(resolveExpiry({ expiresIn: null }, { ...policy, allowNeverExpire: false }), { ok: false, error: 'never_expire_disabled' })
})

test('expiresIn wins over expiresInDays when both are sent', () => {
  assert.deepEqual(resolveExpiry({ expiresIn: { value: 2, unit: 'hours' }, expiresInDays: 30 }, policy), { ok: true, hours: 2, never: false, label: { value: 2, unit: 'hours' } })
})

test('expiryLabel: the audit detail is {value, unit} or the word never', () => {
  assert.equal(expiryLabel(resolveExpiry({ expiresIn: null }, policy) as never), 'never')
  assert.deepEqual(expiryLabel(resolveExpiry({ expiresIn: { value: 8, unit: 'hours' } }, policy) as never), { value: 8, unit: 'hours' })
})
