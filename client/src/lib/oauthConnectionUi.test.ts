// D67 + sched-g-t6: the OAuth connection UI follows the build flag, except the ADMIN card, which comes back for offline schedules only
// (design §15.7): the one-time setup status lives there. node --test client/src/lib/oauthConnectionUi.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { oauthConnectionUiEnabled, oauthAdminCardEnabled, adminCardFeatures } from './oauthConnectionUi.ts'
import { OAUTH_CONNECTION_SUPPORTED, OAUTH_ADMIN_CARD_FEATURES } from '../../../shared/oauthConnection.ts'

test('the shipped build flag still hides the per-user UI and its requests', () => {
  assert.equal(oauthConnectionUiEnabled(), false)
  assert.equal(oauthConnectionUiEnabled(OAUTH_CONNECTION_SUPPORTED, undefined), false)
})

test('a supported feature brings the UI back; the test hook forces it; only boolean true counts', () => {
  assert.equal(oauthConnectionUiEnabled({ offlineSchedules: true, budgetUsage: false }, undefined), true)
  assert.equal(oauthConnectionUiEnabled({ offlineSchedules: false, budgetUsage: true }, undefined), true)
  assert.equal(oauthConnectionUiEnabled({ offlineSchedules: false, budgetUsage: false }, true), true)
  assert.equal(oauthConnectionUiEnabled({ offlineSchedules: false, budgetUsage: false }, 'yes'), false)
})

test('the admin card is on for offline schedules only, never for budget usage', () => {
  assert.deepEqual({ ...OAUTH_ADMIN_CARD_FEATURES }, { offlineSchedules: true, budgetUsage: false })
  assert.equal(oauthAdminCardEnabled(), true)
  assert.equal(oauthAdminCardEnabled({ offlineSchedules: false, budgetUsage: false }), false)
  assert.deepEqual(adminCardFeatures(), ['offlineSchedules'])
})
