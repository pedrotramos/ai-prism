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
  pendingBadge,
  obsErrorState,
  activityChartBlock,
  auditActor,
  shortHash,
  userDrillable,
  SHARE_STATUS_FILTERS,
  SHARES_PAGE_SIZE,
  sharesQuery,
  versionsLabel,
  recipientChips,
  revokeReasonCheck,
  shareErrorKey,
  shareAccessKeys,
} from './observabilityUi.ts'
import type { AdminShareRecipient, ShareAccess } from '../../../shared/observability.ts'
import en from './locales/en/observability.ts'
import pt from './locales/pt/observability.ts'
import es from './locales/es/observability.ts'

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

test('shares: the query carries status (default active), the limit, the owner and the cursor, each encoded', () => {
  assert.deepEqual([...SHARE_STATUS_FILTERS], ['active', 'expired', 'revoked', 'all'])
  assert.equal(sharesQuery({}), `status=active&limit=${SHARES_PAGE_SIZE}`)
  assert.equal(sharesQuery({ status: 'all', owner: 'Ana+x@example.com', cursor: 'a b/c=' }), `status=all&limit=${SHARES_PAGE_SIZE}&owner=ana%2Bx%40example.com&cursor=a%20b%2Fc%3D`)
  assert.equal(sharesQuery({ status: 'bogus' as never, owner: '   ' }), `status=active&limit=${SHARES_PAGE_SIZE}`, 'an unknown status and a blank owner are dropped')
})

test('shares: versions read "v3, v7" (sorted, once); none for anything but a versions share', () => {
  assert.equal(versionsLabel([7, 3, 3]), 'v3, v7')
  assert.equal(versionsLabel([2]), 'v2')
  assert.equal(versionsLabel([]), '')
  assert.equal(versionsLabel(null), '')
})

test('shares: recipient chips show the first few and count the rest from the TOTAL (the list is capped at 50)', () => {
  const r = (n: number): AdminShareRecipient => ({ kind: 'user', principal: `u${n}@example.com`, role: 'view', access: 'edit' })
  assert.deepEqual(recipientChips([r(1), r(2)], 2), { shown: [r(1), r(2)], more: 0 })
  const five = [1, 2, 3, 4, 5].map(r)
  assert.deepEqual(recipientChips(five, 5, 3), { shown: five.slice(0, 3), more: 2 })
  assert.deepEqual(recipientChips(five, 120, 3), { shown: five.slice(0, 3), more: 117 })
  assert.deepEqual(recipientChips([], 0), { shown: [], more: 0 })
})

test('shares: the revoke reason is checked as the server checks it (trim, 1..500 code points)', () => {
  assert.equal(revokeReasonCheck('   '), 'required')
  assert.equal(revokeReasonCheck(''), 'required')
  assert.equal(revokeReasonCheck(' left the company '), 'ok')
  assert.equal(revokeReasonCheck('x'.repeat(500)), 'ok')
  assert.equal(revokeReasonCheck('x'.repeat(501)), 'too_long')
  assert.equal(revokeReasonCheck('😀'.repeat(500)), 'ok', 'code points, not UTF-16 units')
})

test('shares: a failed revoke maps to a message the dialog can show; an unknown failure is generic', () => {
  assert.equal(shareErrorKey(404, 'share_not_found'), 'obs.shares.err.gone')
  assert.equal(shareErrorKey(400, 'reason_required'), 'obs.shares.err.reasonRequired')
  assert.equal(shareErrorKey(400, 'reason_too_long'), 'obs.shares.err.reasonTooLong')
  assert.equal(shareErrorKey(403, 'admin_required'), 'obs.notAdmin.title')
  assert.equal(shareErrorKey(500, null), 'obs.shares.err.generic')
  assert.equal(shareErrorKey(0, undefined), 'obs.shares.err.generic')
})

test('shares: every ShareAccess has a label, and every shares key exists in pt, en and es', () => {
  const access: ShareAccess[] = ['chat_snapshot', 'chat_live_view', 'chat_live_edit', 'chat_live_manage', 'all_versions', 'edit', 'manage', 'versions', 'legacy_snapshot']
  for (const [name, cat] of Object.entries({ en, pt, es }) as Array<[string, Record<string, string>]>) {
    for (const a of access) assert.ok(cat[`obs.shares.access.${a}`], `${name}: obs.shares.access.${a}`)
    for (const k of ['obs.shares.col.owner', 'obs.shares.col.recipients', 'obs.shares.col.what', 'obs.shares.col.versions', 'obs.shares.col.access', 'obs.shares.col.expires', 'obs.shares.col.created', 'obs.shares.col.status', 'obs.shares.col.lastViewed', 'obs.shares.expiresNever', 'obs.shares.revoke.reason', 'obs.shares.err.generic'])
      assert.ok(cat[k], `${name}: ${k}`)
  }
})

test('shares: the access of a row is the distinct accesses of its recipients, in a fixed order; a recipientless snapshot says what it is', () => {
  const rec = (access: ShareAccess | null): AdminShareRecipient => ({ kind: 'user', principal: 'a@example.com', role: 'view', access })
  const row = (over: object) => ({ mode: 'live', kind: 'chat', recipients: [] as AdminShareRecipient[], ...over }) as never
  assert.deepEqual(shareAccessKeys(row({ recipients: [rec('chat_live_edit'), rec('chat_live_view'), rec('chat_live_edit')] })), ['chat_live_view', 'chat_live_edit'])
  assert.deepEqual(shareAccessKeys(row({ recipients: [rec(null), rec('versions')] })), ['versions'])
  assert.deepEqual(shareAccessKeys(row({ mode: 'snapshot', kind: 'chat' })), ['chat_snapshot'])
  assert.deepEqual(shareAccessKeys(row({ mode: 'snapshot', kind: 'artifact' })), ['legacy_snapshot'])
  assert.deepEqual(shareAccessKeys(row({ mode: 'live', kind: 'artifact' })), [])
})

test('pendingBadge: the count of pending agent requests as the sidebar and the tab show it (null or 0 = no badge, 99+ caps)', () => {
  assert.equal(pendingBadge(null), null)
  assert.equal(pendingBadge(undefined), null)
  assert.equal(pendingBadge(0), null)
  assert.equal(pendingBadge(-2), null)
  assert.equal(pendingBadge(3), '3')
  assert.equal(pendingBadge(99), '99')
  assert.equal(pendingBadge(100), '99+')
  assert.equal(pendingBadge(Number.NaN), null)
})
