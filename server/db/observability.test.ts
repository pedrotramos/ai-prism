// The pure parts of the Observability Center's server side (O2): the roll-up of the function rows (zero-filled days, top users, the (other)
// bucket), the 60 s cache, the reason validator and the tab resolution. No database.
//
//   node --test --test-timeout=60000 server/db/observability.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { rollupActivity, rollupBreakdown, createActivityCache, agentQueueState } from './observability.ts'
import { cleanAdminReason, resolveObservabilityTabs, ADMIN_REASON_MAX, ACTIVITY_MAX_DAYS, OBSERVABILITY_TAB_SUPPORTED } from '../../shared/observability.ts'

const row = (day: string, user: string, o: Record<string, unknown> = {}) => ({
  day: new Date(`${day}T00:00:00Z`), user_email: user, chats_created: 0, chats_active: 0, turns: 0, artifacts_created: 0, artifact_edits: 0, images: 0,
  tool_calls: 0, tool_errors: 0, model_calls: 0, prompt_tokens: '0', completion_tokens: '0', cost_usd: '0', unpriced: 0, last_at: new Date(`${day}T10:00:00Z`), ...o,
})

test('rollupActivity zero-fills every day of the period, sums the totals and counts distinct active users', () => {
  const r = rollupActivity([row('2026-03-10', 'a@example.com', { turns: 2, cost_usd: '0.5', prompt_tokens: '10', chats_created: 1 }), row('2026-03-12', 'b@example.com', { turns: 1, cost_usd: '0.25', unpriced: 2 }), row('2026-03-12', 'a@example.com', { turns: 3 })], { from: '2026-03-10', to: '2026-03-13' })
  assert.deepEqual(r.byDay.map((d) => d.day), ['2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13'])
  assert.equal(r.byDay[1]!.turns, 0)
  assert.equal(r.byDay[2]!.turns, 4)
  assert.equal(r.byDay[2]!.activeUsers, 2)
  assert.equal(r.totals.turns, 6)
  assert.equal(r.totals.costUsd, 0.75)
  assert.equal(r.totals.unpricedCalls, 2)
  assert.equal(r.totals.promptTokens, 10)
  assert.equal(r.totals.activeUsers, 2)
  assert.equal(r.totals.chatsCreated, 1)
})

test('rollupActivity ranks users by cost then turns, keeps 100, and reports the last activity', () => {
  const rows = []
  for (let i = 0; i < 120; i++) rows.push(row('2026-03-10', `u${String(i).padStart(3, '0')}@example.com`, { cost_usd: String(i), turns: 1, last_at: new Date(Date.UTC(2026, 2, 10, 1, i)) }))
  rows.push(row('2026-03-11', 'u119@example.com', { cost_usd: '0', turns: 5, last_at: new Date('2026-03-11T23:00:00Z') }))
  const r = rollupActivity(rows, { from: '2026-03-10', to: '2026-03-11' })
  assert.equal(r.byUser.length, 100)
  assert.equal(r.byUser[0]!.userEmail, 'u119@example.com')
  assert.equal(r.byUser[0]!.lastActiveAt, '2026-03-11T23:00:00.000Z')
  assert.equal(r.byUser[0]!.turns, 6)
  assert.equal(r.byUser[99]!.userEmail, 'u020@example.com')
  assert.equal(r.totals.activeUsers, 120, 'the totals count everybody, not only the top 100')
  assert.deepEqual(rollupActivity(rows, { from: '2026-03-10', to: '2026-03-11' }, { withUsers: false }).byUser, [], 'a drill-down lists no other user')
})

test('rollupBreakdown keeps the top 25 and folds the rest into (other)', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ key: `k${String(i).padStart(2, '0')}`, calls: 100 - i, errors: i % 2, cost_usd: '1', unpriced: 1, users: 2 }))
  const r = rollupBreakdown(rows)
  assert.equal(r.length, 26)
  assert.equal(r[0]!.key, 'k00')
  assert.deepEqual(r[25]!, { key: '(other)', calls: 75 + 74 + 73 + 72 + 71, errors: 1 + 0 + 1 + 0 + 1, costUsd: 5, users: 2 })
  assert.deepEqual(rollupBreakdown(rows.slice(0, 3)).map((x) => x.key), ['k00', 'k01', 'k02'], 'no bucket when nothing overflows')
  assert.equal(rollupBreakdown([{ key: 'a', calls: 1, errors: 0, cost_usd: '0', unpriced: 0, users: 1 }])[0]!.costUsd, 0)
  assert.equal(rollupBreakdown([{ key: 'a', calls: 1, errors: 0, cost_usd: '0', unpriced: 0, users: 1 }], { priced: false })[0]!.costUsd, null, 'a dimension with no money has no cost')
})

test('the activity cache: 60 s TTL, the key includes the user, at most 50 entries, never serves across keys', () => {
  let now = 1_000
  const cache = createActivityCache<Record<string, number>>({ now: () => now })
  cache.set({ from: 'a', to: 'b', user: null }, { v: 1 })
  assert.deepEqual(cache.get({ from: 'a', to: 'b', user: null }), { v: 1 })
  assert.equal(cache.get({ from: 'a', to: 'b', user: 'x@example.com' }), undefined, 'the user is part of the key')
  assert.equal(cache.get({ from: 'a', to: 'c', user: null }), undefined)
  now += 59_999
  assert.ok(cache.get({ from: 'a', to: 'b', user: null }))
  now += 2
  assert.equal(cache.get({ from: 'a', to: 'b', user: null }), undefined, 'expired')
  for (let i = 0; i < 60; i++) cache.set({ from: String(i), to: 'z', user: null }, { i })
  assert.equal(cache.size(), 50)
  assert.equal(cache.get({ from: '0', to: 'z', user: null }), undefined, 'the oldest went first')
  assert.deepEqual(cache.get({ from: '59', to: 'z', user: null }), { i: 59 })
})

test('cleanAdminReason: trims, turns line breaks into spaces, strips control characters, keeps markup as text, 1..500', () => {
  assert.equal(cleanAdminReason('  too broad  '), 'too broad')
  assert.equal(cleanAdminReason('a\u0000b\u0007c\u009fd'), 'abcd')
  assert.equal(cleanAdminReason('line one\nline\ttwo\r\nthree'), 'line one line two three')
  assert.equal(cleanAdminReason('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>')
  assert.equal(cleanAdminReason('x'.repeat(ADMIN_REASON_MAX)), 'x'.repeat(ADMIN_REASON_MAX))
  assert.equal(cleanAdminReason(''), null)
  assert.equal(cleanAdminReason('   \n\t '), null)
  assert.equal(cleanAdminReason('\u0000\u0001'), null)
  assert.equal(cleanAdminReason(undefined), null)
  assert.equal(cleanAdminReason(42), null)
  assert.equal(cleanAdminReason('x'.repeat(ADMIN_REASON_MAX + 1)), 'too_long')
})

test('resolveObservabilityTabs: the server truth ANDed with the build flag; schedules stay off unless the e2e forces the slot', () => {
  assert.equal(ACTIVITY_MAX_DAYS, 90)
  assert.equal(OBSERVABILITY_TAB_SUPPORTED.schedules, false)
  const all = { activity: true, shares: true, agentApprovals: true, audit: true, schedules: true }
  assert.deepEqual(resolveObservabilityTabs(all), ['activity', 'shares', 'agentApprovals', 'audit'], 'a server that says schedules is still hidden by the build flag')
  assert.deepEqual(resolveObservabilityTabs({ ...all, agentApprovals: false }), ['activity', 'shares', 'audit'])
  assert.deepEqual(resolveObservabilityTabs(all, { force: ['schedules'] }), ['activity', 'shares', 'agentApprovals', 'audit', 'schedules'])
  assert.deepEqual(resolveObservabilityTabs(all, { force: ['bogus', 'schedules'] }), ['activity', 'shares', 'agentApprovals', 'audit', 'schedules'], 'an unknown name is ignored')
  assert.deepEqual(resolveObservabilityTabs(null), [], 'no meta, no tab')
})

// O5: the approval queue tab and its badge follow the agents settings (design-observability §5.5, "The agents feature is off")
const fakeQueue = (settings: Record<string, unknown>, pending: number, seen: string[] = []) => ({
  async query(sql: string) {
    seen.push(sql)
    if (/FROM app_settings/.test(sql)) return { rows: Object.entries(settings).map(([key, value]) => ({ key, value })) }
    if (/FROM agent_share_requests/.test(sql)) return { rows: [{ n: String(pending) }] }
    throw new Error(`unexpected query: ${sql}`)
  },
})

test('agentQueueState: on by default (only an explicit false turns it off) and counts the pending requests', async () => {
  assert.deepEqual(await agentQueueState(fakeQueue({}, 3)), { enabled: true, pending: 3 })
  assert.deepEqual(await agentQueueState(fakeQueue({ agent_studio_enabled: true, agent_broad_share_enabled: true }, 0)), { enabled: true, pending: 0 })
})

test('agentQueueState: agent_studio_enabled=false or agent_broad_share_enabled=false hides the tab, the badge is null and no count is read', async () => {
  for (const s of [{ agent_studio_enabled: false }, { agent_broad_share_enabled: false }]) {
    const seen: string[] = []
    assert.deepEqual(await agentQueueState(fakeQueue(s, 9, seen)), { enabled: false, pending: null })
    assert.equal(seen.some((q) => /agent_share_requests/.test(q)), false)
  }
})

test('agentQueueState: a missing agents table (the feature is not deployed) is "off", not a 500', async () => {
  const c = {
    async query(sql: string) {
      if (/FROM app_settings/.test(sql)) return { rows: [] }
      throw Object.assign(new Error('relation "agent_share_requests" does not exist'), { code: '42P01' })
    },
  }
  assert.deepEqual(await agentQueueState(c), { enabled: false, pending: null })
})
