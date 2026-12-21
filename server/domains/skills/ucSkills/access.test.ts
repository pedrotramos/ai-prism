// SK2: canUse, the run-time access check of a released UC skill. The caller's OWN token reads SKILL.md through the Files API:
// 200 is access, anything else is not (fail closed). Cached for at most 5 minutes per (user, release). The app service principal's
// token is never used here, and a denied skill is never served.
//
//   node --test server/domains/skills/ucSkills/access.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { ACCESS_TTL_MS, createAccessChecker } from './access.ts'

const HOST = 'https://ws.invalid'
const target = { id: 7, source: 'uc-skills:main.skills', skillName: 'sales-review' }

interface Call {
  url: string
  method: string
  auth: string
}
/** A Files API that answers `status` and records every request (the token-spy). */
function spy(status: number | ((auth: string) => number) | 'throw') {
  const calls: Call[] = []
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const auth = String((init?.headers as Record<string, string>)?.Authorization || '')
    calls.push({ url: String(url), method: init?.method || 'GET', auth })
    if (status === 'throw') throw new Error('network down')
    const s = typeof status === 'function' ? status(auth) : status
    return new Response(s === 200 ? '---\nname: x\n---\nbody' : '{}', { status: s })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}
const checker = (s: ReturnType<typeof spy>, now: () => number = Date.now) => createAccessChecker({ host: HOST, fetchImpl: s.fetchImpl, now })

test('200 on the Files API read of SKILL.md is access; the read goes to /Skills/<c>/<s>/<skill>/SKILL.md with the CALLER token', async () => {
  const s = spy(200)
  const c = checker(s)
  assert.equal(await c.check('a@x.invalid', 'tok-a', target), 'ok')
  assert.equal(await c.canUse('a@x.invalid', 'tok-a', target), true)
  assert.equal(s.calls.length, 1, 'the second answer came from the cache')
  assert.equal(s.calls[0]!.url, `${HOST}/api/2.0/fs/files/Skills/main/skills/sales-review/SKILL.md`)
  assert.equal(s.calls[0]!.auth, 'Bearer tok-a')
})

test('token-spy: every request of two users carries that user\'s own token, never anyone else\'s and never a service principal', async () => {
  const s = spy((auth) => (auth === 'Bearer tok-a' ? 200 : 403))
  const c = checker(s)
  assert.equal(await c.canUse('a@x.invalid', 'tok-a', target), true)
  assert.equal(await c.canUse('b@x.invalid', 'tok-b', target), false, 'B has no grant: the Files API refuses B')
  assert.deepEqual(s.calls.map((x) => x.auth), ['Bearer tok-a', 'Bearer tok-b'])
  // A's cached yes is not B's: B is asked with B's token and refused
  assert.equal(await c.canUse('b@x.invalid', 'tok-b', target), false)
})

test('fail closed: 401, 403, 404 are denied; 429, 5xx and a network error are unknown; neither is ever a yes', async () => {
  for (const [status, want] of [[401, 'denied'], [403, 'denied'], [404, 'denied'], [429, 'unknown'], [500, 'unknown'], [502, 'unknown'], ['throw', 'unknown']] as const) {
    const c = checker(spy(status))
    assert.equal(await c.check('a@x.invalid', 'tok-a', target), want, String(status))
    assert.equal(await c.canUse('a@x.invalid', 'tok-a', target), false, String(status))
  }
})

test('a missing token never falls back to another identity: no request is made and the answer is unknown', async () => {
  const s = spy(200)
  const c = checker(s)
  assert.equal(await c.check('a@x.invalid', '', target), 'unknown')
  assert.equal(await c.canUse('a@x.invalid', null as unknown as string, target), false)
  assert.equal(s.calls.length, 0)
})

test('the answer is cached for at most 5 minutes per (user, release), then asked again (a UC revoke takes effect within the TTL)', async () => {
  assert.ok(ACCESS_TTL_MS <= 5 * 60 * 1000)
  let now = 1_000_000
  let status = 200
  const s = spy(() => status)
  const c = checker(s, () => now)
  assert.equal(await c.canUse('a@x.invalid', 'tok-a', target), true)
  status = 403 // revoked in UC
  now += ACCESS_TTL_MS - 1
  assert.equal(await c.canUse('a@x.invalid', 'tok-a', target), true, 'still inside the TTL')
  assert.equal(s.calls.length, 1)
  now += 2
  assert.equal(await c.canUse('a@x.invalid', 'tok-a', target), false, 'past the TTL the revoke is seen')
  assert.equal(s.calls.length, 2)
  // another release is another entry
  await c.canUse('a@x.invalid', 'tok-a', { ...target, id: 8, skillName: 'other' })
  assert.equal(s.calls.length, 3)
})

test('perf counts operations: N concurrent checks of one (user, release) make ONE request; a warm turn makes none', async () => {
  const s = spy(200)
  const c = checker(s)
  const rels = [1, 2, 3].map((id) => ({ ...target, id, skillName: `s${id}` }))
  await Promise.all([...rels, ...rels, ...rels].map((r) => c.canUse('a@x.invalid', 'tok-a', r)))
  assert.equal(s.calls.length, 3, 'one request per release however many callers')
  await Promise.all(rels.map((r) => c.canUse('a@x.invalid', 'tok-a', r)))
  assert.equal(s.calls.length, 3, 'warm: zero Databricks round trips')
})

test('an unknown answer is cached only briefly, so a flaky Files API is retried soon but not on every turn', async () => {
  let now = 5_000
  const s = spy(503)
  const c = checker(s, () => now)
  await c.check('a@x.invalid', 'tok-a', target)
  await c.check('a@x.invalid', 'tok-a', target)
  assert.equal(s.calls.length, 1, 'not hammered within the same moment')
  now += 60_000
  await c.check('a@x.invalid', 'tok-a', target)
  assert.equal(s.calls.length, 2)
})

test('the cache is bounded', async () => {
  const s = spy(200)
  const c = createAccessChecker({ host: HOST, fetchImpl: s.fetchImpl, maxEntries: 50 })
  for (let i = 0; i < 120; i++) await c.canUse(`u${i}@x.invalid`, 'tok', target)
  assert.ok(c.size() <= 50)
})
