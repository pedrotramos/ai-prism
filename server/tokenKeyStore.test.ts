// Where the key ring comes from (sched-g-t1, design-schedules-jobs.md §15.15.4): UC secrets through the app SP, held in memory for 10 minutes, a new key
// picked up with no restart; the env ring (AI_PRISM_TOKEN_KEYS) only behind SCHEDULES_KEY_STORE=secret_scope (D-7 b). A fake UC API stands in for the workspace.
//   node --test server/tokenKeyStore.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { createFakeUcSecrets } from '../tests/helpers/ucSecretsFake.mjs'
import { KEY_CACHE_TTL_MS, createTokenKeyProvider, createUcTokenKeyProvider, keySecretName, parseKeySecretName } from './tokenKeyStore.ts'
import { buildTokenKeyRing, TokenKeysError } from './tokenKeys.ts'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const b64 = () => randomBytes(32).toString('base64')
const T0 = new Date('2027-01-01T00:00:00Z')
function clock(start = T0) {
  let t = start.getTime()
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms), set: (d: Date) => void (t = d.getTime()) }
}
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'no error',
    (e: unknown) => (e instanceof TokenKeysError ? e.code : `other: ${String(e)}`)
  )

test('secret names: schedules_token_key_k<N>, and only that (other secrets of the schema are ignored)', () => {
  assert.equal(keySecretName('k7'), 'schedules_token_key_k7')
  assert.equal(parseKeySecretName('schedules_token_key_k7'), 'k7')
  assert.equal(parseKeySecretName('schedules_token_key_k0'), 'k0')
  assert.equal(parseKeySecretName('schedules_token_key_k999'), 'k999')
  for (const n of ['other_secret', 'schedules_token_key_k', 'schedules_token_key_kX', 'schedules_token_key_k1000', 'schedules_token_key_k01', 'xschedules_token_key_k1', 'schedules_token_key_k1x', 'schedules_token_key_K1']) {
    assert.equal(parseKeySecretName(n), null, n)
  }
  assert.throws(() => keySecretName('x1'))
})

const live = (...ids: string[]) => async () => new Set(ids) as ReadonlySet<string>

test('the ring holds every key of the schema; the primary is the highest key whose DB row is live (r4: no clock decides it)', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({
    now: c.now,
    initial: [
      { name: 'schedules_token_key_k1', value: b64(), createdAt: new Date(T0.getTime() - 30 * DAY) },
      { name: 'schedules_token_key_k2', value: b64(), createdAt: new Date(T0.getTime() - 5 * MIN) },
      { name: 'unrelated_secret', value: 'not-a-key', createdAt: new Date(T0.getTime() - 30 * DAY) }
    ]
  })
  let rows = ['k1'] // k2 is in UC, its row is not there yet: it decrypts, it does not encrypt
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now, live: async () => new Set(rows) })
  const ring = await p.ring()
  assert.deepEqual([...ring.ids()].sort(), ['k1', 'k2'])
  assert.equal(ring.primaryId, 'k1')
  assert.equal(fake.names('get').includes('unrelated_secret'), false, 'a foreign secret is never read')
  rows = ['k1', 'k2']
  assert.equal((await p.ring()).primaryId, 'k1', 'inside the window the cached ring serves')
  assert.equal((await p.ring({ fresh: true })).primaryId, 'k2', 'fresh: reload now; the row exists, so k2 is the primary at once (no adoption delay)')
})

test('a retired row is never the primary, whatever is in UC; the key stays in the ring to decrypt', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64() }, { name: 'schedules_token_key_k2', value: b64() }] })
  const ring = await createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now, live: live('k2') }).ring()
  assert.equal(ring.primaryId, 'k2')
  assert.ok(ring.get('k1'))
})

test('no live row at all (the leader has not recorded k1 yet): a decrypt-only ring, sealing is key_unavailable', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64() }] })
  const ring = await createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now, live: live() }).ring()
  assert.equal(ring.canEncrypt, false)
  assert.ok(ring.get('k1'))
  assert.throws(() => ring.primary, { code: 'key_unavailable' })
})

test('a failed liveness read is a failed refresh: decrypt-only from the cache, key_unavailable on a first load', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64() }] })
  let fail = true
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now, live: async () => (fail ? Promise.reject(new Error('db down')) : new Set(['k1'])) })
  assert.equal(await code(p.ring()), 'key_unavailable')
  fail = false
  assert.equal((await p.ring()).canEncrypt, true)
  fail = true
  c.advance(KEY_CACHE_TTL_MS + 1)
  assert.equal((await p.ring()).canEncrypt, false)
})

test('create_time is not an input: absent, future, non-finite or old, the primary is the same (r3/r4 timestamp cases)', async () => {
  for (const createdAt of [null, new Date(T0.getTime() + 3 * DAY), new Date(Number.NaN), new Date(T0.getTime() - 400 * DAY), new Date(T0.getTime() + 61_000)]) {
    const c = clock()
    const fake = createFakeUcSecrets({
      now: c.now,
      initial: [{ name: 'schedules_token_key_k1', value: b64(), createdAt: new Date(T0.getTime() - 100 * DAY) }, { name: 'schedules_token_key_k2', value: b64(), createdAt }]
    })
    const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now, live: live('k1', 'k2') })
    assert.equal((await p.ring()).primaryId, 'k2', String(createdAt))
    c.advance(5 * DAY)
    assert.equal((await p.ring()).primaryId, 'k2', `${String(createdAt)}: and it does not revert as time passes`)
  }
})

test('a UC provider ring is fenced (every seal is checked against the DB row); the env ring is not', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64() }] })
  const ring = await createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now, live: live('k1') }).ring()
  assert.equal(ring.fenced, true)
  assert.equal(ring.decryptOnly().fenced, true)
  const envRing = await createTokenKeyProvider({ env: { SCHEDULES_KEY_STORE: 'secret_scope', AI_PRISM_TOKEN_KEYS: `k1:${b64()}` } }).ring()
  assert.equal(envRing.fenced, false)
})

test('ring({ fresh: true }) reloads inside the window and shares one load between callers', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64() }] })
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now, live: live('k1') })
  await p.ring()
  const before = fake.count('list')
  await Promise.all([p.ring({ fresh: true }), p.ring({ fresh: true }), p.ring({ fresh: true })])
  assert.equal(fake.count('list'), before + 1)
})
test('a single fresh key is the primary (the bootstrap has nothing older to use)', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64(), createdAt: c.now() }] })
  const ring = await createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now }).ring()
  assert.equal(ring.primaryId, 'k1')
})

test('10-minute cache: no UC call inside the window, one list + one get per key after it', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64(), createdAt: new Date(T0.getTime() - DAY) }] })
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  await p.ring()
  assert.equal(KEY_CACHE_TTL_MS, 10 * MIN)
  assert.deepEqual([fake.count('list'), fake.count('get')], [1, 1])
  c.advance(KEY_CACHE_TTL_MS - 1)
  await p.ring()
  await p.ring()
  assert.deepEqual([fake.count('list'), fake.count('get')], [1, 1])
  c.advance(2)
  await p.ring()
  assert.deepEqual([fake.count('list'), fake.count('get')], [2, 2])
})

test('a key added later is picked up at the next refresh with no restart', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64(), createdAt: new Date(T0.getTime() - 100 * DAY) }] })
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  assert.deepEqual([...(await p.ring()).ids()], ['k1'])
  await fake.api.create('cat', 'sch', 'schedules_token_key_k2', b64(), { comment: 'c', expireTime: new Date() })
  c.advance(KEY_CACHE_TTL_MS + 1)
  const ring = await p.ring()
  assert.deepEqual([...ring.ids()].sort(), ['k1', 'k2'])
  assert.equal(ring.primaryId, 'k2')
})

test('concurrent callers share one load', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64(), createdAt: new Date(T0.getTime() - DAY) }] })
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  await Promise.all(Array.from({ length: 8 }, () => p.ring()))
  assert.equal(fake.count('list'), 1)
})

test('a key id the cache does not know forces one reload even inside the window (a replica that has not adopted the newest key)', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64(), createdAt: new Date(T0.getTime() - 100 * DAY) }] })
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  await p.ring()
  await fake.api.create('cat', 'sch', 'schedules_token_key_k2', b64(), { comment: 'c', expireTime: new Date() })
  assert.equal((await p.ring()).get('k2'), undefined, 'inside the window the new key is not there yet')
  const ring = await p.ring({ needId: 'k2' })
  assert.ok(ring.get('k2'))
  const lists = fake.count('list')
  const again = await p.ring({ needId: 'k9' }) // an id that does not exist: one reload, then the caller decides (the row is undecryptable)
  assert.equal(again.get('k9'), undefined)
  assert.equal(fake.count('list'), lists + 1)
})

test('stale while error: when a refresh fails the last ring keeps serving; a first load that fails is key_unavailable', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64(), createdAt: new Date(T0.getTime() - DAY) }] })
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  fake.failOn('list', 'uc_unavailable', 1)
  assert.equal(await code(p.ring()), 'key_unavailable', 'no ring cached and UC unreachable: transient, never the user’s fault')
  const first = await p.ring()
  c.advance(KEY_CACHE_TTL_MS + 1)
  fake.failOn('list', 'uc_unavailable', 1)
  const during = await p.ring()
  assert.equal(during.primaryId, first.primaryId, 'the cached ring serves through the outage')
})

test('UC secrets unavailable for the app (forbidden, no schema, a malformed value) is uc_secrets_unavailable, and the message carries no value', async () => {
  const c = clock()
  for (const make of [
    () => {
      const f = createFakeUcSecrets({ now: c.now })
      f.failOn('list', 'uc_forbidden')
      return f
    },
    () => {
      const f = createFakeUcSecrets({ now: c.now })
      f.failOn('list', 'uc_not_found')
      return f
    },
    () => createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: 'not-base64-of-32-bytes-LEAK-MARKER', createdAt: T0 }] })
  ]) {
    const p = createUcTokenKeyProvider({ api: make().api, catalog: 'cat', schema: 'sch', now: c.now })
    await assert.rejects(p.ring(), (e: Error & { code?: string }) => {
      assert.equal(e.code, 'uc_secrets_unavailable')
      assert.equal(`${e.message}${e.stack}`.includes('LEAK-MARKER'), false)
      return true
    })
  }
})

test('an empty schema is key_unavailable (the rotation leader creates k1; the schedule is retried, not paused)', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now })
  assert.equal(await code(createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now }).ring()), 'key_unavailable')
})

test('invalidate() drops the cache: the next call reloads', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64(), createdAt: new Date(T0.getTime() - DAY) }] })
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  await p.ring()
  p.invalidate()
  await p.ring()
  assert.equal(fake.count('list'), 2)
})

test('the env ring is used ONLY behind SCHEDULES_KEY_STORE=secret_scope; AI_PRISM_TOKEN_KEYS alone is ignored and UC is used', async () => {
  const k = b64()
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k5', value: b64(), createdAt: new Date(T0.getTime() - DAY) }] })
  const base = { api: fake.api, catalog: 'cat', schema: 'sch', now: c.now, live: live('k5') }
  for (const flag of [undefined, '', 'env', 'true', 'SECRET_SCOPE', 'secret_scope ', 'uc']) {
    const p = createTokenKeyProvider({ ...base, env: { AI_PRISM_TOKEN_KEYS: `k1:${k}`, ...(flag === undefined ? {} : { SCHEDULES_KEY_STORE: flag }) } })
    assert.equal(p.kind, 'uc', String(flag))
    assert.equal((await p.ring()).primaryId, 'k5', String(flag))
  }
  const before = fake.calls.length
  const envp = createTokenKeyProvider({ ...base, env: { SCHEDULES_KEY_STORE: 'secret_scope', AI_PRISM_TOKEN_KEYS: `k1:${k}` } })
  assert.equal(envp.kind, 'env')
  assert.equal((await envp.ring()).primaryId, 'k1')
  assert.equal(fake.calls.length, before, 'the env ring makes no UC call')
  assert.equal(await code(createTokenKeyProvider({ ...base, env: { SCHEDULES_KEY_STORE: 'secret_scope' } }).ring()), 'token_keys_unset')
})

test('no key material in the logs or stdio around loads, failures and refreshes', async () => {
  const seen: string[] = []
  const orig: Record<string, unknown> = {}
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    orig[m] = console[m]
    console[m] = (...a: unknown[]) => void seen.push(a.map(String).join(' '))
  }
  const ow = process.stdout.write
  const ew = process.stderr.write
  process.stdout.write = ((s: unknown) => (seen.push(String(s)), true)) as typeof process.stdout.write
  process.stderr.write = ((s: unknown) => (seen.push(String(s)), true)) as typeof process.stderr.write
  const raw = randomBytes(32)
  const value = raw.toString('base64')
  try {
    const c = clock()
    const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value, createdAt: new Date(T0.getTime() - DAY) }] })
    const lines: string[] = []
    const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now, log: { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) } })
    await p.ring()
    c.advance(KEY_CACHE_TTL_MS + 1)
    fake.failOn('list', 'uc_unavailable', 1)
    await p.ring()
    seen.push(...lines)
  } finally {
    process.stdout.write = ow
    process.stderr.write = ew
    for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) (console as unknown as Record<string, unknown>)[m] = orig[m]
  }
  const all = seen.join('\n')
  for (const s of [value, raw.toString('hex'), raw.toString('base64url')]) assert.equal(all.includes(s), false)
})

// ---- QA r2 blocker 2: a stale ring decrypts, it never encrypts -------------------------------------------------------------------------------------------------

test('r2/2 after a failed refresh the cached ring is DECRYPT-ONLY: a key the latest successful read no longer vouches for never seals a new row', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64(), createdAt: new Date(T0.getTime() - DAY) }] })
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  const live = await p.ring()
  assert.equal(live.canEncrypt, true)
  assert.ok(live.primary)
  c.advance(KEY_CACHE_TTL_MS + 1)
  fake.failOn('list', 'uc_unavailable', 1)
  const stale = await p.ring()
  assert.equal(stale.canEncrypt, false, 'served from the cache while UC is unreachable')
  assert.deepEqual(stale.get('k1'), live.get('k1'), 'decrypting still works through the outage')
  assert.throws(() => stale.primary, { code: 'key_unavailable' })
  c.advance(61_000)
  const back = await p.ring()
  assert.equal(back.canEncrypt, true, 'the next successful read restores encryption')
})

test('r2/2 a failed forced reload (needId) and an invalidate() followed by an outage are also decrypt-only', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({ now: c.now, initial: [{ name: 'schedules_token_key_k1', value: b64(), createdAt: new Date(T0.getTime() - DAY) }] })
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  await p.ring()
  fake.failOn('list', 'uc_unavailable', 1)
  const viaNeed = await p.ring({ needId: 'k9' })
  assert.equal(viaNeed.canEncrypt, false)
  c.advance(61_000)
  assert.equal((await p.ring()).canEncrypt, true)
  p.invalidate()
  fake.failOn('list', 'uc_forbidden', 1)
  assert.equal((await p.ring()).canEncrypt, false)
})

test('r2/2 a key retired in UC while the cache is stale is gone from the next successful ring (it can never be the primary again)', async () => {
  const c = clock()
  const fake = createFakeUcSecrets({
    now: c.now,
    initial: [
      { name: 'schedules_token_key_k1', value: b64(), createdAt: new Date(T0.getTime() - 200 * DAY) },
      { name: 'schedules_token_key_k2', value: b64(), createdAt: new Date(T0.getTime() - 100 * DAY) }
    ]
  })
  const p = createUcTokenKeyProvider({ api: fake.api, catalog: 'cat', schema: 'sch', now: c.now })
  assert.equal((await p.ring()).primaryId, 'k2')
  await fake.api.remove('cat', 'sch', 'schedules_token_key_k1')
  c.advance(KEY_CACHE_TTL_MS + 1)
  const ring = await p.ring()
  assert.equal(ring.get('k1'), undefined)
  assert.equal(ring.canEncrypt, true)
})

test('r2/2 the env ring and a built ring encrypt by default; decryptOnly() is a view that cannot encrypt', () => {
  const a = randomBytes(32)
  const ring = buildTokenKeyRing([{ id: 'k1', key: a }], 'k1')
  assert.equal(ring.canEncrypt, true)
  const d = ring.decryptOnly()
  assert.equal(d.canEncrypt, false)
  assert.deepEqual(d.get('k1'), a)
  assert.equal(d.decryptOnly().canEncrypt, false)
  assert.throws(() => d.primary, { code: 'key_unavailable' })
  assert.equal(ring.canEncrypt, true, 'the original ring is not changed')
})
