// The pure side of the client's view of the OAuth connection (D60): a failed fetch is org 'unreachable' / 'internal', and every reason
// maps to a notice key and an action. The hook itself only fetches after the shell mounts and never polls.
//
//   node --test client/src/lib/useOauthConnection.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

import { UNREACHABLE_VIEW, budgetNotice, connectionRow, adminLine, adminStatus, normalizeView } from './useOauthConnection.ts'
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

test('budget notice: one key per reason, the action only where the user can fix it', () => {
  const key = (r: FeatureReason) => budgetNotice(view({}, r).features.budget_usage.reason)
  assert.deepEqual(key('unsupported'), { key: 'oauthConnection.budget.unsupported', action: null, dot: false })
  assert.deepEqual(key('disabled'), { key: 'oauthConnection.budget.disabled', action: null, dot: false })
  assert.deepEqual(key('feature_off'), { key: 'oauthConnection.budget.disabled', action: null, dot: false })
  assert.deepEqual(key('not_configured'), { key: 'oauthConnection.budget.broken', action: null, dot: false })
  assert.deepEqual(key('unreachable'), { key: 'oauthConnection.budget.broken', action: null, dot: false })
  assert.deepEqual(key('not_consented'), { key: 'oauthConnection.budget.not_consented', action: 'authorize', dot: false })
  assert.deepEqual(key('scope_missing'), { key: 'oauthConnection.budget.scope_missing', action: 'reauthorize', dot: false })
  assert.deepEqual(key('refused'), { key: 'oauthConnection.budget.refused', action: 'reauthorize', dot: true })
  assert.equal(key('ok'), null, 'when the feature is available the rows replace the notice (B2)')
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
