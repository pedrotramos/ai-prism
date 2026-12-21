// System One client (design-routing.md T3). callSystemOne never throws: every failure is null.
// A 404 parks the endpoint for 10 minutes and logs once. fetch is always mocked.
//
//   node --test server/domains/genie/systemOne.test.ts
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'

type Loose = any
process.env.DATABRICKS_HOST = 'https://gateway.invalid'
const so = await import('./systemOne.ts')
const { callSystemOne, systemOneRequest, resetSystemOneForTests } = so
const { setLogWriter } = await import('../../log.ts')

const realFetch = globalThis.fetch
const calls: { url: string; init: Loose }[] = []
function stub(fn: (url: string, init: Loose) => Promise<Response>) {
  calls.length = 0
  globalThis.fetch = (async (url: Loose, init: Loose) => {
    calls.push({ url: String(url), init })
    return fn(String(url), init)
  }) as typeof fetch
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const ok = { answers: { tier: { type: 'choice', choice: 'fast', confidence: 0.9, probabilities: { fast: 0.9 } } }, usage: { input_tokens: 120, output_tokens: 0 }, model: 'm-1' }
const Q = { tier: { type: 'choice', instructions: 'x', criteria: { a: 'A', b: 'B' } } }

beforeEach(() => {
  resetSystemOneForTests()
  globalThis.fetch = realFetch
  setLogWriter(() => {})
})

test('posts one System One request: URL, bearer token, model, state and questions', async () => {
  stub(async () => json(ok))
  const r = await callSystemOne('tok', 'ep-1', { message: 'hi' }, Q, { timeoutMs: 500 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, 'https://gateway.invalid/ai-gateway/typesafe/v1/systemone')
  assert.equal(calls[0]!.init.method, 'POST')
  assert.equal(calls[0]!.init.headers.Authorization, 'Bearer tok')
  const sent = JSON.parse(calls[0]!.init.body)
  assert.equal(sent.usage_context.application, 'ai-prism', 'sched-obs: the call is tagged, like every gateway call')
  delete sent.usage_context
  assert.deepEqual(sent, { model: 'ep-1', state: { message: 'hi' }, questions: Q })
  assert.deepEqual(r!.answers, ok.answers)
  assert.deepEqual(r!.usage, { input_tokens: 120, output_tokens: 0 })
  assert.equal(r!.model, 'm-1')
  assert.equal(typeof r!.ms, 'number')
})

test('never throws: 5xx, 422, invalid JSON, no answers, network error and timeout are null with a reason', async () => {
  const cases: [string, () => Promise<Response>, string][] = [
    ['500', async () => json({}, 500), 'error'],
    ['422', async () => json({}, 422), 'error'],
    ['invalid json', async () => new Response('<html>', { status: 200 }), 'error'],
    ['no answers', async () => json({ usage: {} }), 'error'],
    ['network', () => Promise.reject(new TypeError('socket hang up')), 'error'],
    ['timeout (fetch honours the signal)', () => new Promise<Response>(() => {}), 'timeout'],
  ]
  for (const [name, fn, reason] of cases) {
    resetSystemOneForTests()
    stub((_u, init) => (name.startsWith('timeout') ? new Promise<Response>((_res, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))) : fn()))
    assert.equal(await callSystemOne('t', 'e', {}, Q, { timeoutMs: 30 }), null, name)
    const d = await systemOneRequest('t', 'e', {}, Q, { timeoutMs: 30 })
    assert.deepEqual(d.ok ? null : d.reason, reason, name)
  }
})

test('a 404 parks the endpoint for ten minutes (no further fetch) and logs once', async () => {
  const logs: string[] = []
  setLogWriter((l: Loose) => logs.push(typeof l === 'string' ? l : JSON.stringify(l)))
  stub(async () => json({}, 404))
  assert.equal(await callSystemOne('t', 'e', {}, Q), null)
  assert.equal(await callSystemOne('t', 'e', {}, Q), null)
  assert.equal(calls.length, 1)
  const d = await systemOneRequest('t', 'e', {}, Q)
  assert.deepEqual(d, { ok: false, reason: 'unavailable' })
  assert.equal(logs.filter((l) => l.includes('not found')).length, 1)
})

test('a client cancel is null with reason cancelled, and no fetch when already aborted', async () => {
  stub(async () => json(ok))
  const c = new AbortController()
  c.abort()
  assert.deepEqual(await systemOneRequest('t', 'e', {}, Q, { signal: c.signal }), { ok: false, reason: 'cancelled' })
  assert.equal(calls.length, 0)
  const c2 = new AbortController()
  stub((_u, init) => new Promise<Response>((_r, rej) => init.signal.addEventListener('abort', () => rej(new Error('x')))))
  const p = systemOneRequest('t', 'e', {}, Q, { signal: c2.signal, timeoutMs: 5000 })
  c2.abort()
  assert.deepEqual(await p, { ok: false, reason: 'cancelled' })
})
