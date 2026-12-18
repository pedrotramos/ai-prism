// The pure side of the client's view of the OAuth connection (D60): a failed fetch is org 'unreachable' / 'internal', and every reason
// maps to a notice key and an action. The hook itself only fetches after the shell mounts and never polls.
//
//   node --test client/src/lib/useOauthConnection.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

import { UNREACHABLE_VIEW, budgetNotice, scheduleEntryState, connectionRow, adminLine, adminStatus, normalizeView } from './useOauthConnection.ts'
import type { CapabilityView, FeatureReason } from '../../../shared/oauthConnection.ts'

const view = (over: Partial<CapabilityView> = {}, budget: FeatureReason = 'unsupported'): CapabilityView => ({
  org: 'disabled',
  user: 'not_consented',
  features: { offline_schedules: { available: false, reason: budget }, budget_usage: { available: false, reason: budget } },
  ...over,
})

test('a failed fetch is org unreachable / internal, and the features are unavailable', () => {
  assert.equal(UNREACHABLE_VIEW.org, 'unreachable')
  assert.equal(UNREACHABLE_VIEW.orgCode, 'internal')
  assert.equal(UNREACHABLE_VIEW.features.budget_usage.available, false)
  assert.deepEqual(normalizeView(null), UNREACHABLE_VIEW)
  assert.deepEqual(normalizeView({ nonsense: 1 }), UNREACHABLE_VIEW)
  assert.deepEqual(normalizeView(undefined), UNREACHABLE_VIEW)
})

test('budget notice: hidden while the admin has not configured the connection; shown where the user can act or a configured connection fails (D63)', () => {
  const key = (r: FeatureReason) => budgetNotice(view({}, r).features.budget_usage.reason)
  for (const r of ['unsupported', 'disabled', 'feature_off', 'not_configured', 'ok'] as FeatureReason[]) assert.equal(key(r), null, r)
  assert.deepEqual(key('unreachable'), { key: 'oauthConnection.budget.broken', action: null, dot: false })
  assert.deepEqual(key('not_consented'), { key: 'oauthConnection.budget.not_consented', action: 'authorize', dot: false })
  assert.deepEqual(key('scope_missing'), { key: 'oauthConnection.budget.scope_missing', action: 'reauthorize', dot: false })
  assert.deepEqual(key('refused'), { key: 'oauthConnection.budget.refused', action: 'reauthorize', dot: true })
})

test('schedules entry: enabled only when offline schedules are available; otherwise disabled with the tooltip key (D63)', () => {
  assert.deepEqual(scheduleEntryState(null), { disabled: true, tooltipKey: 'oauthConnection.schedules.disabled' })
  // Before capability state arrives, schedules still fail closed until the admin's configuration is known.
  assert.deepEqual(scheduleEntryState(undefined), { disabled: true, tooltipKey: 'oauthConnection.schedules.disabled' })
  const off = (r: FeatureReason, ok = false) => ({ ...view(), features: { offline_schedules: { available: ok, reason: r }, budget_usage: { available: false, reason: 'unsupported' as const } } })
  assert.deepEqual(scheduleEntryState(off('ok', true)), { disabled: false, tooltipKey: null })
  for (const r of ['unsupported', 'disabled', 'feature_off', 'not_configured', 'unreachable', 'not_consented', 'refused'] as FeatureReason[]) assert.deepEqual(scheduleEntryState(off(r)), { disabled: true, tooltipKey: 'oauthConnection.schedules.disabled' }, r)
  assert.deepEqual(scheduleEntryState(UNREACHABLE_VIEW), { disabled: true, tooltipKey: 'oauthConnection.schedules.disabled' })
})

test('connection row: only when the org is ready and a feature is on', () => {
  assert.equal(connectionRow(view({ org: 'disabled' })), null)
  assert.equal(connectionRow(view({ org: 'unreachable' })), null)
  const ready = (user: CapabilityView['user'], over: Partial<CapabilityView> = {}) => view({ org: 'ready', user, ...over }, 'not_consented')
  assert.deepEqual(connectionRow(ready('consented')), { key: 'oauthConnection.menu.consented', action: 'revoke' })
  assert.deepEqual(connectionRow(ready('not_consented')), { key: 'oauthConnection.menu.not_authorized', action: 'authorize' })
  assert.deepEqual(connectionRow(ready('refused')), { key: 'oauthConnection.menu.not_authorized', action: 'authorize' })
  assert.deepEqual(connectionRow(ready('consented', { userCode: 'expires_soon', sessionExpiresAt: new Date(Date.UTC(2026, 11, 9)).toISOString() }), Date.UTC(2026, 11, 6)), { key: 'oauthConnection.menu.expires_soon', action: 'renew', days: 3 })
  // nothing on: no row
  const allOff = { ...ready('consented'), features: { offline_schedules: { available: false, reason: 'feature_off' as const }, budget_usage: { available: false, reason: 'feature_off' as const } } }
  assert.equal(connectionRow(allOff), null)
})

test('admin line: only for an enabled connection that is not working', () => {
  assert.equal(adminLine(view({ org: 'disabled' }), true), false)
  assert.equal(adminLine(view({ org: 'ready' }), true), false)
  assert.equal(adminLine(view({ org: 'not_configured' }), true), true)
  assert.equal(adminLine(view({ org: 'unreachable' }), true), true)
  assert.equal(adminLine(view({ org: 'unreachable' }), false), false, 'never for a non-admin')
})

test('admin status line: one key per org state and code', () => {
  assert.equal(adminStatus({ org: 'disabled' }), 'disabled')
  assert.equal(adminStatus({ org: 'not_configured', orgCode: 'missing_client_id' }), 'not_configured')
  assert.equal(adminStatus({ org: 'unreachable', orgCode: 'timeout' }), 'unreachable')
  assert.equal(adminStatus({ org: 'ready', orgCode: 'unverified' }), 'unverified')
  assert.equal(adminStatus({ org: 'ready' }), 'ready')
})
