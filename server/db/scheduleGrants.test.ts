// The envelope of schedule_grants.enc_refresh (sched-g-t1, design §15.4, §15.6) without a database: AES-256-GCM through the multi-key ring, the AAD binding
// the owner (and the integration's client id hash), rotation, and "no secret in the logs or in an error".
//   node --test server/db/scheduleGrants.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import { buildTokenKeyRing, parseTokenKeys } from '../tokenKeys.ts'
import { grantAad, sealRefreshToken, sealUnderFence, openRefreshToken, GRANT_ENVELOPE_MIN_BYTES, GRANT_ENVELOPE_MAX_BYTES } from './scheduleGrants.ts'

const b64 = (b: Buffer) => b.toString('base64')
const KEY0 = randomBytes(32)
const KEY1 = randomBytes(32)
const RING0 = parseTokenKeys(`k0:${b64(KEY0)}`)
const RING1 = parseTokenKeys(`k1:${b64(KEY1)},k0:${b64(KEY0)}`)
const HASH = 'a'.repeat(64)
const OTHER_HASH = 'b'.repeat(64)
const REFRESH = ['refresh', 'secret', randomBytes(12).toString('hex')].join('-')

test('seal returns the id of the primary key and a versioned envelope; open round-trips', () => {
  const s = sealRefreshToken(RING1, 'ana@test.invalid', HASH, REFRESH)
  assert.equal(s.keyId, 'k1')
  assert.equal(s.envelope[0], 1)
  assert.ok(s.envelope.length >= GRANT_ENVELOPE_MIN_BYTES && s.envelope.length <= GRANT_ENVELOPE_MAX_BYTES)
  assert.equal(s.envelope.includes(Buffer.from(REFRESH)), false, 'the plaintext is not in the envelope')
  assert.equal(openRefreshToken(RING1, s.keyId, 'ana@test.invalid', HASH, s.envelope), REFRESH)
})

test('two seals of the same token differ (a fresh nonce each time)', () => {
  const a = sealRefreshToken(RING1, 'ana@test.invalid', HASH, REFRESH).envelope
  const b = sealRefreshToken(RING1, 'ana@test.invalid', HASH, REFRESH).envelope
  assert.notDeepEqual(a, b)
})

test('rotation: encrypted under k0, the ring rotated to k1 first, still decrypts; the next seal uses k1', () => {
  const old = sealRefreshToken(RING0, 'ana@test.invalid', HASH, REFRESH)
  assert.equal(old.keyId, 'k0')
  assert.equal(openRefreshToken(RING1, old.keyId, 'ana@test.invalid', HASH, old.envelope), REFRESH)
  const again = sealRefreshToken(RING1, 'ana@test.invalid', HASH, REFRESH)
  assert.equal(again.keyId, 'k1')
  // a ring that dropped k0 cannot open the k0 row any more: the failure is generic
  const only1 = parseTokenKeys(`k1:${b64(KEY1)}`)
  assert.throws(() => openRefreshToken(only1, 'k0', 'ana@test.invalid', HASH, old.envelope), /token decrypt failed/)
})

test('the AAD binds the owner (case-insensitively normalised) and the client id hash: a copied envelope fails', () => {
  assert.equal(grantAad('Ana@Test.Invalid', HASH), `schedule_grant:v1:ana@test.invalid:${HASH}`)
  const s = sealRefreshToken(RING1, 'ana@test.invalid', HASH, REFRESH)
  assert.equal(openRefreshToken(RING1, s.keyId, 'ANA@test.invalid', HASH, s.envelope), REFRESH)
  assert.throws(() => openRefreshToken(RING1, s.keyId, 'bob@test.invalid', HASH, s.envelope), /token decrypt failed/)
  assert.throws(() => openRefreshToken(RING1, s.keyId, 'ana@test.invalid', OTHER_HASH, s.envelope), /token decrypt failed/)
})

test('a tampered envelope, the wrong key id and an unknown key id all fail with the same generic message', () => {
  const s = sealRefreshToken(RING1, 'ana@test.invalid', HASH, REFRESH)
  const flipped = Buffer.from(s.envelope)
  flipped[flipped.length - 1]! ^= 1
  assert.throws(() => openRefreshToken(RING1, s.keyId, 'ana@test.invalid', HASH, flipped), /token decrypt failed/)
  assert.throws(() => openRefreshToken(RING1, 'k0', 'ana@test.invalid', HASH, s.envelope), /token decrypt failed/)
  assert.throws(() => openRefreshToken(RING1, 'k7', 'ana@test.invalid', HASH, s.envelope), /token decrypt failed/)
})

test('an empty token and a malformed hash are refused before anything is encrypted', () => {
  assert.throws(() => sealRefreshToken(RING1, 'ana@test.invalid', HASH, ''), /refresh token/)
  assert.throws(() => sealRefreshToken(RING1, 'ana@test.invalid', 'nothex', REFRESH), /client id hash/)
  assert.throws(() => sealRefreshToken(RING1, '', HASH, REFRESH), /owner/)
})

test('no secret reaches the log or an error message: console and stdio capture around success and failure', () => {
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
  const errors: string[] = []
  try {
    const s = sealRefreshToken(RING1, 'ana@test.invalid', HASH, REFRESH)
    openRefreshToken(RING1, s.keyId, 'ana@test.invalid', HASH, s.envelope)
    for (const f of [() => openRefreshToken(RING1, s.keyId, 'bob@test.invalid', HASH, s.envelope), () => openRefreshToken(RING1, 'k9', 'ana@test.invalid', HASH, s.envelope)]) {
      try {
        f()
      } catch (e) {
        errors.push(String((e as Error).message), String((e as Error).stack))
      }
    }
  } finally {
    process.stdout.write = ow
    process.stderr.write = ew
    for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) (console as unknown as Record<string, unknown>)[m] = orig[m]
  }
  const all = [...seen, ...errors].join('\n')
  for (const secret of [REFRESH, b64(KEY0), b64(KEY1), KEY0.toString('hex')]) assert.equal(all.includes(secret), false)
})

test('r2/2 a decrypt-only ring (a stale key cache) opens existing envelopes and refuses to seal a new one', () => {
  const s = sealRefreshToken(RING1, 'ana@test.invalid', HASH, REFRESH)
  const stale = RING1.decryptOnly()
  assert.equal(openRefreshToken(stale, s.keyId, 'ana@test.invalid', HASH, s.envelope), REFRESH)
  assert.throws(() => sealRefreshToken(stale, 'ana@test.invalid', HASH, REFRESH), { code: 'key_unavailable' })
})

// ---- r4: sealing under the database fence ------------------------------------------------------------------------------------------------------------------------
const ring = (primary: string, ids: string[], o: { fenced?: boolean; canEncrypt?: boolean } = {}) =>
  buildTokenKeyRing(ids.map((id) => ({ id, key: randomBytes(32) })), primary, { fenced: o.fenced ?? true, canEncrypt: o.canEncrypt })
const W = ['ana@test.invalid', HASH, REFRESH] as const

test('r4 fence: a live key seals on the first try, and the fence is asked about the key that sealed', async () => {
  const asked: string[] = []
  const r = ring('k2', ['k1', 'k2'])
  const s = await sealUnderFence(r, ...W, { fence: async (id) => (asked.push(id), true) })
  assert.equal(s.keyId, 'k2')
  assert.deepEqual(asked, ['k2'])
})

test('r4 fence: a fenced key reloads the ring ONCE and re-seals with the new primary', async () => {
  const stale = ring('k1', ['k1'])
  const fresh = ring('k2', ['k1', 'k2'])
  let reloads = 0
  const s = await sealUnderFence(stale, ...W, { fence: async (id) => id === 'k2', reload: async () => (reloads++, fresh) })
  assert.equal(s.keyId, 'k2')
  assert.equal(reloads, 1)
  assert.equal(openRefreshToken(fresh, 'k2', ...([W[0], W[1]] as const), s.envelope), REFRESH)
})

test('r4 fence: still fenced after the reload (or no reload given) is key_unavailable and nothing is returned to write', async () => {
  const stale = ring('k1', ['k1'])
  await assert.rejects(sealUnderFence(stale, ...W, { fence: async () => false, reload: async () => ring('k1', ['k1']) }), { code: 'key_unavailable' })
  await assert.rejects(sealUnderFence(stale, ...W, { fence: async () => false }), { code: 'key_unavailable' })
})

test('r4 fence: a decrypt-only ring reloads before sealing; if the reload is no better it is key_unavailable and the fence is never asked', async () => {
  const asked: string[] = []
  const s = await sealUnderFence(ring('k1', ['k1'], { canEncrypt: false }), ...W, { fence: async (id) => (asked.push(id), true), reload: async () => ring('k2', ['k1', 'k2']) })
  assert.equal(s.keyId, 'k2')
  assert.deepEqual(asked, ['k2'])
  const none: string[] = []
  await assert.rejects(sealUnderFence(ring('k1', ['k1'], { canEncrypt: false }), ...W, { fence: async (id) => (none.push(id), true), reload: async () => ring('k1', ['k1'], { canEncrypt: false }) }), { code: 'key_unavailable' })
  assert.deepEqual(none, [])
})

test('r4 fence: an unfenced ring (the env ring) never asks the fence', async () => {
  let asked = 0
  const s = await sealUnderFence(RING1, ...W, { fence: async () => (asked++, false) })
  assert.equal(s.keyId, 'k1')
  assert.equal(asked, 0)
})

test('r4 fence: an error from the fence is not swallowed as "fenced" (no silent re-seal under a guess)', async () => {
  await assert.rejects(sealUnderFence(ring('k1', ['k1']), ...W, { fence: async () => Promise.reject(new Error('db down')), reload: async () => ring('k2', ['k2']) }), /db down/)
})
