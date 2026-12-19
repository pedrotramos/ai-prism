// The `schedules` block of GET /api/admin/oauth-connection (sched-g-t2 follow-up, design §15.15.4 "Admin UI"): what the card reads, from the key ring dependency,
// the deploy config and the grant service's counters. It never carries a key, a token or a secret.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { createSchedulesAdminView } from './schedulesAdminView.ts'
import { parseTokenKeys } from '../../tokenKeys.ts'
import type { KeyStoreStatus } from '../../tokenKeyStore.ts'

const KEY_B64 = randomBytes(32).toString('base64')
const RING = parseTokenKeys(`k2:${KEY_B64},k1:${randomBytes(32).toString('base64')}`)
const DAY = 86_400_000
const who = { email: 'admin@test.invalid', token: 'tok' }
const mk = (over: Partial<Parameters<typeof createSchedulesAdminView>[0]> = {}) =>
  createSchedulesAdminView({ integration: () => ({ configured: true, clientId: 'client-abc' }), ring: async () => RING, keyCreatedAt: async () => 1_700_000_000_000, counters: () => ({ possibleReuse: 2 }), ...over })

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
  const v = JSON.stringify(await mk()(who))
  for (const s of [KEY_B64, 'tok']) assert.ok(!v.includes(s), s)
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
  const v = await mk({ integration: () => ({ configured: false, clientId: '' }), keyCreatedAt: async () => { throw new Error('db down') } })(who)
  assert.equal(v.integration, false)
  assert.equal('clientId' in v, false)
  assert.equal(v.keyRing?.createdAt, 0)
})

// ---- sched-k-secret-scope (design §15.20.3): the `keyStore` block ---------------------------------------------------------------------------------------------------
const status = (over: Partial<KeyStoreStatus> = {}): KeyStoreStatus => ({ backend: 'uc', location: 'cat.sch', reason: null, draining: 0, warnings: [], unreadable: [], exposedPrincipals: [], ...over })

test('sched-k: no keyStore dependency (an older caller) keeps the view exactly as it was', async () => {
  assert.equal('keyStore' in (await mk()(who)), false)
})

test('sched-k: the keyStore block names the backend, the location, why, and how many old keys are draining; a healthy store has no warnings', async () => {
  const uc = await mk({ keyStore: () => status() })(who)
  assert.deepEqual(uc.keyStore, { backend: 'uc', location: 'cat.sch', reason: null, draining: 0, warnings: [], unreadable: [], exposedPrincipals: [] })
  const scope = await mk({ keyStore: () => status({ backend: 'secret_scope', location: 'aiprism-ai-prism-schedule-keys', reason: 'privilege_model_1_0', draining: 2 }) })(who)
  assert.deepEqual([scope.keyStore!.backend, scope.keyStore!.reason, scope.keyStore!.draining], ['secret_scope', 'privilege_model_1_0', 2])
  assert.equal(scope.ucSecrets, true, 'a scope deployment is not a "UC secrets unavailable" deployment')
})

test('sched-k: key_store_exposed lists the extra principals (the admin removes the ACL once), old_key_unreadable lists the key ids; no key material anywhere', async () => {
  const v = await mk({ keyStore: () => status({ backend: 'secret_scope', location: 'aiprism-s', warnings: ['key_store_exposed', 'old_key_unreadable'], exposedPrincipals: ['users', 'carol@example.invalid'], unreadable: ['k1'] }) })(who)
  assert.deepEqual(v.keyStore!.warnings, ['key_store_exposed', 'old_key_unreadable'])
  assert.deepEqual([v.keyStore!.exposedPrincipals, v.keyStore!.unreadable], [['users', 'carol@example.invalid'], ['k1']])
  const s = JSON.stringify(v)
  for (const secret of [KEY_B64, 'tok']) assert.ok(!s.includes(secret))
})

test('sched-k: the scope backend refusing the app (no ring) is key_store_unavailable, not a UC problem; a status that throws never costs the card its ring', async () => {
  const v = await mk({ ring: async () => { throw Object.assign(new Error('x'), { code: 'key_store_unavailable' }) }, keyStore: () => status({ backend: 'secret_scope', location: 'aiprism-s' }) })(who)
  assert.deepEqual([v.keyRingState, v.ucSecrets, 'keyRing' in v], ['key_store_unavailable', true, false])
  assert.equal(v.keyStore!.backend, 'secret_scope')
  const w = await mk({ keyStore: () => { throw new Error('status failed') } })(who)
  assert.equal(w.keyRingState, 'ok')
  assert.equal('keyStore' in w, false)
})
