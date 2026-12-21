// The production wiring of POST /api/admin/schedules/rotate-key (sched-g-t6, sched-k-secret-scope): "Rotacionar chave agora" works for BOTH key backends. The old gate
// (`provider.kind !== 'uc'` -> uc_secrets_unavailable, "the env ring has nothing to rotate") is gone, because the env ring is gone.
//   node --test server/domains/schedules/rotateKeyAdmin.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { rotateKeyNow, resetRotateKeyAdmin } from './rotateKeyAdmin.ts'
import type { KeyRotation, KeyRotationOptions, TickResult } from './keyRotation.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const result = (over: Partial<TickResult> = {}): TickResult => ({ leader: true, created: 'k2', fenced: [], retired: [], expiredGrants: 0, primary: 'k2', error: null, ...over })
function fakeRotation(r: TickResult) {
  const seen: { options: KeyRotationOptions | null; rotated: number } = { options: null, rotated: 0 }
  const create = (o: KeyRotationOptions): KeyRotation => {
    seen.options = o
    return { tick: async () => r, rotateNow: async () => (seen.rotated++, r), start() {}, stop() {} }
  }
  return { seen, create }
}
const readCreatedAt = async () => 1_800_000_000_000

test('sched-k: the scope backend rotates now (it used to answer uc_secrets_unavailable): one rotateNow, configured on the scope, the other backend available to drain', async () => {
  resetRotateKeyAdmin()
  const f = fakeRotation(result())
  const out = await rotateKeyNow({ email: 'adm@test.invalid', token: null }, { env: { SCHEDULES_KEY_STORE: 'secret_scope', SCHEDULES_KEY_SCOPE: 'aiprism-ai-prism-schedule-keys' }, create: f.create, createdAt: readCreatedAt, invalidate: () => {} })
  assert.deepEqual(out, { primary: 'k2', createdAt: 1_800_000_000_000 })
  assert.equal(f.seen.rotated, 1)
  assert.deepEqual(f.seen.options!.configured, { backend: 'secret_scope', location: 'aiprism-ai-prism-schedule-keys' })
  assert.deepEqual(Object.keys(f.seen.options!.stores).sort(), ['secret_scope', 'uc'])
})

test('sched-k: the UC backend rotates now as before; fixed codes come back as errors (rotation_busy, rotation_failed, the store code), never a message', async () => {
  resetRotateKeyAdmin()
  const uc = fakeRotation(result())
  assert.deepEqual(await rotateKeyNow({ email: 'adm@test.invalid', token: null }, { env: { TOOLS_CATALOG: 'cat', TOOLS_SCHEMA: 'sch' }, create: uc.create, createdAt: readCreatedAt, invalidate: () => {} }), { primary: 'k2', createdAt: 1_800_000_000_000 })
  assert.deepEqual(uc.seen.options!.configured, { backend: 'uc', location: 'cat.sch' })
  const codeOf = async (r: TickResult) => {
    resetRotateKeyAdmin()
    return rotateKeyNow({ email: 'adm@test.invalid', token: null }, { env: {}, create: fakeRotation(r).create, createdAt: readCreatedAt, invalidate: () => {} }).then(() => 'ok', (e: Error & { code?: string }) => e.code)
  }
  assert.equal(await codeOf(result({ leader: false, primary: null })), 'rotation_busy')
  assert.equal(await codeOf(result({ primary: null })), 'rotation_failed')
  assert.equal(await codeOf(result({ error: 'key_store_exposed' })), 'key_store_exposed')
  assert.equal(await codeOf(result({ error: 'scope_forbidden' })), 'scope_forbidden')
})

test('sched-k: a key-store config the app cannot read is refused with a fixed code and nothing is rotated', async () => {
  resetRotateKeyAdmin()
  const f = fakeRotation(result())
  await assert.rejects(rotateKeyNow({ email: 'adm@test.invalid', token: null }, { env: { SCHEDULES_KEY_STORE: 'secret-scope' }, create: f.create, createdAt: readCreatedAt, invalidate: () => {} }), { code: 'key_store_misconfigured' })
  assert.equal(f.seen.rotated, 0)
})

test('sched-k: the kind gate and the env ring are gone from the wiring sources', () => {
  for (const f of ['rotateKeyAdmin.ts', 'keyRotationWiring.ts', 'sharedKeyProvider.ts']) {
    const src = fs.readFileSync(path.join(HERE, f), 'utf8').replace(/\/\/.*$/gm, '')
    assert.doesNotMatch(src, /kind\s*[!=]==?\s*'(uc|env)'|tokenKeysFromEnv|AI_PRISM_TOKEN_KEYS|ENV_KEY_STORE/, f)
  }
  const keys = fs.readFileSync(path.join(HERE, '..', '..', 'tokenKeyStore.ts'), 'utf8').replace(/\/\/.*$/gm, '')
  assert.doesNotMatch(keys, /tokenKeysFromEnv|AI_PRISM_TOKEN_KEYS|ENV_KEY_STORE/)
})
