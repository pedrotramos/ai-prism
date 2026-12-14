// Smart Routing (v2-scope routing T5): the pure client helpers behind the Auto entry of the picker, the "Auto → model · level"
// chip and the admin section. Run: node --test client/src/lib/modelRouting.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AUTO_MODEL,
  NO_ROUTING,
  parseRouting,
  resolveChatModel,
  routeChipOf,
  routeEventPatch,
  routingErrorKey,
  putRouting,
} from './modelRouting.ts'

const models = [{ id: 'm-fast' }, { id: 'm-bal' }]
const tiers = { complex: { id: 'm-big', label: 'Big' }, balanced: { id: 'm-bal', label: 'Bal' }, fast: { id: 'm-fast', label: 'Fast' } }

test('parseRouting: available only on an explicit true with a tiers map; anything else is unavailable', () => {
  assert.deepEqual(parseRouting(undefined), NO_ROUTING)
  assert.deepEqual(parseRouting(null), NO_ROUTING)
  assert.deepEqual(parseRouting('on'), NO_ROUTING)
  assert.equal(parseRouting({ available: 'yes', tiers }).available, false)
  const r = parseRouting({ available: true, tiers })
  assert.equal(r.available, true)
  assert.equal(r.tiers.complex?.label, 'Big')
  // a malformed tier is dropped, not trusted
  assert.equal(parseRouting({ available: true, tiers: { complex: { id: 5 }, balanced: null, fast: 'x' } }).tiers.complex, null)
})

test('resolveChatModel: auto survives only while routing is available; otherwise the catalog default', () => {
  const on = { available: true, tiers }
  assert.equal(AUTO_MODEL, 'auto')
  assert.equal(resolveChatModel('auto', on, models), 'auto')
  assert.equal(resolveChatModel('auto', NO_ROUTING, models), 'm-fast', 'routing turned off after the chat chose Auto')
  assert.equal(resolveChatModel('m-bal', on, models), 'm-bal', 'an explicit pick is untouched')
  assert.equal(resolveChatModel('gone', on, models), AUTO_MODEL, 'a model that left the catalog falls back to the default: Auto while routing is on')
  assert.equal(resolveChatModel('gone', NO_ROUTING, models), 'm-fast', '...and the first model while routing is off')
  assert.equal(resolveChatModel(undefined, on, models), AUTO_MODEL)
  assert.equal(resolveChatModel('auto', NO_ROUTING, []), undefined)
})

test('a missing or removed chat model resolves to Auto while routing is available', () => {
  const on = { available: true, tiers }
  assert.deepEqual(
    [undefined, null, 'gone'].map((model) => resolveChatModel(model, on, models)),
    [AUTO_MODEL, AUTO_MODEL, AUTO_MODEL],
  )
})

test('the same missing or removed model keeps today\'s first-model fallback while routing is not available', () => {
  assert.deepEqual(
    [undefined, null, 'gone', ''].map((model) => resolveChatModel(model, NO_ROUTING, models)),
    ['m-fast', 'm-fast', 'm-fast', 'm-fast'],
  )
  assert.equal(resolveChatModel('m-bal', { available: true, tiers }, models), 'm-bal', 'an explicit valid model is kept with routing on')
})

test('routeChipOf: only an applied record with a decision yields the Auto chip; shadow and absent are the plain chip', () => {
  const rec = { v: 1, mode: 'on', applied: true, decision: { tier: 'complex', model: 'm-big', reasoningEffort: 'high' }, usage: { prompt_tokens: 120, completion_tokens: 9 }, router: { endpoint: 'openjev', status: 'ok', ms: 400 } }
  assert.deepEqual(routeChipOf({ model_route: rec }), { tier: 'complex', model: 'm-big', effort: 'high', usage: { prompt_tokens: 120, completion_tokens: 9 }, endpoint: 'openjev' })
  assert.equal(routeChipOf({ model_route: { ...rec, decision: { ...rec.decision, reasoningEffort: null } } })?.effort, null, 'no effort sent = the model default')
  assert.equal(routeChipOf({ model_route: { ...rec, applied: false } }), null, 'shadow never changed the answer')
  assert.equal(routeChipOf({ model_route: { ...rec, decision: null } }), null)
  assert.equal(routeChipOf({ model_route: null }), null, 'a live-share viewer gets null')
  assert.equal(routeChipOf({}), null)
  assert.equal(routeChipOf(undefined), null)
})

test('routeEventPatch: the SSE model_route frame sets the message model and an applied record', () => {
  const p = routeEventPatch({ type: 'model_route', model: 'm-bal', tier: 'balanced', reasoning: null })
  assert.equal(p.model, 'm-bal')
  assert.deepEqual(routeChipOf(p), { tier: 'balanced', model: 'm-bal', effort: null, usage: null, endpoint: null })
  assert.equal(routeChipOf(routeEventPatch({ type: 'model_route', model: 'm-big', tier: 'complex', reasoning: 'medium' }))?.effort, 'medium')
})

test('routingErrorKey: 503 catalog_unavailable and each 400 code have their own message', () => {
  assert.equal(routingErrorKey({ ok: false, status: 503, code: 'catalog_unavailable' }), 'models.routing.error.catalog_unavailable')
  for (const c of ['invalid_mode', 'unknown_model', 'image_model', 'tiers_incomplete']) assert.equal(routingErrorKey({ ok: false, status: 400, code: c }), `models.routing.error.${c}`)
  assert.equal(routingErrorKey({ ok: false, status: 500, code: 'internal_error' }), 'models.routing.error.generic')
  assert.equal(routingErrorKey({ ok: false, status: 0, code: undefined }), 'models.routing.error.generic')
})

test('putRouting: PUTs { mode, tiers } and surfaces the status and code of a refusal', async () => {
  const real = globalThis.fetch
  const seen: { url: string; method?: string; body?: string }[] = []
  let reply: { status: number; json: unknown } = { status: 200, json: { ok: true } }
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push({ url, method: init?.method, body: init?.body as string })
    return new Response(JSON.stringify(reply.json), { status: reply.status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  try {
    const body = { mode: 'on' as const, tiers: { complex: 'a', balanced: 'b', fast: 'c' } }
    assert.deepEqual(await putRouting(body), { ok: true })
    assert.equal(seen[0]!.url, '/api/admin/model-routing')
    assert.equal(seen[0]!.method, 'PUT')
    assert.deepEqual(JSON.parse(seen[0]!.body!), body)
    reply = { status: 503, json: { error: 'catalog_unavailable', code: 'catalog_unavailable' } }
    assert.deepEqual(await putRouting(body), { ok: false, status: 503, code: 'catalog_unavailable' })
    reply = { status: 400, json: { error: 'invalid_routing', code: 'tiers_incomplete' } }
    assert.deepEqual(await putRouting(body), { ok: false, status: 400, code: 'tiers_incomplete' })
    globalThis.fetch = (async () => { throw new TypeError('offline') }) as typeof fetch
    assert.deepEqual(await putRouting(body), { ok: false, status: 0, code: undefined })
  } finally {
    globalThis.fetch = real
  }
})
