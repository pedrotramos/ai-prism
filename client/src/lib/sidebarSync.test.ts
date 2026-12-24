// fb-sidebar: the reducers of the sidebar's live sync and the fold of project groups. node --test client/src/lib/sidebarSync.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { applySidebarScope, reloadsFor } from './sidebarSync.ts'
import { COLLAPSE_KEY, loadCollapsed, saveCollapsed, toggleCollapsed } from './projectCollapse.ts'
import { msUntilMidnight, timeGroupKey } from './date.ts'
import { userEventSchema } from '../../../shared/contracts/userEvents.ts'

test('a scope reloads exactly the lists it changes', () => {
  assert.deepEqual(reloadsFor('pins'), ['pins'])
  assert.deepEqual(reloadsFor('sessions'), ['sessions'])
  assert.deepEqual(reloadsFor('projects'), ['projects', 'sessions'])
})

test('applySidebarScope runs each reload once and a throwing or rejecting one never stops the others', async () => {
  const calls: string[] = []
  applySidebarScope('projects', { pins: () => calls.push('pins'), projects: () => { throw new Error('boom') }, sessions: () => { calls.push('sessions'); return Promise.reject(new Error('nope')) } })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(calls, ['sessions'])
})

test('the contract admits sidebar_changed with a known scope only', () => {
  assert.equal(userEventSchema.safeParse({ type: 'sidebar_changed', seq: 3, at: 'x', scope: 'pins' }).success, true)
  assert.equal(userEventSchema.safeParse({ type: 'sidebar_changed', seq: 3, at: 'x', scope: 'other' }).success, false)
})

test('collapse: opens by default, toggles, persists, and survives a broken store', () => {
  const mem = new Map<string, string>()
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) }
  assert.equal(loadCollapsed(store).size, 0)
  const folded = toggleCollapsed(new Set(), 7)
  saveCollapsed(store, folded)
  assert.deepEqual([...loadCollapsed(store)], ['7'])
  assert.equal(toggleCollapsed(folded, '7').size, 0)
  mem.set(COLLAPSE_KEY, '{not json')
  assert.equal(loadCollapsed(store).size, 0)
  mem.set(COLLAPSE_KEY, '[1,"2"]')
  assert.deepEqual([...loadCollapsed(store)], ['2'])
  assert.doesNotThrow(() => saveCollapsed({ getItem: () => null, setItem: () => { throw new Error('quota') } }, folded))
  assert.equal(loadCollapsed(null).size, 0)
})

test('timeGroupKey: whole calendar days, a missing date is not today, and the day rolls over', () => {
  const noon = new Date(2026, 11, 24, 12, 0, 0)
  assert.equal(timeGroupKey(new Date(2026, 11, 24, 0, 5).toISOString(), noon), 'time.today')
  assert.equal(timeGroupKey(new Date(2026, 11, 23, 23, 50).toISOString(), noon), 'time.yesterday')
  assert.equal(timeGroupKey(new Date(2026, 11, 20).toISOString(), noon), 'time.last7')
  assert.equal(timeGroupKey(new Date(2026, 11, 1).toISOString(), noon), 'time.last30')
  assert.equal(timeGroupKey(new Date(2026, 9, 1).toISOString(), noon), 'time.older')
  assert.equal(timeGroupKey(undefined, noon), 'time.older')
  assert.equal(timeGroupKey('not a date', noon), 'time.older')
  // the same entry, seen after midnight, is yesterday's
  const stamp = new Date(2026, 11, 24, 23, 50).toISOString()
  assert.equal(timeGroupKey(stamp, new Date(2026, 11, 24, 23, 59)), 'time.today')
  assert.equal(timeGroupKey(stamp, new Date(2026, 11, 25, 0, 1)), 'time.yesterday')
  assert.equal(msUntilMidnight(new Date(2026, 11, 24, 23, 59, 0)), 60000)
})
