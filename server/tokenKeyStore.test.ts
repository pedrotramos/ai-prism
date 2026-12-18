// Where the key ring comes from (sched-g-t1 + sched-k-secret-scope, design-schedules-jobs.md §15.15.4, §15.20.5): a COMPOSITE provider. The rows of schedule_token_keys name
// each key's backend and address (aip_token_key_refs); the provider reads every recorded key from the backend its row names (decrypt), and the highest LIVE key is the
// primary (encrypt). The configured backend decides where NEW keys go (the leader), not where old ones are read. A key that cannot be read costs only itself. The env ring
// AI_PRISM_TOKEN_KEYS is gone. The database stays the fence (every seal is re-checked in the writer's transaction): no clock, create_time or cache age matters for safety.
//   node --test server/tokenKeyStore.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { createFakeUcSecrets } from '../tests/helpers/ucSecretsFake.mjs'
import { createFakeSecretScopes } from '../tests/helpers/secretScopesFake.mjs'
import { KEY_CACHE_TTL_MS, createKeyRingProvider, createTokenKeyProvider } from './tokenKeyStore.ts'
import { createScopeKeyStore, createUcKeyStore, keySecretName, parseKeySecretName, scopeRef, ucRef } from './keyStores.ts'
import { buildTokenKeyRing, TokenKeysError } from './tokenKeys.ts'
import { openRefreshToken, sealRefreshToken } from './db/scheduleGrants.ts'
import type { KeyRefRow } from './tokenKeyStore.ts'

const MIN = 60_000
const T0 = new Date('2027-01-01T00:00:00Z')
const SCOPE = 'aiprism-ai-prism-schedule-keys'
const UCLOC = 'cat.sch'
const HASH = 'c'.repeat(64)
const b64 = () => randomBytes(32).toString('base64')
function clock(start = T0) {
  let t = start.getTime()
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) }
}
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'no error',
    (e: unknown) => (e instanceof TokenKeysError ? e.code : `other: ${String(e)}`)
  )

/** a deployment in a bottle: both fake stores, a mutable refs table (what aip_token_key_refs returns), a clock */
function world(o: { configured?: { backend: 'uc' | 'secret_scope'; location: string } } = {}) {
  const c = clock()
  const uc = createFakeUcSecrets({ now: c.now })
  const sc = createFakeSecretScopes({ now: c.now })
  const stores = { uc: createUcKeyStore(uc.api), secret_scope: createScopeKeyStore(sc.api, { principal: () => sc.principal }) }
  const rows: KeyRefRow[] = []
  let refsCalls = 0
  const refs = async () => (refsCalls++, rows.map((r) => ({ ...r })))
  const lines: string[] = []
  const log = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) }
  const configured = o.configured ?? { backend: 'uc' as const, location: UCLOC }
  const provider = () => createKeyRingProvider({ stores, configured, ucLocation: UCLOC, refs, now: c.now, log })
  /** a key in UC (ref null = a row from before 0057: the name is derived from the location) */
  const addUc = async (id: string, row: Partial<KeyRefRow> = {}, value = b64()) => {
    await uc.api.create('cat', 'sch', keySecretName(id), value, { comment: 'c', expireTime: new Date() })
    rows.push({ id, backend: 'uc', ref: ucRef(UCLOC, id), live: true, ...row })
    return value
  }
  /** a key in the scope (the scope is created by the store, as the leader would) */
  const addScope = async (id: string, nonce: string, row: Partial<KeyRefRow> = {}, value = b64()) => {
    await stores.secret_scope.prepare(SCOPE)
    const k = await stores.secret_scope.create(SCOPE, id, value, { comment: 'c', expireTime: new Date(), nonce })
    rows.push({ id, backend: 'secret_scope', ref: k.ref, live: true, ...row })
    return value
  }
  return { c, uc, sc, stores, rows, refs, refsCalls: () => refsCalls, lines, log, provider, addUc, addScope, configured }
}

test('key names: schedules_token_key_k<N>, and only that (other secrets of the schema are ignored)', () => {
  assert.equal(keySecretName('k7'), 'schedules_token_key_k7')
  assert.equal(parseKeySecretName('schedules_token_key_k7'), 'k7')
  for (const n of ['other_secret', 'schedules_token_key_k', 'schedules_token_key_k1000', 'schedules_token_key_k01', 'schedules_token_key_k1x', 'schedules_token_key_K1']) assert.equal(parseKeySecretName(n), null, n)
  assert.throws(() => keySecretName('x1'))
})

test('the ring holds every key a row names, from the backend the row names; the primary is the highest LIVE key; a retired key stays in the ring to decrypt', async () => {
  const w = world()
  const v1 = await w.addUc('k1', { live: false })
  await w.addUc('k2')
  const v3 = await w.addScope('k3', 'aaaaaaaaaaaa')
  const ring = await w.provider().ring()
  assert.deepEqual([...ring.ids()].sort(), ['k1', 'k2', 'k3'])
  assert.equal(ring.primaryId, 'k3')
  assert.equal(ring.get('k3')!.toString('base64'), v3)
  assert.equal(ring.get('k1')!.toString('base64'), v1)
  assert.equal(ring.canEncrypt, true)
  assert.equal(ring.fenced, true)
})

test('only the keys the rows name are read: the provider never lists a store and never reads a foreign secret', async () => {
  const w = world()
  await w.addUc('k1')
  await w.uc.api.create('cat', 'sch', 'unrelated_secret', 'not-a-key', { comment: 'c', expireTime: new Date() })
  await w.addScope('k2', 'bbbbbbbbbbbb')
  await w.sc.api.put(SCOPE, 'somebody-elses-key', Buffer.alloc(32, 3))
  await w.provider().ring()
  assert.equal(w.uc.count('list') + w.sc.count('list'), 0)
  assert.deepEqual(w.uc.names('get'), ['schedules_token_key_k1'])
  assert.deepEqual(w.sc.calls.filter((x) => x.op === 'get').map((x) => x.key), [`schedules_token_key_k2_bbbbbbbbbbbb`])
})

test('a row from before 0057 (no ref) is a UC key at the derived name in the configured UC location', async () => {
  const w = world()
  const v = await w.addUc('k1', { ref: null })
  assert.equal((await w.provider().ring()).get('k1')!.toString('base64'), v)
})

test('the configured backend decides where new keys GO, not where old ones are read: configured = secret_scope, the only key still in UC is read from UC', async () => {
  const w = world({ configured: { backend: 'secret_scope', location: SCOPE } })
  const v = await w.addUc('k1')
  const ring = await w.provider().ring()
  assert.equal(ring.primaryId, 'k1')
  assert.equal(ring.get('k1')!.toString('base64'), v)
  assert.equal(w.provider().status().draining, 0, 'nothing loaded yet in a fresh provider')
})

test('status: backend, location, reason, how many keys still sit outside the configured location (draining), and no key bytes', async () => {
  const w = world({ configured: { backend: 'secret_scope', location: SCOPE } })
  const v1 = await w.addUc('k1')
  const v2 = await w.addScope('k2', 'cccccccccccc')
  const p = createKeyRingProvider({ stores: w.stores, configured: w.configured, ucLocation: UCLOC, refs: w.refs, now: w.c.now, log: w.log, reason: 'privilege_model_1_0' })
  await p.ring()
  const st = p.status()
  assert.deepEqual([st.backend, st.location, st.reason, st.draining], ['secret_scope', SCOPE, 'privilege_model_1_0', 1])
  assert.deepEqual([st.warnings, st.unreadable, st.exposedPrincipals], [[], [], []])
  const s = JSON.stringify(st)
  for (const secret of [v1, v2]) assert.equal(s.includes(secret), false)
})

test('10-minute cache: no store call and no database read inside the window, one refs read and one get per key after it', async () => {
  const w = world()
  await w.addUc('k1')
  await w.addUc('k2')
  const p = w.provider()
  await p.ring()
  assert.equal(KEY_CACHE_TTL_MS, 10 * MIN)
  assert.deepEqual([w.refsCalls(), w.uc.count('get')], [1, 2])
  w.c.advance(KEY_CACHE_TTL_MS - 1)
  await p.ring()
  await p.ring()
  assert.deepEqual([w.refsCalls(), w.uc.count('get')], [1, 2])
  w.c.advance(2)
  await p.ring()
  assert.deepEqual([w.refsCalls(), w.uc.count('get')], [2, 4])
})

test('a key recorded later is picked up at the next refresh with no restart; fresh:true reloads inside the window and shares ONE load between callers', async () => {
  const w = world()
  await w.addUc('k1')
  const p = w.provider()
  assert.deepEqual([...(await p.ring()).ids()], ['k1'])
  await w.addScope('k2', 'dddddddddddd')
  assert.deepEqual([...(await p.ring()).ids()], ['k1'], 'inside the window the cached ring serves')
  const before = w.refsCalls()
  const [a, b, c] = await Promise.all([p.ring({ fresh: true }), p.ring({ fresh: true }), p.ring({ fresh: true })])
  assert.equal(w.refsCalls(), before + 1)
  assert.deepEqual([a.primaryId, b.primaryId, c.primaryId], ['k2', 'k2', 'k2'])
  await w.addUc('k3')
  w.c.advance(KEY_CACHE_TTL_MS + 1)
  assert.equal((await p.ring()).primaryId, 'k3')
})

test('a retired row is never the primary, and no live row at all (the leader has not recorded k1 yet) is a decrypt-only ring', async () => {
  const w = world()
  await w.addUc('k1', { live: false })
  const ring = await w.provider().ring()
  assert.equal(ring.canEncrypt, false)
  assert.ok(ring.get('k1'))
  assert.throws(() => ring.primary, { code: 'key_unavailable' })
})

test('create_time and clocks are not inputs: the primary is the highest live row, whatever the stores say about time', async () => {
  const w = world()
  await w.addUc('k1')
  await w.addUc('k2')
  w.c.advance(5 * 24 * 60 * MIN)
  assert.equal((await w.provider().ring()).primaryId, 'k2')
})

test('stale while error: a failed refresh serves the cached ring DECRYPT-ONLY (never encrypts); the next good read restores it; a first load that fails is key_unavailable', async () => {
  const w = world()
  await w.addUc('k1')
  const p = w.provider()
  const live = await p.ring()
  assert.equal(live.canEncrypt, true)
  w.c.advance(KEY_CACHE_TTL_MS + 1)
  w.uc.failOn('get', 'uc_unavailable', 1)
  const stale = await p.ring()
  assert.equal(stale.canEncrypt, false)
  assert.deepEqual(stale.get('k1'), live.get('k1'))
  assert.throws(() => stale.primary, { code: 'key_unavailable' })
  w.c.advance(61_000)
  assert.equal((await p.ring()).canEncrypt, true)
  const fresh = world()
  await fresh.addUc('k1')
  fresh.uc.failOn('get', 'uc_unavailable', 1)
  assert.equal(await code(fresh.provider().ring()), 'key_unavailable')
})

test('a failed refs read (the database) is a failed refresh too: transient key_unavailable on a first load, decrypt-only from the cache', async () => {
  const w = world()
  await w.addUc('k1')
  let down = true
  const p = createKeyRingProvider({ stores: w.stores, configured: w.configured, ucLocation: UCLOC, refs: async () => (down ? Promise.reject(new Error('db down')) : w.refs()), now: w.c.now, log: w.log })
  assert.equal(await code(p.ring()), 'key_unavailable')
  down = false
  assert.equal((await p.ring()).canEncrypt, true)
  down = true
  w.c.advance(KEY_CACHE_TTL_MS + 1)
  assert.equal((await p.ring()).canEncrypt, false)
})

test('the PRIMARY key cannot be read: the ring fails (transient key_unavailable when the store is unreachable; the admin reason when the app is not allowed or the value is not a key)', async () => {
  const w1 = world()
  await w1.addUc('k1')
  w1.uc.failOn('get', 'uc_forbidden')
  assert.equal(await code(w1.provider().ring()), 'uc_secrets_unavailable')
  const w2 = world({ configured: { backend: 'secret_scope', location: SCOPE } })
  await w2.addScope('k1', 'eeeeeeeeeeee')
  w2.sc.failOn('get', 'scope_forbidden')
  assert.equal(await code(w2.provider().ring()), 'key_store_unavailable')
  const w3 = world({ configured: { backend: 'secret_scope', location: SCOPE } })
  await w3.addScope('k1', 'ffffffffffff')
  w3.sc.failOn('get', 'scope_unavailable')
  assert.equal(await code(w3.provider().ring()), 'key_unavailable')
  const w4 = world()
  await w4.addUc('k1', {}, 'not-base64-of-32-bytes-LEAK-MARKER')
  await assert.rejects(w4.provider().ring(), (e: Error & { code?: string }) => {
    assert.equal(e.code, 'uc_secrets_unavailable')
    assert.equal(`${e.message}${e.stack}`.includes('LEAK-MARKER'), false)
    return true
  })
})

test('an unreadable OLD ref costs only its own key: the ring loads, the key is in `unreadable`, its grants get key_unavailable (transient) instead of "undecryptable", and the card is warned old_key_unreadable', async () => {
  const w = world({ configured: { backend: 'secret_scope', location: SCOPE } })
  await w.addUc('k1', { live: false })
  const v2 = await w.addScope('k2', '111111111111')
  const p = w.provider()
  w.uc.failOn('get', 'uc_unavailable', 1) // the OLD key's backend is the one that fails
  const ring = await p.ring()
  assert.equal(ring.primaryId, 'k2')
  assert.equal(ring.canEncrypt, true, 'the primary is fine, so sealing goes on')
  assert.equal(ring.get('k1'), undefined)
  assert.deepEqual([...ring.unreadable], ['k1'])
  assert.equal(ring.get('k2')!.toString('base64'), v2)
  assert.deepEqual(p.status().warnings, ['old_key_unreadable'])
  assert.deepEqual(p.status().unreadable, ['k1'])
  // a grant sealed with k1: transient, not "the key is wrong"
  const sealedWithK1 = sealRefreshToken(buildTokenKeyRing([{ id: 'k1', key: randomBytes(32) }], 'k1'), 'ana@test.invalid', HASH, 'refresh-1')
  assert.throws(() => openRefreshToken(ring, 'k1', 'ana@test.invalid', HASH, sealedWithK1.envelope), { code: 'key_unavailable' })
  // a key id the ring never heard of is still the generic undecryptable failure
  assert.throws(() => openRefreshToken(ring, 'k9', 'ana@test.invalid', HASH, sealedWithK1.envelope), /token decrypt failed/)
  assert.deepEqual([...ring.decryptOnly().unreadable], ['k1'])
})

test('an old key that is simply gone from the store: silent when its row is retired (deleted after the drain), unreadable when its row is still live', async () => {
  const w = world()
  await w.addUc('k1', { live: false })
  await w.addUc('k2')
  await w.uc.api.remove('cat', 'sch', keySecretName('k1')) // the leader deleted it after the drain
  const p = w.provider()
  const ring = await p.ring()
  assert.deepEqual([[...ring.unreadable], p.status().warnings], [[], []])
  const w2 = world()
  await w2.addUc('k1')
  await w2.addUc('k2')
  await w2.uc.api.remove('cat', 'sch', keySecretName('k1')) // a LIVE key vanished
  const p2 = w2.provider()
  const ring2 = await p2.ring()
  assert.deepEqual([[...ring2.unreadable], p2.status().warnings], [['k1'], ['old_key_unreadable']])
})

test('a retired key whose secret is gone is read once and then left alone: the ring never re-reads a drained key every refresh', async () => {
  const w = world()
  await w.addUc('k1', { live: false })
  await w.addUc('k2')
  await w.uc.api.remove('cat', 'sch', keySecretName('k1'))
  const p = w.provider()
  await p.ring()
  const first = w.uc.names('get').filter((n) => n === keySecretName('k1')).length
  assert.equal(first, 1)
  w.c.advance(KEY_CACHE_TTL_MS + 1)
  await p.ring()
  assert.equal(w.uc.names('get').filter((n) => n === keySecretName('k1')).length, 1, 'not read again')
  assert.equal(w.uc.names('get').filter((n) => n === keySecretName('k2')).length, 2, 'the live key is read at every refresh')
})

test('an exposed scope (an extra ACL entry, or a squatted name) is key_store_exposed: the ring keeps DECRYPTING, it does not encrypt, and the extra principals are shown', async () => {
  const w = world({ configured: { backend: 'secret_scope', location: SCOPE } })
  const v = await w.addScope('k1', '222222222222')
  w.sc.addAcl(SCOPE, 'users', 'READ')
  w.sc.reset() // only what the provider does from here counts
  const p = w.provider()
  const ring = await p.ring()
  assert.equal(ring.get('k1')!.toString('base64'), v, 'stored grants survive')
  assert.equal(ring.canEncrypt, false)
  assert.throws(() => ring.primary, { code: 'key_unavailable' })
  assert.deepEqual([p.status().warnings, p.status().exposedPrincipals], [['key_store_exposed'], ['users']])
  assert.equal(w.sc.ops().some((o) => /^put|^remove|^createScope|^deleteScope/.test(o)), false, 'nothing was written, and no ACL was touched')
  // the admin removes the ACL once: the next refresh clears it
  w.sc.scopes.get(SCOPE)!.acls = [{ principal: w.sc.principal, permission: 'MANAGE' }]
  w.c.advance(KEY_CACHE_TTL_MS + 1)
  assert.equal((await p.ring()).canEncrypt, true)
  assert.deepEqual(p.status().warnings, [])
})

test('the ACL that matters is the primary key’s: an exposed OLD scope does not stop sealing under a primary in UC', async () => {
  const w = world()
  await w.addScope('k1', '333333333333', { live: false })
  w.sc.addAcl(SCOPE, 'users', 'READ')
  await w.addUc('k2')
  const ring = await w.provider().ring()
  assert.equal(ring.primaryId, 'k2')
  assert.equal(ring.canEncrypt, true)
})

test('a failed ACL read of the primary’s scope is a failed refresh (decrypt-only), never "assume it is fine"', async () => {
  const w = world({ configured: { backend: 'secret_scope', location: SCOPE } })
  await w.addScope('k1', '444444444444')
  const p = w.provider()
  assert.equal((await p.ring()).canEncrypt, true)
  w.c.advance(KEY_CACHE_TTL_MS + 1)
  w.sc.failOn('listAcls', 'scope_unavailable', 1)
  assert.equal((await p.ring()).canEncrypt, false)
})

test('invalidate() ends the window: the next call reloads', async () => {
  const w = world()
  await w.addUc('k1')
  const p = w.provider()
  await p.ring()
  p.invalidate()
  await p.ring()
  assert.equal(w.refsCalls(), 2)
})

test('the production provider takes its backend from the deploy config and ignores AI_PRISM_TOKEN_KEYS; a config it cannot read fails closed', async () => {
  const w = world({ configured: { backend: 'secret_scope', location: SCOPE } })
  await w.addScope('k1', '555555555555')
  const env = { SCHEDULES_KEY_STORE: 'secret_scope', SCHEDULES_KEY_SCOPE: SCOPE, AI_PRISM_TOKEN_KEYS: `k9:${b64()}` }
  const p = createTokenKeyProvider({ env, stores: w.stores, refs: w.refs, now: w.c.now, log: w.log })
  const ring = await p.ring()
  assert.deepEqual([...ring.ids()], ['k1'], 'the env ring contributed nothing')
  assert.equal('kind' in p, false, 'there is no "env" kind any more')
  const bad = createTokenKeyProvider({ env: { SCHEDULES_KEY_STORE: 'secret-scope' }, stores: w.stores, refs: w.refs, now: w.c.now, log: w.log })
  assert.equal(await code(bad.ring()), 'key_store_unavailable')
  const missing = createTokenKeyProvider({ env: { SCHEDULES_KEY_STORE: 'secret_scope' }, stores: w.stores, refs: w.refs, now: w.c.now, log: w.log })
  assert.equal(await code(missing.ring()), 'key_store_unavailable')
})

test('no key material in the logs, stdio or status around loads, failures and refreshes (both clients)', async () => {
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
  const raw1 = randomBytes(32)
  const raw2 = randomBytes(32)
  const secrets = [raw1, raw2].flatMap((r) => [r.toString('base64'), r.toString('hex'), r.toString('base64url')])
  let lines: string[] = []
  let statusJson = ''
  try {
    const w = world({ configured: { backend: 'secret_scope', location: SCOPE } })
    await w.addUc('k1', { live: false }, raw1.toString('base64'))
    await w.addScope('k2', '666666666666', {}, raw2.toString('base64'))
    const p = w.provider()
    await p.ring()
    w.c.advance(KEY_CACHE_TTL_MS + 1)
    w.uc.failOn('get', 'uc_unavailable', 1)
    w.sc.failOn('get', 'scope_unavailable', 1)
    await code(p.ring())
    w.sc.addAcl(SCOPE, 'users', 'READ')
    w.c.advance(KEY_CACHE_TTL_MS + 1)
    await p.ring()
    lines = w.lines
    statusJson = JSON.stringify(p.status())
  } finally {
    process.stdout.write = ow
    process.stderr.write = ew
    for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) (console as unknown as Record<string, unknown>)[m] = orig[m]
  }
  const all = [...seen, ...lines, statusJson].join('\n')
  for (const s of secrets) assert.equal(all.includes(s), false)
  assert.ok(lines.length > 0, 'it does log, with codes and ids')
})

test('refs are addresses, not secrets, but a scope ref never reaches a log line either', async () => {
  const w = world({ configured: { backend: 'secret_scope', location: SCOPE } })
  await w.addScope('k1', '777777777777')
  w.sc.failOn('get', 'scope_unavailable', 1)
  const p = w.provider()
  await code(p.ring())
  const all = w.lines.join('\n')
  assert.equal(all.includes('777777777777'), false)
  assert.equal(all.includes(scopeRef(SCOPE, 'k1', '777777777777')), false)
})
