// Completion notices (F5 + the bell): what a user event means to the person, and what must never become a toast.
//
//   node --test client/src/lib/eventNotifications.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { eventNotice, claimToast, claimToastAtomic, activityNotifications } from './eventNotifications.ts'
import type { UserEvent } from './userEvents.ts'

const turn = (o: Record<string, unknown> = {}) => ({ type: 'turn_finished', seq: 9, at: 'x', runId: 'r', sessionId: '42', status: 'succeeded', ...o }) as UserEvent
const sched = (o: Record<string, unknown> = {}) => ({ type: 'schedule_run_finished', seq: 10, at: 'x', scheduleId: '3', runId: 'r', sessionId: '77', status: 'succeeded', ...o }) as UserEvent
const agent = (o: Record<string, unknown> = {}) => ({ type: 'agent_run_finished', seq: 11, at: 'x', agentId: '3', runId: 'r', sessionId: null, status: 'failed', ...o }) as UserEvent

test('a replayed (historical) event never toasts, whatever it is', () => {
  for (const e of [turn(), sched(), agent()]) assert.equal(eventNotice(e, { replay: true, openId: null }), null)
})

test('a live event maps to its kind, status, chat link and catalog keys', () => {
  assert.deepEqual(eventNotice(turn(), { replay: false, openId: null }), { kind: 'turn', status: 'succeeded', sessionId: '42', titleKey: 'shell.eventTurnDone' })
  assert.equal(eventNotice(sched({ status: 'failed' }), { replay: false, openId: null })?.titleKey, 'shell.eventScheduleFailed')
  assert.deepEqual(eventNotice(agent(), { replay: false, openId: null }), { kind: 'agent', status: 'failed', sessionId: null, titleKey: 'shell.eventAgentFailed' })
})

test('the chat she is looking at, a cancelled run and a control frame say nothing', () => {
  assert.equal(eventNotice(turn(), { replay: false, openId: '42' }), null)
  assert.equal(eventNotice(turn({ status: 'cancelled' }), { replay: false, openId: null }), null)
  assert.equal(eventNotice({ type: 'ready', v: 1, head: 3 } as UserEvent, { replay: false, openId: null }), null)
})

test('two tabs: only the first to claim a seq toasts; an older seq never toasts again', () => {
  const store = new Map<string, string>()
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }
  assert.equal(claimToast(9, storage), true)
  assert.equal(claimToast(9, storage), false, 'the other tab, same event')
  assert.equal(claimToast(8, storage), false, 'older than the claimed one')
  assert.equal(claimToast(10, storage), true)
})

test('a storage that throws (private mode) still lets the tab toast', () => {
  const storage = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
  assert.equal(claimToast(1, storage), true)
})

test('the bell lists the unread chats (turns, then scheduled runs) with a link to the chat; the open chat is read, so it is not listed', () => {
  const titles = new Map([['42', 'Weekly digest'], ['77', 'Nightly run']])
  const turnUnread = new Map<string, 'succeeded' | 'failed'>([['42', 'failed'], ['5', 'succeeded']])
  const items = activityNotifications({ turnUnread, scheduleIds: new Set(['77', '42']), openId: '5', titleOf: (id) => titles.get(id) ?? null })
  assert.deepEqual(items, [
    { id: 'turn:42', chatId: '42', kind: 'turn', status: 'failed', title: 'Weekly digest' },
    { id: 'schedule:77', chatId: '77', kind: 'schedule', status: 'succeeded', title: 'Nightly run' },
  ])
})

test('navigating to the chat marks it read: it leaves the list', () => {
  const args = { turnUnread: new Map<string, 'succeeded' | 'failed'>([['42', 'succeeded']]), scheduleIds: new Set(['77']), titleOf: () => null }
  assert.equal(activityNotifications({ ...args, openId: null }).length, 2)
  assert.deepEqual(activityNotifications({ ...args, openId: '42' }).map((x) => x.chatId), ['77'])
  assert.deepEqual(activityNotifications({ ...args, openId: '77' }).map((x) => x.chatId), ['42'])
})

// a minimal Web Locks: exclusive, FIFO, like navigator.locks.request(name, cb)
function fakeLocks() {
  let tail: Promise<unknown> = Promise.resolve()
  return { request: <T>(_n: string, cb: () => T | Promise<T>): Promise<T> => { const run = tail.then(() => cb()); tail = run.catch(() => {}); return run as Promise<T> } }
}

test('simultaneous tabs: under the lock exactly one claim of the same seq wins, even when each yields between read and write', async () => {
  const store = new Map<string, string>()
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }
  const locks = fakeLocks()
  const wins = await Promise.all([1, 2, 3].map(() => claimToastAtomic(12, { locks, storage, now: 100 })))
  assert.equal(wins.filter(Boolean).length, 1)
})

test('without Web Locks (or when it refuses) the sync claim is the fallback', async () => {
  const store = new Map<string, string>()
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }
  assert.equal(await claimToastAtomic(5, { locks: null, storage, now: 1 }), true)
  assert.equal(await claimToastAtomic(5, { locks: null, storage, now: 1 }), false)
  const refusing = { request: () => Promise.reject(new Error('SecurityError')) }
  assert.equal(await claimToastAtomic(6, { locks: refusing as never, storage, now: 1 }), true)
})
