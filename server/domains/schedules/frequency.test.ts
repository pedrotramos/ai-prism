// The frequency rule (design-schedules-jobs.md 14.6): at most one fire per hour per schedule, no total per user. node --test server/domains/schedules/frequency.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { frequencyBelowFloor, frequencyTooHigh, minGapMinutes } from './frequency.ts'

test('the presets are all at least hourly; a sub-hour name or interval is too high', () => {
  for (const freq of ['hourly', 'daily', 'weekdays', 'weekly', 'monthly']) assert.equal(frequencyTooHigh({ freq, minute: 0, tz: 'UTC' }), false, freq)
  for (const freq of ['minutely', 'every_minute', 'every_30_minutes']) assert.equal(frequencyTooHigh({ freq, minute: 0, tz: 'UTC' }), true, freq)
  assert.equal(frequencyTooHigh({ freq: 'custom', everyMinutes: 30 }), true)
  assert.equal(frequencyTooHigh({ freq: 'custom', everyMinutes: 60 }), false)
})

test('a cron is checked over the next 7 days: no two consecutive fires under 60 minutes apart', () => {
  assert.equal(frequencyTooHigh({ cron: '0,30 * * * *' }), true)
  assert.equal(frequencyTooHigh({ cron: '*/15 * * * *' }), true)
  assert.equal(frequencyTooHigh({ cron: '* * * * *' }), true)
  assert.equal(frequencyTooHigh({ cron: '0 * * * *' }), false)
  assert.equal(frequencyTooHigh({ cron: '0 9-10 * * *' }), false) // 09:00 and 10:00: exactly 60
  assert.equal(frequencyTooHigh({ cron: '0 9 * * 1' }), false)
  assert.equal(frequencyTooHigh({ cron: '0,59 9 * * *' }), true) // a gap that only shows inside the hour
})

test('minGapMinutes: the smallest distance between two fires, or null when fewer than two fall in the window', () => {
  assert.equal(minGapMinutes('0,30 * * * *'), 30)
  assert.equal(minGapMinutes('0 * * * *'), 60)
  assert.equal(minGapMinutes('0 0 1 1 *'), null)
})

test('the admin floor only raises the minimum: hourly < daily < weekly < monthly', () => {
  assert.equal(frequencyBelowFloor('hourly', 'hourly'), false)
  assert.equal(frequencyBelowFloor('hourly', 'daily'), true)
  assert.equal(frequencyBelowFloor('daily', 'daily'), false)
  assert.equal(frequencyBelowFloor('weekdays', 'daily'), false)
  assert.equal(frequencyBelowFloor('daily', 'weekly'), true)
  assert.equal(frequencyBelowFloor('weekly', 'monthly'), true)
  assert.equal(frequencyBelowFloor('minutely', 'hourly'), true) // below the hard floor whatever the admin says
})
