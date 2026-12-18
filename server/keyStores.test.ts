// The two key-store backends behind one interface (sched-k-secret-scope, design-schedules-jobs.md §15.20.3, §15.20.4): Unity Catalog secrets (a fixed name per key id: the
// UC 409 makes it write-once) and a workspace secret scope owned by the app SP (a NEW unique name per create, because `put` overwrites). Also the deploy-written config.
// Fakes only (tests/helpers).
//   node --test server/keyStores.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { createFakeUcSecrets } from '../tests/helpers/ucSecretsFake.mjs'
import { createFakeSecretScopes } from '../tests/helpers/secretScopesFake.mjs'
import { createScopeKeyStore, createUcKeyStore, keyStoreConfig, parseScopeRef, parseUcRef, scopeRef, ucRef } from './keyStores.ts'

const SCOPE = 'aiprism-ai-prism-schedule-keys'
const V = () => randomBytes(32).toString('base64')
const O = { comment: 'AI Prism: schedule token key, created and rotated by the app; do not edit', expireTime: new Date('2027-06-01T00:00:00Z') }

test('refs: UC is <cat>.<schema>.schedules_token_key_k<N>; a scope is <scope>/schedules_token_key_k<N>_<12 hex>; both parse back and nothing else does', () => {
  assert.equal(ucRef('cat.sch', 'k7'), 'cat.sch.schedules_token_key_k7')
  assert.deepEqual(parseUcRef('cat.sch.schedules_token_key_k7'), { location: 'cat.sch', id: 'k7' })
  assert.equal(scopeRef(SCOPE, 'k7', '0123456789ab'), `${SCOPE}/schedules_token_key_k7_0123456789ab`)
  assert.deepEqual(parseScopeRef(`${SCOPE}/schedules_token_key_k7_0123456789ab`), { location: SCOPE, id: 'k7', nonce: '0123456789ab' })
  for (const bad of ['', 'cat.sch', 'cat.sch.other', 'cat.sch.schedules_token_key_k1000', 'cat.sch.schedules_token_key_k01', 'a.b.c.schedules_token_key_k1', `${SCOPE}/schedules_token_key_k1`, `${SCOPE}/schedules_token_key_k1_XYZ`, `${SCOPE}/other_0123456789ab`, `/schedules_token_key_k1_0123456789ab`]) {
    assert.equal(parseUcRef(bad) === null && parseScopeRef(bad) === null, true, bad)
  }
  assert.throws(() => scopeRef(SCOPE, 'k1', 'not-hex-nonce'))
  assert.throws(() => ucRef('cat', 'k1'))
})

test('the UC store: list returns only our key names with their ids, create is write-once through the 409, read gives the base64, remove maps absent', async () => {
  const fake = createFakeUcSecrets()
  const s = createUcKeyStore(fake.api)
  assert.equal(s.backend, 'uc')
  await fake.api.create('cat', 'sch', 'unrelated_secret', 'x', O)
  const a = await s.create('cat.sch', 'k1', V(), O)
  assert.deepEqual([a.ref, a.created], ['cat.sch.schedules_token_key_k1', true])
  const again = await s.create('cat.sch', 'k1', V(), O) // a racing leader
  assert.deepEqual([again.ref, again.created], [a.ref, false])
  assert.deepEqual((await s.list('cat.sch')).map((e) => [e.id, e.ref]), [['k1', a.ref]])
  assert.equal(Buffer.from(await s.read(a.ref), 'base64').length, 32)
  assert.equal(s.locationOf(a.ref), 'cat.sch')
  assert.equal(s.locationOf(`${SCOPE}/schedules_token_key_k1_0123456789ab`), null)
  assert.equal(await s.remove(a.ref), 'deleted')
  assert.equal(await s.remove(a.ref), 'absent')
  assert.deepEqual(await s.prepare('cat.sch'), { state: 'ready' })
  assert.equal(await s.dropIfEmpty('cat.sch'), false, 'a schema is never dropped')
})

test('the scope store: create writes a NEW unique name every time (never an overwrite), the value as 32 raw bytes, and read gives them back as base64', async () => {
  const fake = createFakeSecretScopes()
  const s = createScopeKeyStore(fake.api, { principal: () => fake.principal })
  assert.equal(s.backend, 'secret_scope')
  assert.deepEqual(await s.prepare(SCOPE), { state: 'ready' })
  const v = V()
  const a = await s.create(SCOPE, 'k1', v, { ...O, nonce: 'aaaaaaaaaaaa' })
  const b = await s.create(SCOPE, 'k1', V(), { ...O, nonce: 'bbbbbbbbbbbb' })
  assert.deepEqual([a.created, b.created], [true, true], 'there is no "exists" in a scope: every create is its own name')
  assert.deepEqual([a.ref, b.ref], [`${SCOPE}/schedules_token_key_k1_aaaaaaaaaaaa`, `${SCOPE}/schedules_token_key_k1_bbbbbbbbbbbb`])
  assert.equal(await s.read(a.ref), v)
  assert.deepEqual(fake.keysOf(SCOPE), ['schedules_token_key_k1_aaaaaaaaaaaa', 'schedules_token_key_k1_bbbbbbbbbbbb'])
  const unique = await Promise.all(Array.from({ length: 20 }, () => s.create(SCOPE, 'k2', V(), O)))
  assert.equal(new Set(unique.map((u) => u.ref)).size, 20, 'the default nonce is random: no two creates share a name')
  assert.ok(unique.every((u) => parseScopeRef(u.ref)?.id === 'k2'))
})

test('the scope store: list shows only our key names (a foreign key in the scope is not ours), and a missing scope lists as empty', async () => {
  const fake = createFakeSecretScopes()
  const s = createScopeKeyStore(fake.api, { principal: () => fake.principal })
  assert.deepEqual(await s.list(SCOPE), [], 'the scope does not exist yet')
  await s.prepare(SCOPE)
  await fake.api.put(SCOPE, 'somebody-elses-key', Buffer.alloc(32, 1))
  await fake.api.put(SCOPE, 'schedules_token_key_k1', Buffer.alloc(32, 2)) // our prefix without a nonce: not a name we write
  const mine = await s.create(SCOPE, 'k3', V(), O)
  assert.deepEqual((await s.list(SCOPE)).map((e) => [e.id, e.ref]), [['k3', mine.ref]])
})

test('the scope store: remove maps absent, and dropIfEmpty deletes the scope ONLY when it holds no key at all (a foreign key keeps it)', async () => {
  const fake = createFakeSecretScopes()
  const s = createScopeKeyStore(fake.api, { principal: () => fake.principal })
  await s.prepare(SCOPE)
  const k = await s.create(SCOPE, 'k1', V(), O)
  assert.equal(await s.dropIfEmpty(SCOPE), false, 'a key is in it')
  assert.equal(await s.remove(k.ref), 'deleted')
  assert.equal(await s.remove(k.ref), 'absent')
  await fake.api.put(SCOPE, 'somebody-elses-key', Buffer.alloc(32, 1))
  assert.equal(await s.dropIfEmpty(SCOPE), false, 'not ours to delete')
  await fake.api.remove(SCOPE, 'somebody-elses-key')
  assert.equal(await s.dropIfEmpty(SCOPE), true)
  assert.equal(fake.scopes.size, 0)
  assert.equal(await s.dropIfEmpty(SCOPE), false, 'already gone')
})

test('prepare creates the scope as the app and passes only when the ACL is EXACTLY {app SP: MANAGE}', async () => {
  const fake = createFakeSecretScopes()
  const s = createScopeKeyStore(fake.api, { principal: () => fake.principal })
  assert.deepEqual(await s.prepare(SCOPE), { state: 'ready' })
  assert.equal(fake.count('createScope'), 1)
  assert.deepEqual(await s.prepare(SCOPE), { state: 'ready' }, 'idempotent: the existing scope is checked, not recreated')
})

test('a squatted scope (somebody else created the name first) is exposed, not usable', async () => {
  const fake = createFakeSecretScopes()
  fake.squat(SCOPE)
  const s = createScopeKeyStore(fake.api, { principal: () => fake.principal })
  assert.deepEqual(await s.prepare(SCOPE), { state: 'exposed', extra: [] })
  assert.equal(fake.count('put'), 0)
})

test('an extra ACL entry (the group `users` on a non-Premium workspace, or anybody a MANAGE holder added) is exposed and the extra principals are named; the app never removes it', async () => {
  const fake = createFakeSecretScopes()
  const s = createScopeKeyStore(fake.api, { principal: () => fake.principal })
  await s.prepare(SCOPE)
  fake.addAcl(SCOPE, 'users', 'READ')
  fake.addAcl(SCOPE, 'carol@example.invalid', 'WRITE')
  assert.deepEqual(await s.prepare(SCOPE), { state: 'exposed', extra: ['carol@example.invalid', 'users'] })
  assert.deepEqual(await s.inspect(SCOPE), { state: 'exposed', extra: ['carol@example.invalid', 'users'] })
  assert.equal(fake.scopes.get(SCOPE)!.acls.length, 3, 'the ACL is untouched')
  assert.equal(fake.ops().some((o) => /acl/i.test(o) && !/listAcls/.test(o)), false, 'no ACL is ever written or deleted')
})

test('the app SP holding less than MANAGE, or the app not knowing its own principal, is exposed (the ACL cannot be shown to be exactly ours)', async () => {
  const f1 = createFakeSecretScopes()
  const s1 = createScopeKeyStore(f1.api, { principal: () => f1.principal })
  await s1.prepare(SCOPE)
  const noId = createScopeKeyStore(f1.api, { principal: () => null })
  assert.equal((await noId.prepare(SCOPE)).state, 'exposed')
  const f2 = createFakeSecretScopes()
  const s2 = createScopeKeyStore(f2.api, { principal: () => f2.principal })
  await s2.prepare(SCOPE)
  f2.scopes.get(SCOPE)!.acls = [{ principal: f2.principal, permission: 'MANAGE' }, { principal: f2.principal, permission: 'READ' }]
  assert.equal((await s2.prepare(SCOPE)).state, 'ready', 'the same principal twice is still only us')
  f2.scopes.get(SCOPE)!.acls = [{ principal: f2.principal.toUpperCase(), permission: 'MANAGE' }]
  assert.equal((await s2.prepare(SCOPE)).state, 'ready', 'an SP application id compares case-insensitively')
})

test('inspect never creates: a missing scope is "missing", not created', async () => {
  const fake = createFakeSecretScopes()
  const s = createScopeKeyStore(fake.api, { principal: () => fake.principal })
  assert.deepEqual(await s.inspect(SCOPE), { state: 'missing' })
  assert.equal(fake.count('createScope'), 0)
})

test('store failures keep their fixed codes and carry nothing else (the unreadable-old-key path depends on telling not-found from unavailable)', async () => {
  const fake = createFakeSecretScopes()
  const s = createScopeKeyStore(fake.api, { principal: () => fake.principal })
  await s.prepare(SCOPE)
  const k = await s.create(SCOPE, 'k1', V(), O)
  fake.failOn('get', 'scope_unavailable')
  await assert.rejects(s.read(k.ref), { code: 'scope_unavailable' })
  await assert.rejects(s.read(`${SCOPE}/schedules_token_key_k9_ffffffffffff`), { code: 'scope_not_found' })
  fake.failOn('get', 'scope_forbidden')
  await assert.rejects(s.read(k.ref), { code: 'scope_forbidden' })
  await assert.rejects(s.read('not a ref'), { code: 'scope_bad_request' })
})

test('keyStoreConfig: UC by default (the app schema), the scope only for the exact value secret_scope; the scope name comes from SCHEDULES_KEY_SCOPE or the app name', () => {
  assert.deepEqual(keyStoreConfig({}), { ok: true, backend: 'uc', location: 'ai_prism.default', reason: null })
  assert.deepEqual(keyStoreConfig({ TOOLS_CATALOG: 'cat', TOOLS_SCHEMA: 'sch' }), { ok: true, backend: 'uc', location: 'cat.sch', reason: null })
  assert.deepEqual(keyStoreConfig({ SCHEDULES_KEY_STORE: 'uc', SCHEDULES_KEY_CATALOG: 'c2', SCHEDULES_KEY_SCHEMA: 'ai_prism_keys', TOOLS_CATALOG: 'cat', TOOLS_SCHEMA: 'sch' }), { ok: true, backend: 'uc', location: 'c2.ai_prism_keys', reason: null })
  assert.deepEqual(keyStoreConfig({ SCHEDULES_KEY_STORE: 'secret_scope', SCHEDULES_KEY_SCOPE: SCOPE, SCHEDULES_KEY_STORE_REASON: 'privilege_model_1_0' }), { ok: true, backend: 'secret_scope', location: SCOPE, reason: 'privilege_model_1_0' })
  assert.deepEqual(keyStoreConfig({ SCHEDULES_KEY_STORE: 'secret_scope', DATABRICKS_APP_NAME: 'ai-prism' }), { ok: true, backend: 'secret_scope', location: 'aiprism-ai-prism-schedule-keys', reason: null })
  assert.equal(keyStoreConfig({ SCHEDULES_KEY_STORE: 'uc', SCHEDULES_KEY_STORE_REASON: 'because' }).ok && (keyStoreConfig({ SCHEDULES_KEY_STORE: 'uc', SCHEDULES_KEY_STORE_REASON: 'because' }) as { reason: unknown }).reason, null, 'only the two documented reasons are shown')
})

test('keyStoreConfig fails CLOSED on anything it does not understand (a typo never silently picks another backend)', () => {
  for (const env of [{ SCHEDULES_KEY_STORE: 'env' }, { SCHEDULES_KEY_STORE: 'secret-scope' }, { SCHEDULES_KEY_STORE: 'SECRET_SCOPE' }, { SCHEDULES_KEY_STORE: 'secret_scope ' }, { SCHEDULES_KEY_STORE: 'true' }, { SCHEDULES_KEY_STORE: 'secret_scope' }, { SCHEDULES_KEY_STORE: 'secret_scope', SCHEDULES_KEY_SCOPE: 'bad scope!' }, { SCHEDULES_KEY_STORE: 'secret_scope', SCHEDULES_KEY_SCOPE: 'x'.repeat(129) }]) {
    assert.deepEqual(keyStoreConfig(env), { ok: false, code: 'key_store_misconfigured' }, JSON.stringify(env))
  }
})

test('keyStoreConfig never reads the old env ring: AI_PRISM_TOKEN_KEYS changes nothing', () => {
  assert.deepEqual(keyStoreConfig({ AI_PRISM_TOKEN_KEYS: `k1:${V()}` }), keyStoreConfig({}))
  assert.deepEqual(keyStoreConfig({ SCHEDULES_KEY_STORE: 'secret_scope', SCHEDULES_KEY_SCOPE: SCOPE, AI_PRISM_TOKEN_KEYS: `k1:${V()}` }), keyStoreConfig({ SCHEDULES_KEY_STORE: 'secret_scope', SCHEDULES_KEY_SCOPE: SCOPE }))
})
