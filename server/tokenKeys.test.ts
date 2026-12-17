// The key ring value object (sched-g-t1, design-schedules-jobs.md §15.4, §15.6; sched-k-secret-scope): `buildTokenKeyRing` is what the key stores build. `parseTokenKeys`
// (`k1:<base64 32 bytes>,k0:<...>`) survives only as a test fixture parser: NOTHING in production reads AI_PRISM_TOKEN_KEYS any more (design §15.20.4).
//   node --test server/tokenKeys.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import * as tokenKeys from './tokenKeys.ts'
import { buildTokenKeyRing, parseTokenKeys, TokenKeysError } from './tokenKeys.ts'

const k = () => randomBytes(32)
const b64 = (b: Buffer) => b.toString('base64')

test('the first key is the primary (it encrypts) and every key is in the ring (all decrypt)', () => {
  const k1 = k()
  const k0 = k()
  const ring = parseTokenKeys(`k1:${b64(k1)},k0:${b64(k0)}`)
  assert.equal(ring.primaryId, 'k1')
  assert.deepEqual(ring.primary, k1)
  assert.deepEqual([...ring.ids()], ['k1', 'k0'])
  assert.deepEqual(ring.get('k0'), k0)
  assert.equal(ring.get('k9'), undefined)
})

test('whitespace around entries is tolerated and a single key is a ring of one', () => {
  const a = k()
  const ring = parseTokenKeys(`  k3:${b64(a)}  `)
  assert.equal(ring.primaryId, 'k3')
  assert.deepEqual([...ring.ids()], ['k3'])
})

test('unset or blank is refused with a stable code', () => {
  for (const v of [undefined, '', '   ']) assert.throws(() => parseTokenKeys(v), { code: 'token_keys_unset' })
})

test('malformed rings are refused and the message never carries any of the input', () => {
  const good = b64(k())
  const bad: string[] = [
    `k1:${b64(randomBytes(16))}`, // 16 bytes
    `k1:${b64(randomBytes(33))}`, // 33 bytes
    `k1:not base64!`,
    `k1:`,
    `k1`,
    `:${good}`,
    `K1:${good}`, // ids are lowercase k + 1..3 digits
    `kk1:${good}`,
    `k1234:${good}`,
    `k1:${good},k1:${b64(k())}`, // duplicate id
    `k1:${good},`, // empty entry
    `k1:${good},,k0:${good}`,
    `k1:${good}:extra`,
    `k1:${good.replace(/=+$/, '')}x`
  ]
  for (const v of bad) {
    assert.throws(
      () => parseTokenKeys(v),
      (e: Error & { code?: string }) => {
        assert.equal(e.code, 'token_keys_malformed', v)
        assert.equal(e.message.includes(good), false, 'the message never echoes key material')
        if (v.length > 30) assert.equal(e.message.includes(v), false, 'nor the input (the short ones are substrings of the format hint)')
        return true
      }
    )
  }
})

test('the same key under two ids is refused (a rotation that kept the old id by mistake would hide it)', () => {
  const a = b64(k())
  assert.throws(() => parseTokenKeys(`k1:${a},k0:${a}`), { code: 'token_keys_malformed' })
})

test('buildTokenKeyRing: the ring a key store builds, with the primary it chooses (not always the first), copies out, and the same checks', () => {
  const a = k()
  const b = k()
  const ring = buildTokenKeyRing([{ id: 'k2', key: b }, { id: 'k1', key: a }], 'k1')
  assert.equal(ring.primaryId, 'k1')
  assert.deepEqual(ring.primary, a)
  assert.deepEqual([...ring.ids()].sort(), ['k1', 'k2'])
  ring.primary.fill(0)
  assert.deepEqual(ring.primary, a, 'a caller cannot change the ring through what it gets back')
  assert.throws(() => buildTokenKeyRing([{ id: 'k1', key: a }], 'k9'), { code: 'token_keys_malformed' })
  assert.throws(() => buildTokenKeyRing([], 'k1'), { code: 'token_keys_malformed' })
  assert.throws(() => buildTokenKeyRing([{ id: 'k1', key: randomBytes(16) }], 'k1'), { code: 'token_keys_malformed' })
  assert.throws(() => buildTokenKeyRing([{ id: 'k1', key: a }, { id: 'k1', key: b }], 'k1'), { code: 'token_keys_malformed' })
})

test('the key store codes exist: key_unavailable (transient) and uc_secrets_unavailable', () => {
  for (const code of ['key_unavailable', 'uc_secrets_unavailable'] as const) {
    const e = new TokenKeysError(code, 'x')
    assert.equal(e.code, code)
    assert.ok(e instanceof Error)
  }
})

test('r4 buildTokenKeyRing: fenced is an explicit property (default false); decryptOnly keeps it', () => {
  const a = k()
  assert.equal(buildTokenKeyRing([{ id: 'k1', key: a }], 'k1').fenced, false)
  const f = buildTokenKeyRing([{ id: 'k1', key: a }], 'k1', { fenced: true })
  assert.equal(f.fenced, true)
  assert.equal(f.decryptOnly().fenced, true)
  assert.equal(parseTokenKeys(`k1:${b64(a)}`).fenced, false, 'the env ring has no database rows to fence on')
})

test('sched-k: the env ring is gone from production code: no tokenKeysFromEnv export; "old code" that still read AI_PRISM_TOKEN_KEYS fails CLOSED on an unset value (token_keys_unset)', () => {
  assert.equal('tokenKeysFromEnv' in tokenKeys, false)
  // what the previous release did with SCHEDULES_KEY_STORE=secret_scope: parse AI_PRISM_TOKEN_KEYS, which a new deploy never sets
  assert.throws(() => parseTokenKeys(undefined), { code: 'token_keys_unset' })
  assert.throws(() => parseTokenKeys(''), { code: 'token_keys_unset' })
})

test('sched-k: a ring carries the keys it could not read: `unreadable` (a set of ids, never in ids() or get()), kept by decryptOnly, empty by default', () => {
  const a = k()
  const plain = buildTokenKeyRing([{ id: 'k1', key: a }], 'k1')
  assert.deepEqual([...plain.unreadable], [])
  const r = buildTokenKeyRing([{ id: 'k2', key: k() }], 'k2', { unreadable: ['k1', 'k1'] })
  assert.deepEqual([...r.unreadable], ['k1'])
  assert.equal(r.get('k1'), undefined)
  assert.deepEqual([...r.ids()], ['k2'])
  assert.deepEqual([...r.decryptOnly().unreadable], ['k1'])
  assert.throws(() => buildTokenKeyRing([{ id: 'k2', key: k() }], 'k2', { unreadable: ['k2'] }), { code: 'token_keys_malformed' }, 'a key cannot be both loaded and unreadable')
  assert.throws(() => buildTokenKeyRing([{ id: 'k2', key: k() }], 'k2', { unreadable: ['nope'] }), { code: 'token_keys_malformed' })
})

test('sched-k: the new store codes exist: key_store_unavailable (the admin reason for a scope), key_store_exposed and key_store_misconfigured', () => {
  for (const code of ['key_store_unavailable', 'key_store_exposed', 'key_store_misconfigured'] as const) assert.equal(new TokenKeysError(code, 'x').code, code)
})
