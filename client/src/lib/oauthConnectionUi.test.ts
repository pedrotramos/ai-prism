// D67: the OAuth connection UI follows the build flag. node --test client/src/lib/oauthConnectionUi.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { oauthConnectionUiEnabled } from './oauthConnectionUi.ts'
import { OAUTH_CONNECTION_SUPPORTED } from '../../../shared/oauthConnection.ts'

test('the shipped build flag hides the UI', () => {
  assert.equal(oauthConnectionUiEnabled(), false)
  assert.equal(oauthConnectionUiEnabled(OAUTH_CONNECTION_SUPPORTED, undefined), false)
})

test('a supported feature brings the UI back; the test hook forces it; only boolean true counts', () => {
  assert.equal(oauthConnectionUiEnabled({ offlineSchedules: true, budgetUsage: false }, undefined), true)
  assert.equal(oauthConnectionUiEnabled({ offlineSchedules: false, budgetUsage: true }, undefined), true)
  assert.equal(oauthConnectionUiEnabled({ offlineSchedules: false, budgetUsage: false }, true), true)
  assert.equal(oauthConnectionUiEnabled({ offlineSchedules: false, budgetUsage: false }, 'yes'), false)
})
