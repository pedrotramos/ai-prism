// One shared 1 s clock for every visible tool timer (w1-tool-timer, AC2).
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { subscribe, getSnapshot, subscriberCount } from './secondClock.ts'

test('no interval runs while nothing subscribes', () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 })
  try {
    assert.equal(subscriberCount(), 0)
    // a tick with no subscriber changes nothing: there is no timer to fire
    const before = getSnapshot()
    mock.timers.tick(5000)
    assert.equal(getSnapshot(), before)
  } finally {
    mock.timers.reset()
  }
})

test('N subscribers share one interval that notifies each second', () => {
  mock.timers.enable({ apis: ['setInterval', 'clearInterval', 'Date'], now: 2_000_000 })
  try {
    let a = 0
    let b = 0
    const offA = subscribe(() => a++)
    const offB = subscribe(() => b++)
    assert.equal(subscriberCount(), 2)
    mock.timers.tick(1000)
    assert.deepEqual([a, b], [1, 1])
    assert.equal(getSnapshot(), 2_001_000)
    mock.timers.tick(3000)
    assert.deepEqual([a, b], [4, 4])
    assert.equal(getSnapshot(), 2_004_000)
    offA()
    mock.timers.tick(1000)
    assert.deepEqual([a, b], [4, 5])
    offB()
    assert.equal(subscriberCount(), 0)
    mock.timers.tick(5000) // the interval is cleared with the last subscriber
    assert.deepEqual([a, b], [4, 5])
  } finally {
    mock.timers.reset()
  }
})

test('unsubscribing twice is harmless and a resubscribe restarts the clock fresh', () => {
  mock.timers.enable({ apis: ['setInterval', 'clearInterval', 'Date'], now: 3_000_000 })
  try {
    let n = 0
    const off = subscribe(() => n++)
    off()
    off()
    assert.equal(subscriberCount(), 0)
    mock.timers.tick(10_000)
    assert.equal(n, 0)
    const off2 = subscribe(() => n++)
    assert.equal(getSnapshot(), 3_010_000, 'first subscriber sees the current time, not a stale tick')
    mock.timers.tick(1000)
    assert.equal(n, 1)
    off2()
  } finally {
    mock.timers.reset()
  }
})
