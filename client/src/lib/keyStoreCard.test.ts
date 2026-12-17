// sched-k4 QA r1 fix 2: the admin card shows the keyStore block of GET /api/admin/oauth-connection (schedulesAdminView): backend, location, reason and what the ring's state
// means with the action for it. Names as in docs (PR #384): keyStore.backend/.location/.reason/.draining/.warnings, keyRingState.
//   node --test client/src/lib/keyStoreCard.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keyStoreCard } from './keyStoreCard.ts'

const ks = (over: Record<string, unknown> = {}) => ({ backend: 'uc' as 'uc' | 'secret_scope', location: 'cat.sch', reason: null, draining: 0, warnings: [] as string[], unreadable: [], exposedPrincipals: [], ...over }) as never

test('sched-k4: ok: the backend, the location and no reason, and nothing to do', () => {
  const c = keyStoreCard({ keyRingState: 'ok', keyStore: ks() })!
  assert.deepEqual([c.backend, c.location, c.reason, c.state, c.actionKey], ['uc', 'cat.sch', null, 'ok', null])
})

test('sched-k4: the reason is shown for a secret scope on a 1.0 metastore and for an operator override', () => {
  assert.equal(keyStoreCard({ keyRingState: 'ok', keyStore: ks({ backend: 'secret_scope', location: 'aiprism-x-schedule-keys', reason: 'privilege_model_1_0' }) })!.reason, 'privilege_model_1_0')
  assert.equal(keyStoreCard({ keyRingState: 'ok', keyStore: ks({ reason: 'operator' }) })!.reason, 'operator')
  assert.equal(keyStoreCard({ keyRingState: 'ok', keyStore: ks({ reason: 'surprise' }) })!.reason, null, 'an unknown reason is not echoed')
})

test('sched-k4: the four meanings: ok, draining, exposed and missing, each with its action', () => {
  assert.deepEqual([keyStoreCard({ keyRingState: 'ok', keyStore: ks({ draining: 2 }) })!.state, keyStoreCard({ keyRingState: 'ok', keyStore: ks({ draining: 2 }) })!.actionKey], ['draining', 'admin.oauthConnection.keyStore.action.draining'])
  const ex = keyStoreCard({ keyRingState: 'ok', keyStore: ks({ backend: 'secret_scope', warnings: ['key_store_exposed'], exposedPrincipals: ['a@x.test'] }) })!
  assert.deepEqual([ex.state, ex.actionKey], ['exposed', 'admin.oauthConnection.keyStore.action.exposed'])
  const miss = keyStoreCard({ keyRingState: 'key_unavailable', keyStore: ks() })!
  assert.deepEqual([miss.state, miss.actionKey], ['missing', 'admin.oauthConnection.keyStore.action.missing'])
})

test('sched-k4: the other ring states have an action too (never a blank), and exposed beats draining', () => {
  for (const state of ['uc_secrets_unavailable', 'key_store_unavailable', 'not_configured'] as const) {
    const c = keyStoreCard({ keyRingState: state, keyStore: ks() })!
    assert.ok(c.actionKey, state)
  }
  assert.equal(keyStoreCard({ keyRingState: 'ok', keyStore: ks({ draining: 1, warnings: ['key_store_exposed'] }) })!.state, 'exposed')
})

test('sched-k4: no keyStore block (an older server): no card; and nothing but names reaches it', () => {
  assert.equal(keyStoreCard({ keyRingState: 'ok' }), null)
  const c = keyStoreCard({ keyRingState: 'ok', keyStore: ks({ exposedPrincipals: ['a@x.test'] }) })!
  assert.ok(!JSON.stringify(c).includes('a@x.test') || c.exposedPrincipals?.length === 1)
})

type Parts = Record<string, Record<string, Record<string, string>>>
test('sched-k4: the card copy exists in pt, en and es', async () => {
  const { PARTS } = (await import('./locales/index.ts')) as unknown as { PARTS: Parts }
  const keys = ['title', 'backend', 'location', 'reason', 'state.ok', 'state.draining', 'state.exposed', 'state.missing', 'state.unavailable', 'action.draining', 'action.exposed', 'action.missing', 'action.unavailable', 'action.notConfigured', 'backend.uc', 'backend.secret_scope', 'reason.privilege_model_1_0', 'reason.operator']
  for (const lang of ['pt', 'en', 'es']) for (const k of keys) assert.ok(PARTS[lang]!.admin![`admin.oauthConnection.keyStore.${k}`], `${lang} ${k}`)
})
