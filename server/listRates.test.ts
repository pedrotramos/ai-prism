// fetchListRates (T4 / item 10): the AI Gateway list-rate lookup is best-effort.
// fetch is stubbed; no live call.
//   node --test server/listRates.test.ts
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fetchListRates, fetchListRatesDetailed, listRateServiceName, resetListRatesCache, cachedListRate, resolvePrice } from './serving.ts'

const entry = (name: string, usdIn: number, usdOut: number, extra: { type: string; cost: number }[] = []) => ({
  model_service: `system.ai.${name}`,
  costs: [
    { unit: 'DBU', token_costs: [{ token_type: 'TOKEN_TYPE_INPUT', cost: usdIn / 0.07 }, { token_type: 'TOKEN_TYPE_OUTPUT', cost: usdOut / 0.07 }] },
    {
      unit: 'USD',
      token_costs: [
        { token_type: 'TOKEN_TYPE_INPUT', cost: usdIn },
        { token_type: 'TOKEN_TYPE_OUTPUT', cost: usdOut },
        ...extra.map((e) => ({ token_type: `TOKEN_TYPE_${e.type}`, cost: e.cost })),
      ],
    },
  ],
})

interface Call { url: string; auth: string | null }
function stub(handler: (url: URL, auth: string | null) => { status: number; body?: unknown } | Error) {
  const calls: Call[] = []
  const signals: (AbortSignal | undefined)[] = []
  const fetchImpl = (async (input: string | URL, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => {
    const url = new URL(String(input))
    const auth = init?.headers?.authorization ?? null
    signals.push(init?.signal)
    calls.push({ url: url.toString(), auth })
    const r = handler(url, auth)
    if (r instanceof Error) throw r
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => ('body' in r ? r.body : {}) }
  }) as unknown as typeof fetch
  return { calls, signals, fetchImpl }
}
const names = (u: URL) => u.searchParams.getAll('databricks_hosted_model_services')

beforeEach(() => {
  resetListRatesCache()
  process.env.DATABRICKS_HOST = 'https://ws.example.com'
})

test('listRateServiceName: databricks-X maps to system.ai.X, everything else is manual', () => {
  assert.equal(listRateServiceName('databricks-claude-haiku-5-5'), 'system.ai.claude-haiku-5-5')
  assert.equal(listRateServiceName('my-custom-endpoint'), null)
  assert.equal(listRateServiceName('system.ai.foo'), null)
  assert.equal(listRateServiceName('databricks-gemini-3-1-flash-image'), null) // image models stay manual
  assert.equal(listRateServiceName(''), null)
})

test('maps ids, takes USD input/output and rounds float noise to 6 decimals', async () => {
  const { calls, fetchImpl } = stub((u) => ({ status: 200, body: { model_service_rates: names(u).map((n) => entry(n.replace('system.ai.', ''), 1.9999999999, 10.000000003, [{ type: 'CACHE_READ', cost: 0.2 }])) } }))
  const r = await fetchListRates(['databricks-claude-sonnet-5-5', 'my-custom'], { tokens: ['t'], fetchImpl })
  assert.deepEqual(r, { 'databricks-claude-sonnet-5-5': { in: 2, out: 10 } })
  assert.equal(calls.length, 1)
  assert.match(calls[0]!.url, /^https:\/\/ws\.example\.com\/api\/ai-gateway\/v2\/endpoint-rates:batchGet\?/)
  assert.deepEqual(names(new URL(calls[0]!.url)), ['system.ai.claude-sonnet-5-5'])
  assert.equal(calls[0]!.auth, 'Bearer t')
})

test('chunks at 50 names per request', async () => {
  const ids = Array.from({ length: 120 }, (_, i) => `databricks-m-${i}`)
  const { calls, fetchImpl } = stub((u) => ({ status: 200, body: { model_service_rates: names(u).map((n) => entry(n.replace('system.ai.', ''), 1, 2)) } }))
  const r = await fetchListRates(ids, { tokens: ['t'], fetchImpl })
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map((c) => names(new URL(c.url)).length), [50, 50, 20])
  assert.equal(Object.keys(r).length, 120)
})

test('any failed chunk discards partial list rates', async () => {
  const ids = Array.from({ length: 51 }, (_, i) => `databricks-m-${i}`)
  const { calls, fetchImpl } = stub((u) =>
    names(u)[0] === 'system.ai.m-50'
      ? { status: 500 }
      : { status: 200, body: { model_service_rates: names(u).map((n) => entry(n.replace('system.ai.', ''), 1, 2)) } }
  )
  const r = await fetchListRates(ids, { tokens: ['t'], fetchImpl })
  assert.equal(calls.length, 2)
  assert.equal(Object.keys(r).length, 0, 'a failed batch must not return a partial rates map')
})

test('unknown names are omitted (200 with {}) and an empty id list makes no call', async () => {
  const { calls, fetchImpl } = stub(() => ({ status: 200, body: {} }))
  assert.deepEqual(await fetchListRates(['databricks-nope'], { tokens: ['t'], fetchImpl }), {})
  assert.deepEqual(await fetchListRates(['custom-only'], { tokens: ['t'], fetchImpl }), {})
  assert.equal(calls.length, 1)
})

test('any failure returns {} without throwing: 400, 500, 303, network error, bad JSON', async () => {
  for (const mode of [400, 500, 303, 'throw', 'json'] as const) {
    resetListRatesCache()
    const fetchImpl = (async () => {
      if (mode === 'throw') throw new Error('ECONNRESET')
      if (mode === 'json') return { ok: true, status: 200, json: async () => { throw new Error('bad json') } }
      return { ok: false, status: mode, json: async () => ({}) }
    }) as unknown as typeof fetch
    assert.deepEqual(await fetchListRates(['databricks-x'], { tokens: ['t'], fetchImpl }), {}, String(mode))
  }
})

test('SP token first; a 401/403 falls back to the admin OBO token', async () => {
  const { calls, fetchImpl } = stub((u, auth) =>
    auth === 'Bearer sp' ? { status: 403 } : { status: 200, body: { model_service_rates: [entry('x', 1, 2)] } })
  const r = await fetchListRatesDetailed(['databricks-x'], { tokens: ['sp', 'obo'], fetchImpl })
  assert.deepEqual(r.rates, { 'databricks-x': { in: 1, out: 2 } })
  assert.deepEqual(calls.map((c) => c.auth), ['Bearer sp', 'Bearer obo'])
  assert.equal(r.status, 'ok')
})

test('401/403 on every token reports "denied" (clear admin message), not a crash', async () => {
  const { fetchImpl } = stub(() => ({ status: 403 }))
  const r = await fetchListRatesDetailed(['databricks-x'], { tokens: ['sp', 'obo'], fetchImpl })
  assert.deepEqual(r, { rates: {}, status: 'denied' })
  const { fetchImpl: f2 } = stub(() => ({ status: 500 }))
  assert.equal((await fetchListRatesDetailed(['databricks-y'], { tokens: ['obo'], fetchImpl: f2 })).status, 'unavailable')
  // null tokens (no SP configured) are skipped
  const { calls, fetchImpl: f3 } = stub(() => ({ status: 200, body: { model_service_rates: [entry('z', 1, 2)] } }))
  await fetchListRatesDetailed(['databricks-z'], { tokens: [null, 'obo'], fetchImpl: f3 })
  assert.deepEqual(calls.map((c) => c.auth), ['Bearer obo'])
})

test('1 h cache: a second call does not hit the gateway; it expires after the TTL', async () => {
  let now = 1_000_000
  const { calls, fetchImpl } = stub(() => ({ status: 200, body: { model_service_rates: [entry('x', 1, 2)] } }))
  const o = { tokens: ['t'], fetchImpl, now: () => now }
  await fetchListRates(['databricks-x'], o)
  await fetchListRates(['databricks-x'], o)
  assert.equal(calls.length, 1)
  now += 61 * 60 * 1000
  await fetchListRates(['databricks-x'], o)
  assert.equal(calls.length, 2)
})

test('failures are not cached (the next call retries)', async () => {
  let ok = false
  const { calls, fetchImpl } = stub(() => (ok ? { status: 200, body: { model_service_rates: [entry('x', 1, 2)] } } : { status: 500 }))
  assert.deepEqual(await fetchListRates(['databricks-x'], { tokens: ['t'], fetchImpl }), {})
  ok = true
  assert.deepEqual(await fetchListRates(['databricks-x'], { tokens: ['t'], fetchImpl }), { 'databricks-x': { in: 1, out: 2 } })
  assert.equal(calls.length, 2)
})

test('ledger pricing ignores gateway rates: persisted override > curated > family', async () => {
  const id = 'databricks-claude-sonnet-5-5'
  const base = resolvePrice(id, {})
  const { fetchImpl } = stub(() => ({ status: 200, body: { model_service_rates: [entry('claude-sonnet-5-5', 3, 15)] } }))
  await fetchListRates([id], { tokens: ['t'], fetchImpl })
  assert.deepEqual(cachedListRate(id), { in: 3, out: 15 }, 'the suggestion cache holds it')
  assert.deepEqual(resolvePrice(id, {}), base, 'but the ledger price does not follow it')
  assert.deepEqual(resolvePrice(id, { [id]: { priceIn: 7, priceOut: 9 } }), { in: 7, out: 9 })
})

test('a failed later chunk caches nothing from earlier chunks and reports the failure', async () => {
  const ids = Array.from({ length: 51 }, (_, i) => `databricks-m-${i}`)
  const { fetchImpl } = stub((u) =>
    names(u)[0] === 'system.ai.m-50' ? { status: 500 } : { status: 200, body: { model_service_rates: names(u).map((n) => entry(n.replace('system.ai.', ''), 1, 2)) } })
  const r = await fetchListRatesDetailed(ids, { tokens: ['t'], fetchImpl })
  assert.deepEqual(r, { rates: {}, status: 'unavailable' })
  assert.equal(cachedListRate('databricks-m-0'), null)
})

test('missing token for one model discards cached partial rates', async () => {
  const { fetchImpl } = stub(() => ({ status: 200, body: { model_service_rates: [entry('cached', 1, 2)] } }))
  await fetchListRates(['databricks-cached'], { tokens: ['t'], fetchImpl })
  const r = await fetchListRatesDetailed(['databricks-cached', 'databricks-pending'], { tokens: [], fetchImpl })
  assert.deepEqual(r, { rates: {}, status: 'unavailable' })
})

test('gateway cache gives the same usage price in a second server process', async () => {
  const id = 'databricks-claude-sonnet-5-5'
  const { fetchImpl } = stub(() => ({ status: 200, body: { model_service_rates: [entry('claude-sonnet-5-5', 3, 15)] } }))
  await fetchListRates([id], { tokens: ['t'], fetchImpl })
  const thisProcess = resolvePrice(id, {})
  const servingUrl = new URL('./serving.ts', import.meta.url).href
  const code = `import { resolvePrice } from ${JSON.stringify(servingUrl)}; console.log(JSON.stringify(resolvePrice(${JSON.stringify(id)}, {})))`
  const anotherProcess = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' }))
  assert.deepEqual(anotherProcess, thisProcess, 'instances must price the same usage from the same catalog inputs')
})

test('every request carries an abort signal (timeout) and a hung gateway yields {}', async () => {
  const { signals, fetchImpl } = stub(() => ({ status: 200, body: {} }))
  await fetchListRates(['databricks-x'], { tokens: ['t'], fetchImpl })
  assert.ok(signals[0] instanceof AbortSignal)
  const hung = ((_u: unknown, init: { signal: AbortSignal }) =>
    new Promise((_r, rej) => (init.signal.aborted ? rej(new Error('aborted')) : init.signal.addEventListener('abort', () => rej(new Error('aborted')))))) as unknown as typeof fetch
  const ac = AbortSignal.timeout
  AbortSignal.timeout = () => AbortSignal.abort()
  try {
    assert.deepEqual(await fetchListRates(['databricks-y'], { tokens: ['t'], fetchImpl: hung }), {})
  } finally {
    AbortSignal.timeout = ac
  }
})

// D77: an id ABSENT from a successful (HTTP 200) response means "no list price" for that
// model (it stays manual); the other models in the same fetch still get rates. Cache hits count as success.
test('a 200 that omits a pending id: no rate for it, status ok, cached and fresh ids still priced', async () => {
  const { fetchImpl: cached } = stub(() => ({ status: 200, body: { model_service_rates: [entry('cached', 1, 2)] } }))
  await fetchListRatesDetailed(['databricks-cached'], { tokens: ['t'], fetchImpl: cached })
  const { fetchImpl: missing } = stub((u) => ({ status: 200, body: { model_service_rates: names(u).includes('system.ai.fresh') ? [entry('fresh', 3, 4)] : [] } }))
  const result = await fetchListRatesDetailed(['databricks-cached', 'databricks-fresh', 'databricks-pending'], { tokens: ['t'], fetchImpl: missing })
  assert.deepEqual(result, { rates: { 'databricks-cached': { in: 1, out: 2 }, 'databricks-fresh': { in: 3, out: 4 } }, status: 'ok' })
  assert.equal(cachedListRate('databricks-pending'), null)
})

test('any failure discards cached rates too: 4xx, 5xx, unparsable body, transport error', async () => {
  for (const mode of [404, 429, 500, 'json', 'throw'] as const) {
    resetListRatesCache()
    const { fetchImpl: ok } = stub(() => ({ status: 200, body: { model_service_rates: [entry('cached', 1, 2)] } }))
    await fetchListRatesDetailed(['databricks-cached'], { tokens: ['t'], fetchImpl: ok })
    const bad = (async () => {
      if (mode === 'throw') throw new Error('ECONNRESET')
      if (mode === 'json') return { ok: true, status: 200, json: async () => { throw new Error('bad json') } }
      return { ok: false, status: mode, json: async () => ({}) }
    }) as unknown as typeof fetch
    assert.deepEqual(await fetchListRatesDetailed(['databricks-cached', 'databricks-pending'], { tokens: ['t'], fetchImpl: bad }), { rates: {}, status: 'unavailable' }, String(mode))
  }
})

test('a schema-invalid successful body fails closed and discards cached rates', async () => {
  const { fetchImpl: warm } = stub(() => ({ status: 200, body: { model_service_rates: [entry('cached', 1, 2)] } }))
  await fetchListRatesDetailed(['databricks-cached'], { tokens: ['t'], fetchImpl: warm })
  const { fetchImpl: malformed } = stub(() => ({ status: 200, body: { model_service_rates: 'not-an-array' } }))
  const result = await fetchListRatesDetailed(['databricks-cached', 'databricks-pending'], { tokens: ['t'], fetchImpl: malformed })
  assert.deepEqual(result, { rates: {}, status: 'unavailable' })
})

// D78: validate the 200 body strictly. Anything that is not the documented shape is a FAILURE
// (no rates, cached ones discarded, status unavailable). Only a well-formed body may omit ids (D77).
const usd = (tokens: unknown) => ({ unit: 'USD', token_costs: tokens })
const tc = (type: string, cost: unknown) => ({ token_type: `TOKEN_TYPE_${type}`, cost })
const good = [tc('INPUT', 1), tc('OUTPUT', 2)]
const MALFORMED: [string, unknown][] = [
  ['body is an array', []],
  ['body is a string', 'nope'],
  ['body is null', null],
  ['model_service_rates is a string', { model_service_rates: 'x' }],
  ['model_service_rates is an object', { model_service_rates: {} }],
  ['model_service_rates is null', { model_service_rates: null }],
  ['entry is a string', { model_service_rates: ['x'] }],
  ['entry is null', { model_service_rates: [null] }],
  ['entry without model_service', { model_service_rates: [{ costs: [usd(good)] }] }],
  ['model_service not a string', { model_service_rates: [{ model_service: 7, costs: [usd(good)] }] }],
  ['costs missing', { model_service_rates: [{ model_service: 'system.ai.cached' }] }],
  ['costs is an object', { model_service_rates: [{ model_service: 'system.ai.cached', costs: {} }] }],
  ['cost block is a string', { model_service_rates: [{ model_service: 'system.ai.cached', costs: ['x'] }] }],
  ['unit missing', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [{ token_costs: good }] }] }],
  ['token_costs is not an array', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [usd('x')] }] }],
  ['token cost is a string', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [usd(['x'])] }] }],
  ['token_type missing', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [usd([{ cost: 1 }])] }] }],
  ['cost is a string', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [usd([tc('INPUT', '1'), tc('OUTPUT', 2)])] }] }],
  ['cost is null', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [usd([tc('INPUT', null), tc('OUTPUT', 2)])] }] }],
  ['cost is negative', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [usd([tc('INPUT', -1), tc('OUTPUT', 2)])] }] }],
  ['cost is NaN-like (1e999)', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [usd([tc('INPUT', 1e999), tc('OUTPUT', 2)])] }] }],
  ['USD without OUTPUT', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [usd([tc('INPUT', 1)])] }] }],
  ['USD without INPUT', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [usd([tc('OUTPUT', 1)])] }] }],
  ['unknown currency only', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [{ unit: 'EUR', token_costs: good }] }] }],
  ['DBU only (no USD)', { model_service_rates: [{ model_service: 'system.ai.cached', costs: [{ unit: 'DBU', token_costs: good }] }] }],
  ['one good entry and one malformed entry', { model_service_rates: [entry('cached', 1, 2), 'x'] }],
]
for (const [name, body] of MALFORMED) {
  test(`schema-invalid 200 (${name}) fails closed: no rates, cache discarded, unavailable`, async () => {
    resetListRatesCache()
    const { fetchImpl: warm } = stub(() => ({ status: 200, body: { model_service_rates: [entry('warm', 1, 2)] } }))
    await fetchListRatesDetailed(['databricks-warm'], { tokens: ['t'], fetchImpl: warm })
    const { fetchImpl: bad } = stub(() => ({ status: 200, body }))
    const r = await fetchListRatesDetailed(['databricks-warm', 'databricks-cached', 'databricks-pending'], { tokens: ['t'], fetchImpl: bad })
    assert.deepEqual(r, { rates: {}, status: 'unavailable' })
    assert.equal(cachedListRate('databricks-cached'), null, 'nothing from a malformed body is cached')
  })
}

test('well-formed bodies still work: zero prices, extra token types, extra units, absent model_service_rates key', async () => {
  const { fetchImpl } = stub(() => ({
    status: 200,
    body: { model_service_rates: [{ model_service: 'system.ai.cached', costs: [{ unit: 'DBU', token_costs: good }, usd([tc('INPUT', 0.02), tc('OUTPUT', 0), tc('CACHE_READ', 0.01)])] }] },
  }))
  assert.deepEqual(await fetchListRatesDetailed(['databricks-cached'], { tokens: ['t'], fetchImpl }), { rates: { 'databricks-cached': { in: 0.02, out: 0 } }, status: 'ok' })
  resetListRatesCache()
  const { fetchImpl: empty } = stub(() => ({ status: 200, body: {} }))
  assert.deepEqual(await fetchListRatesDetailed(['databricks-x'], { tokens: ['t'], fetchImpl: empty }), { rates: {}, status: 'ok' })
})

test('the sanitized gateway sample parses into the expected rates', async () => {
  const sample = JSON.parse(readFileSync(new URL('./__fixtures__/endpoint-rates-sample.json', import.meta.url), 'utf8')) as { model_service_rates: { model_service: string }[] }
  const ids = sample.model_service_rates.map((e) => e.model_service.replace('system.ai.', 'databricks-'))
  const { fetchImpl } = stub(() => ({ status: 200, body: sample }))
  const r = await fetchListRatesDetailed(ids, { tokens: ['t'], fetchImpl })
  assert.equal(r.status, 'ok')
  assert.equal(Object.keys(r.rates).length, ids.length)
})
