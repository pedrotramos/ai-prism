// The `schedules` block of GET /api/admin/oauth-connection (sched-g-t2 follow-up, design §15.15.4 "Admin UI"): what the card reads, from the key ring dependency,
// the deploy config and the grant service's counters. It never carries a key, a token or a secret.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { createSchedulesAdminView } from './schedulesAdminView.ts'
import { parseTokenKeys } from '../tokenKeys.ts'

const KEY_B64 = randomBytes(32).toString('base64')
const RING = parseTokenKeys(`k2:${KEY_B64},k1:${randomBytes(32).toString('base64')}`)
const ENV = { OAUTH_CONNECTION_CLIENT_ID: 'client-abc', DATABRICKS_HOST: 'https://ws.example.test', A2A_OAUTH_REDIRECT_BASE: 'https://app.example.test' }
const DAY = 86_400_000
const who = { email: 'admin@test.invalid', token: 'tok' }
const mk = (over: Partial<Parameters<typeof createSchedulesAdminView>[0]> = {}) =>
  createSchedulesAdminView({ env: ENV, ring: async () => RING, keyCreatedAt: async () => 1_700_000_000_000, counters: () => ({ possibleReuse: 2 }), ...over })

test('a healthy deployment: the integration, the primary key with its age and the next rotation (created + 90 d), possibleReuse', async () => {
  const v = await mk()(who)
  assert.deepEqual(v, {
    integration: true,
    clientId: 'client-abc',
    ucSecrets: true,
    keyRingState: 'ok',
    keyRing: { primary: 'k2', createdAt: 1_700_000_000_000, nextRotationAt: 1_700_000_000_000 + 90 * DAY, lastResult: 'ok' },
    possibleReuse: 2
  })
})

test('no key bytes, no token, no secret in the view, whatever the ring holds', async () => {
  const v = JSON.stringify(await mk({ env: { ...ENV, OAUTH_CONNECTION_CLIENT_SECRET: 'leftover-secret', AI_PRISM_TOKEN_KEYS: `k9:${KEY_B64}` } })(who))
  for (const s of [KEY_B64, 'leftover-secret', 'tok', 'k9:']) assert.ok(!v.includes(s), s)
})

test('UC secrets unavailable to the app (D-7): ucSecrets false, no key ring, the card says why', async () => {
  const v = await mk({ ring: async () => { throw Object.assign(new Error('forbidden'), { code: 'uc_secrets_unavailable' }) } })(who)
  assert.equal(v.ucSecrets, false)
  assert.equal(v.keyRingState, 'uc_secrets_unavailable')
  assert.equal('keyRing' in v, false)
})

test('the UC API unreachable with nothing cached: still ucSecrets true (transient), no key ring', async () => {
  const v = await mk({ ring: async () => { throw Object.assign(new Error('down'), { code: 'key_unavailable' }) } })(who)
  assert.equal(v.ucSecrets, true)
  assert.equal(v.keyRingState, 'key_unavailable')
  assert.equal('keyRing' in v, false)
})

test('any other ring failure is a configuration problem; an unknown key age shows as 0 rather than a guess', async () => {
  const v = await mk({ ring: async () => { throw new Error('AI_PRISM_TOKEN_KEYS is not set') } })(who)
  assert.equal(v.keyRingState, 'not_configured')
  const w = await mk({ keyCreatedAt: async () => null })(who)
  assert.deepEqual(w.keyRing, { primary: 'k2', createdAt: 0, nextRotationAt: 0, lastResult: 'ok' })
})

test('the integration is not configured: integration false, no client id; the key table failing does not fail the view', async () => {
  const v = await mk({ env: { ...ENV, OAUTH_CONNECTION_CLIENT_ID: '' }, keyCreatedAt: async () => { throw new Error('db down') } })(who)
  assert.equal(v.integration, false)
  assert.equal('clientId' in v, false)
  assert.equal(v.keyRing?.createdAt, 0)
})
