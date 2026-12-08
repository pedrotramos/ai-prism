// Pure rules behind the admin Observability page: which tabs show (meta AND the build flag, plus the e2e override), the tab a hash asks for,
// the query strings of the two routes the page reads, the page states of a failed read and the day chart. No React: node --test covers it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  obsTabsOverride,
  visibleObsTabs,
  pickObsTab,
  activityQuery,
  auditQuery,
  validActionPrefix,
  validActorHash,
  obsErrorState,
  activityChartBlock,
  auditActor,
  shortHash,
  userDrillable,
} from './observabilityUi.ts'

const ALL_ON = { activity: true, shares: true, agentApprovals: true, audit: true, schedules: true }

test('tabs: the server meta AND the build flag decide; schedules stays hidden in 2.0.0 even when meta says true', () => {
  assert.deepEqual(visibleObsTabs(ALL_ON, []), ['activity', 'shares', 'agentApprovals', 'audit'])
  assert.deepEqual(visibleObsTabs({ ...ALL_ON, agentApprovals: false }, []), ['activity', 'shares', 'audit'])
  assert.deepEqual(visibleObsTabs(null, []), [])
})

test('tabs: the e2e override reveals the schedules slot, and only a name the page knows', () => {
  assert.deepEqual(visibleObsTabs({ ...ALL_ON, schedules: false }, ['schedules', 'nope']), ['activity', 'shares', 'agentApprovals', 'audit', 'schedules'])
})

test('override: read from __AI_PRISM_OBS_TABS__ (an array of strings), anything else is none', () => {
  assert.deepEqual(obsTabsOverride({ __AI_PRISM_OBS_TABS__: ['schedules'] }), ['schedules'])
  assert.deepEqual(obsTabsOverride({ __AI_PRISM_OBS_TABS__: 'schedules' }), [])
  assert.deepEqual(obsTabsOverride({ __AI_PRISM_OBS_TABS__: [1, 'audit'] }), ['audit'])
  assert.deepEqual(obsTabsOverride({}), [])
})

test('pickObsTab: a visible tab is kept; schedules, unknown and none fall back to activity; no tabs at all is null', () => {
  const visible = visibleObsTabs(ALL_ON, [])
  assert.equal(pickObsTab('audit', visible), 'audit')
  assert.equal(pickObsTab('schedules', visible), 'activity')
  assert.equal(pickObsTab('nope', visible), 'activity')
  assert.equal(pickObsTab(null, visible), 'activity')
  assert.equal(pickObsTab('activity', []), null)
  // activity itself off: the first visible tab
  assert.equal(pickObsTab(null, ['shares', 'audit']), 'shares')
})

test('activityQuery: from, to and an optional user, encoded', () => {
  assert.equal(activityQuery({ from: '2026-10-20', to: '2026-11-18' }), 'from=2026-10-20&to=2026-11-18')
  assert.equal(activityQuery({ from: '2026-10-20', to: '2026-11-18', user: 'a+b@example.com' }), 'from=2026-10-20&to=2026-11-18&user=a%2Bb%40example.com')
  assert.equal(activityQuery({ from: '2026-10-20', to: '2026-11-18', user: null }), 'from=2026-10-20&to=2026-11-18')
})

test('auditQuery: only the filters that are set; the limit is always sent', () => {
  assert.equal(auditQuery({}), 'limit=25')
  assert.equal(auditQuery({ action: 'share.', actor: 'h2:abc', cursor: 'c 1', limit: 50 }), 'limit=50&action=share.&actor=h2%3Aabc&cursor=c%201')
})

test('filters mirror the server patterns', () => {
  assert.equal(validActionPrefix('share.'), true)
  assert.equal(validActionPrefix('observability.user_view'), true)
  assert.equal(validActionPrefix(''), true) // empty = no filter
  assert.equal(validActionPrefix('Share'), false)
  assert.equal(validActionPrefix('a'.repeat(49)), false)
  assert.equal(validActorHash('h2:3f9a1c0b77de'), true)
  assert.equal(validActorHash(''), true)
  assert.equal(validActorHash('has space'), false)
  assert.equal(validActorHash('x'.repeat(65)), false)
})

test('obsErrorState: 403 is notAdmin, 400 bad_period, 503 timeout, the rest error', () => {
  assert.equal(obsErrorState(403), 'notAdmin')
  assert.equal(obsErrorState(400, 'bad_period'), 'badPeriod')
  assert.equal(obsErrorState(400, 'invalid_user'), 'error')
  assert.equal(obsErrorState(503, 'activity_timeout'), 'timeout')
  assert.equal(obsErrorState(500, 'internal_error'), 'error')
  assert.equal(obsErrorState(502), 'error')
})

test('activityChartBlock: one bar series, a point per day, in order', () => {
  const block = activityChartBlock([{ day: '2026-11-17', turns: 3 }, { day: '2026-11-18', turns: 0 }], { title: 'Turns per day', seriesLabel: 'Turns' })
  assert.equal(block.type, 'chart')
  assert.equal(block.chartType, 'bar')
  assert.equal(block.title, 'Turns per day')
  assert.deepEqual(block.series, [{ name: 'Turns', data: [{ label: '2026-11-17', value: 3 }, { label: '2026-11-18', value: 0 }] }])
})

test('auditActor: the e-mail label of a current admin, else the shortened hash; never both', () => {
  assert.deepEqual(auditActor({ actorHash: 'h2:3f9a1c0b77de5566', actorLabel: 'ana@example.com' }), { text: 'ana@example.com', hash: 'h2:3f9a1c0b77de5566', labelled: true })
  assert.deepEqual(auditActor({ actorHash: 'h2:3f9a1c0b77de5566' }), { text: 'h2:3f9a1c0b77de…', hash: 'h2:3f9a1c0b77de5566', labelled: false })
  assert.equal(shortHash('h2:abc'), 'h2:abc')
  assert.equal(shortHash(null), '—')
})

test('userDrillable: only a real e-mail row opens a drill-down', () => {
  assert.equal(userDrillable('ana@example.com'), true)
  assert.equal(userDrillable(''), false)
  assert.equal(userDrillable(null), false)
})
