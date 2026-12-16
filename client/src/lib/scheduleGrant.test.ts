// The offline grant's client logic (sched-g-t5, design-schedules-jobs.md §15.5, §15.8, §15.15, §15.16): which state a GET /api/schedules/grant answer means, the start URL,
// and the wait for the window's answer (BroadcastChannel first, localStorage as the fallback, a closed window as "not finished"). Pure: the clock, the channel and the
// storage are injected, so the tests count messages, not wall time.
//
//   node --test client/src/lib/scheduleGrant.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EXPIRING_BANNER_DAYS, GRANT_CHANNEL, GRANT_RESULT_KEY, RENEW_CODES, awaitGrantResult, classifyGrant, grantStartUrl, newTabId, offlineGaps, parseGrantResult, returnHash } from './scheduleGrant.ts'
import type { GrantWaitDeps } from './scheduleGrant.ts'
import type { GrantView } from '../../../shared/schedulesOauth.ts'

const view = (over: Partial<GrantView> = {}): GrantView => ({ state: 'none', capability: 'ok', ...over })
const NOW = Date.parse('2026-12-16T12:00:00Z')

test('classify: every state the user can be in', () => {
  assert.deepEqual(classifyGrant(view()), { kind: 'none' })
  assert.deepEqual(classifyGrant(view({ state: 'active' })), { kind: 'active' })
  assert.deepEqual(classifyGrant(view({ capability: 'feature_off' })), { kind: 'feature_off' })
  assert.deepEqual(classifyGrant(view({ capability: 'admin_off', state: 'active' })), { kind: 'admin_off' })
  assert.deepEqual(classifyGrant(view({ capability: 'not_configured' })), { kind: 'not_configured' })
  assert.deepEqual(classifyGrant(null, { status: 404, code: 'schedules_disabled' }), { kind: 'feature_off' })
  assert.deepEqual(classifyGrant(null, { status: 500 }), { kind: 'unavailable' })
})

test('classify: an expired, revoked or changed grant asks for a renewal; the quiet codes ask for nothing', () => {
  for (const code of ['grant_expired', 'grant_revoked', 'grant_undecryptable', 'grant_scope_invalid', 'grant_identity_mismatch'] as const) {
    assert.deepEqual(classifyGrant(view({ state: 'invalid', code })), { kind: 'invalid', code }, code)
    assert.ok(RENEW_CODES.has(code))
  }
  // the user cannot see the app or is gone: there is no banner, because there is nobody to click it (§15.5)
  for (const code of ['owner_inactive', 'app_access_revoked'] as const) assert.deepEqual(classifyGrant(view({ state: 'invalid', code })), { kind: 'quiet', code })
  // the integration's own failure is the administrator's, never a user banner (§15.15: invalid_client -> oauth_not_configured)
  assert.deepEqual(classifyGrant(view({ state: 'invalid', code: 'oauth_not_configured' })), { kind: 'not_configured' })
  // a transient code is not a state of the user's grant
  assert.deepEqual(classifyGrant(view({ state: 'active', code: 'token_endpoint_unavailable' })), { kind: 'active' })
  // a transient code is never her problem, whatever state carries it (key ring or token endpoint down, a lost lease)
  for (const code of ['token_endpoint_unavailable', 'key_unavailable', 'lease_lost'] as const) assert.deepEqual(classifyGrant(view({ state: 'invalid', code })), { kind: 'active' }, code)
  // an invalid grant with a code we do not know still asks to renew (fail toward the one-click fix)
  assert.deepEqual(classifyGrant(view({ state: 'invalid' })), { kind: 'invalid', code: 'grant_expired' })
})

test('classify: "expiring" is the last 30 days of a KNOWN sessionExpiresAt (D-6′), measured by the client; no date, no banner', () => {
  assert.equal(EXPIRING_BANNER_DAYS, 30)
  const at = (days: number) => new Date(NOW + days * 86_400_000).toISOString()
  // the server's own window may be shorter (or its state stale): the date decides
  assert.deepEqual(classifyGrant(view({ state: 'active', sessionExpiresAt: at(30) }), undefined, NOW), { kind: 'expiring', days: 30, until: at(30) })
  assert.deepEqual(classifyGrant(view({ state: 'expiring', sessionExpiresAt: at(10) }), undefined, NOW), { kind: 'expiring', days: 10, until: at(10) })
  assert.deepEqual(classifyGrant(view({ state: 'active', sessionExpiresAt: at(0.02) }), undefined, NOW), { kind: 'expiring', days: 1, until: at(0.02) })
  assert.deepEqual(classifyGrant(view({ state: 'active', sessionExpiresAt: at(31) }), undefined, NOW), { kind: 'active' })
  assert.deepEqual(classifyGrant(view({ state: 'expiring', sessionExpiresAt: at(200) }), undefined, NOW), { kind: 'active' })
  assert.deepEqual(classifyGrant(view({ state: 'expiring' }), undefined, NOW), { kind: 'active' })
  assert.deepEqual(classifyGrant(view({ state: 'active' }), undefined, NOW), { kind: 'active' })
  assert.deepEqual(classifyGrant(view({ state: 'expiring', sessionExpiresAt: 'not a date' }), undefined, NOW), { kind: 'active' })
})

test('classify: a known session expiry in the past uses the expired-grant state (from QA)', () => {
  assert.deepEqual(classifyGrant(view({ state: 'expiring', sessionExpiresAt: '2026-12-16T11:59:59.999Z' }), undefined, NOW), { kind: 'invalid', code: 'grant_expired' })
})

test('classify: past or AT the end is expired whatever the server state says; the server\'s own invalid code and a missing date keep their meaning', () => {
  const at = (ms: number) => new Date(NOW + ms).toISOString()
  assert.deepEqual(classifyGrant(view({ state: 'active', sessionExpiresAt: at(-86_400_000) }), undefined, NOW), { kind: 'invalid', code: 'grant_expired' })
  assert.deepEqual(classifyGrant(view({ state: 'active', sessionExpiresAt: at(0) }), undefined, NOW), { kind: 'invalid', code: 'grant_expired' }, 'exactly at the end counts as expired')
  assert.deepEqual(classifyGrant(view({ state: 'expiring', sessionExpiresAt: at(1) }), undefined, NOW), { kind: 'expiring', days: 1, until: at(1) }, 'one ms before the end is still the banner')
  // the server's own invalid state wins (its code is the reason shown), and a quiet code stays quiet
  assert.deepEqual(classifyGrant(view({ state: 'invalid', code: 'grant_revoked', sessionExpiresAt: at(-1000) }), undefined, NOW), { kind: 'invalid', code: 'grant_revoked' })
  assert.deepEqual(classifyGrant(view({ state: 'invalid', code: 'owner_inactive', sessionExpiresAt: at(-1000) }), undefined, NOW), { kind: 'quiet', code: 'owner_inactive' })
  // no grant row at all: a stray date means nothing
  assert.deepEqual(classifyGrant(view({ state: 'none', sessionExpiresAt: at(-1000) }), undefined, NOW), { kind: 'none' })
})

test('offlineGaps: only the tools the proposal says cannot run with the app closed, each once, in a fixed set', () => {
  assert.deepEqual(offlineGaps({}), { tools: [], genieSpaces: false })
  assert.deepEqual(offlineGaps({ offline: { interactiveOnly: ['genie_one', 'web_search', 'genie_one', 'rm -rf', 7, 'image_generation'] } }), { tools: ['genie_one', 'web_search', 'image_generation'], genieSpaces: false })
  assert.deepEqual(offlineGaps({ offline: { interactiveOnly: ['genie_one'], genieSpaces: true } }), { tools: ['genie_one'], genieSpaces: true })
  assert.deepEqual(offlineGaps({ offline: { interactiveOnly: 'genie_one' } }), { tools: [], genieSpaces: false })
  assert.deepEqual(offlineGaps(null), { tools: [], genieSpaces: false })
})

test('the start URL: mode, a hash-route return and the tab id; a bad return is dropped, never sent', () => {
  assert.equal(grantStartUrl({ mode: 'popup', tabId: 'abcdef123', returnTo: '#/chat/ab-12' }), '/api/schedules/grant/start?mode=popup&return=%23%2Fchat%2Fab-12&tab=abcdef123')
  assert.equal(grantStartUrl({ mode: 'redirect', returnTo: '#/schedules' }), '/api/schedules/grant/start?mode=redirect&return=%23%2Fschedules')
  assert.equal(grantStartUrl({ mode: 'popup', tabId: 'abcdef123', returnTo: 'https://evil.example/' }), '/api/schedules/grant/start?mode=popup&tab=abcdef123')
  assert.equal(returnHash('#/chat/abc-123'), '#/chat/abc-123')
  assert.equal(returnHash('#/Chat/ABC'), '#/')
  assert.equal(returnHash('#/chat/' + 'a'.repeat(80)), '#/')
  assert.equal(returnHash(''), '#/')
})

test('the tab id is URL-safe, 6-40 characters, and not the same twice', () => {
  const a = newTabId()
  assert.match(a, /^[A-Za-z0-9_-]{6,40}$/)
  assert.notEqual(a, newTabId())
})

test('parseGrantResult: only this tab\'s well-formed answer counts; the code is a fixed word or nothing', () => {
  assert.deepEqual(parseGrantResult({ tabId: 't1', ok: true, code: null }, 't1'), { ok: true, code: null })
  assert.deepEqual(parseGrantResult({ tabId: 't1', ok: false, code: 'grant_identity_mismatch' }, 't1'), { ok: false, code: 'grant_identity_mismatch' })
  assert.equal(parseGrantResult({ tabId: 'other', ok: true, code: null }, 't1'), null)
  assert.equal(parseGrantResult({ tabId: 't1', ok: 'yes' }, 't1'), null)
  assert.equal(parseGrantResult('x', 't1'), null)
  assert.equal(parseGrantResult(null, 't1'), null)
  assert.deepEqual(parseGrantResult({ tabId: 't1', ok: false, code: 'a code with spaces & <b>' }, 't1'), { ok: false, code: 'unknown' })
})

// ---- the wait -----------------------------------------------------------------------------------------------------------------------------------
function harness() {
  const timers: { at: number; fn: () => void; id: number; every?: number }[] = []
  let now = 0
  let nextId = 1
  const listeners: ((m: unknown) => void)[] = []
  const storageListeners: ((key: string, value: string | null) => void)[] = []
  const closed = { value: false }
  let channelClosed = false
  const deps: GrantWaitDeps = {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++
      timers.push({ at: now + ms, fn, id })
      return id
    },
    clearTimer: (h) => {
      const i = timers.findIndex((x) => x.id === h)
      if (i >= 0) timers.splice(i, 1)
    },
    openChannel: (name) => {
      assert.equal(name, GRANT_CHANNEL)
      const ch = {
        onmessage: null as ((e: { data: unknown }) => void) | null,
        close() {
          channelClosed = true
        },
        _push(d: unknown) {
          ch.onmessage?.({ data: d })
        },
      }
      return ch as never
    },
    onStorage: (fn) => {
      storageListeners.push(fn)
      return () => storageListeners.splice(storageListeners.indexOf(fn), 1)
    },
  }
  const advance = (ms: number) => {
    const end = now + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const t = timers[0]
      if (!t || t.at > end) break
      timers.shift()
      now = t.at
      t.fn()
    }
    now = end
  }
  return { deps, advance, closed, storage: (key: string, v: string | null) => storageListeners.forEach((f) => f(key, v)), timers, channelClosed: () => channelClosed, listeners, now: () => now }
}

test('wait: a message on the channel for this tab resolves ok, and the listeners and timers are released', async () => {
  const h = harness()
  let channel: { _push: (d: unknown) => void } | undefined
  const base = h.deps.openChannel
  h.deps.openChannel = (n) => (channel = base(n) as never) as never
  const w = awaitGrantResult('t1', { closed: false }, h.deps)
  channel!._push({ tabId: 'other', ok: false, code: 'x' }) // another tab's answer is ignored
  channel!._push({ type: GRANT_CHANNEL, tabId: 't1', ok: true, code: null })
  assert.deepEqual(await w.promise, { kind: 'ok' })
  assert.equal(h.channelClosed(), true)
  assert.equal(h.timers.length, 0)
})

test('wait: a refusal from the window carries its fixed code', async () => {
  const h = harness()
  let channel: { _push: (d: unknown) => void } | undefined
  const base = h.deps.openChannel
  h.deps.openChannel = (n) => (channel = base(n) as never) as never
  const w = awaitGrantResult('t1', { closed: false }, h.deps)
  channel!._push({ tabId: 't1', ok: false, code: 'grant_identity_mismatch' })
  assert.deepEqual(await w.promise, { kind: 'failed', code: 'grant_identity_mismatch' })
})

test('wait: with no BroadcastChannel the localStorage answer (the key the page writes) resolves it', async () => {
  const h = harness()
  h.deps.openChannel = () => null
  const w = awaitGrantResult('t1', { closed: false }, h.deps)
  h.storage('some-other-key', JSON.stringify({ tabId: 't1', ok: true, code: null }))
  h.storage(GRANT_RESULT_KEY, JSON.stringify({ tabId: 'other', ok: true, code: null, at: h.now() }))
  h.storage(GRANT_RESULT_KEY, 'not json')
  h.storage(GRANT_RESULT_KEY, JSON.stringify({ tabId: 't1', ok: true, code: null, at: h.now() }))
  assert.deepEqual(await w.promise, { kind: 'ok' })
})

test('wait: a window the user closes without finishing is "closed" after a short grace, and a late message inside the grace still wins', async () => {
  const h = harness()
  let channel: { _push: (d: unknown) => void } | undefined
  const base = h.deps.openChannel
  h.deps.openChannel = (n) => (channel = base(n) as never) as never
  const win = { closed: false }
  const w = awaitGrantResult('t1', win, h.deps)
  h.advance(3000)
  win.closed = true
  h.advance(600) // one poll sees it closed; the grace has not run out
  channel!._push({ tabId: 't1', ok: true, code: null })
  assert.deepEqual(await w.promise, { kind: 'ok' })

  const h2 = harness()
  const win2 = { closed: false }
  const w2 = awaitGrantResult('t1', win2, h2.deps)
  h2.advance(1000)
  win2.closed = true
  h2.advance(5000)
  assert.deepEqual(await w2.promise, { kind: 'closed' })
})

test('wait: a window still open after a few seconds says so once (the consent page), and it gives up after the deadline', async () => {
  const h = harness()
  let slow = 0
  const w = awaitGrantResult('t1', { closed: false }, h.deps, { onSlow: () => slow++ })
  h.advance(2000)
  assert.equal(slow, 0)
  h.advance(10_000)
  assert.equal(slow, 1)
  h.advance(10 * 60_000)
  assert.deepEqual(await w.promise, { kind: 'closed' })
  assert.equal(slow, 1)
})

test('wait: no window (blocked) never starts a wait that can only time out: cancel() settles and releases', async () => {
  const h = harness()
  const w = awaitGrantResult('t1', null, h.deps)
  w.cancel()
  assert.deepEqual(await w.promise, { kind: 'closed' })
  assert.equal(h.timers.length, 0)
  assert.equal(h.channelClosed(), true)
})
