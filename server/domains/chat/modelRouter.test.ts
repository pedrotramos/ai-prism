// Model router core (design-routing.md T3). Pure rule tables for decideRoute / effectiveReasoning,
// and a mocked-fetch matrix for startModelRoute. No live calls.
//
//   node --test server/domains/chat/modelRouter.test.ts
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'

type Loose = any
process.env.DATABRICKS_HOST = 'https://gateway.invalid'
delete process.env.MODEL_ROUTER_ENDPOINT
const mr = await import('./modelRouter.ts')
const { routerQuestions, startModelRoute, decideRoute, effectiveReasoning, ROUTER_TIMEOUT_MS, TIER_MIN_CONFIDENCE, REASONING_MIN_CONFIDENCE, ROUTER_QUESTIONS_VERSION, MODEL_ROUTER_DEFAULT_ENDPOINT } = mr
const { resetSystemOneForTests } = await import('../genie/systemOne.ts')
const { MODELS, modelById } = await import('../../llm.ts')
const { setLogWriter } = await import('../../log.ts')

const realFetch = globalThis.fetch
const calls: { url: string; init: Loose }[] = []
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })
function stub(fn: (url: string, init: Loose) => Promise<Response>) {
  calls.length = 0
  globalThis.fetch = (async (u: Loose, init: Loose) => {
    calls.push({ url: String(u), init })
    return fn(String(u), init)
  }) as typeof fetch
}
beforeEach(() => {
  resetSystemOneForTests()
  globalThis.fetch = realFetch
  delete process.env.MODEL_ROUTER_ENDPOINT
  setLogWriter(() => {})
})

const TIERS = ['complex', 'balanced', 'fast'] as const
const LEVELS = ['none', 'low', 'medium', 'high'] as const
const probs = <K extends string>(keys: readonly K[], pick: K, p = 0.9) => Object.fromEntries(keys.map((k) => [k, k === pick ? p : (1 - p) / (keys.length - 1)])) as Record<K, number>
const ans = (tier: string, tc = 0.9, level: string = 'low', rc = 0.9): Loose => ({
  tier: { choice: tier, confidence: tc, probabilities: probs(TIERS, tier as any, tc) },
  reasoning: { choice: level, confidence: rc, probabilities: probs(LEVELS, level as any, rc) },
  usage: { input_tokens: 900, output_tokens: 0 },
  model: 'ep',
  ms: 120,
})
const wire = (tier: string, tc: number, level: string, rc: number) => ({
  answers: {
    tier: { type: 'choice', choice: tier, confidence: tc, probabilities: probs(TIERS, tier as any, tc) },
    reasoning: { type: 'choice', choice: level, confidence: rc, probabilities: probs(LEVELS, level as any, rc) },
  },
  usage: { input_tokens: 900, output_tokens: 0 },
  model: 'ep',
})

const enabled = ['databricks-claude-opus-5-5', 'databricks-claude-sonnet-5-5', 'databricks-claude-haiku-5-5', 'databricks-glm-5-3', 'databricks-llama-4-maverick'].map((id) => modelById(id))
const policy = (o: Loose = {}): Loose => ({ mode: 'on', tiers: { complex: 'databricks-claude-opus-5-5', balanced: 'databricks-claude-sonnet-5-5', fast: 'databricks-claude-haiku-5-5', ...o } })
const CAPS = { deck: false, spreadsheet: false, document: false }
const base = (o: Loose = {}): Loose => ({ answer: ans('fast'), policy: policy(), enabled, caps: CAPS, hasImages: false, defaultModel: 'databricks-claude-sonnet-5-5', ...o })

// ------------------------------------------------------------------ constants / questions

test('constants are the frozen design values', () => {
  assert.equal(ROUTER_QUESTIONS_VERSION, 'r1')
  assert.equal(ROUTER_TIMEOUT_MS, 1000)
  assert.equal(TIER_MIN_CONFIDENCE, 0.6)
  assert.equal(REASONING_MIN_CONFIDENCE, 0.5)
  assert.equal(MODEL_ROUTER_DEFAULT_ENDPOINT, 'system.ai.openjev-qwen35-4b')
})

test('routerQuestions() is pinned to r1: tier + reasoning choices, English, no tool names', () => {
  const q: Loose = routerQuestions()
  assert.deepEqual(Object.keys(q).sort(), ['reasoning', 'tier'])
  assert.equal(q.tier.type, 'choice')
  assert.deepEqual(Object.keys(q.tier.criteria), ['fast', 'balanced', 'complex'])
  assert.equal(q.reasoning.type, 'choice')
  assert.deepEqual(Object.keys(q.reasoning.criteria), ['none', 'low', 'medium', 'high'])
  for (const k of ['fast', 'balanced', 'complex']) assert.ok(String(q.tier.criteria[k]).length > 20)
  assert.deepEqual(routerQuestions(), q) // deterministic
})

// ------------------------------------------------------------------ decideRoute

test('rule 1: no answer is balanced, no reasoning field, source fallback', () => {
  const d = decideRoute(base({ answer: null }))
  assert.deepEqual([d.tier, d.model, d.reasoningEffort, d.requestedReasoning, d.source], ['balanced', 'databricks-claude-sonnet-5-5', null, null, 'fallback'])
  assert.deepEqual(d.confidence, { tier: null, reasoning: null })
})

test('rule 2: tier is taken at confidence >= 0.6, else balanced with source low_confidence', () => {
  const hi = decideRoute(base({ answer: ans('complex', 0.6) }))
  assert.deepEqual([hi.tier, hi.model, hi.source], ['complex', 'databricks-claude-opus-5-5', 'router'])
  const lo = decideRoute(base({ answer: ans('complex', 0.59) }))
  assert.deepEqual([lo.tier, lo.model, lo.source], ['balanced', 'databricks-claude-sonnet-5-5', 'low_confidence'])
  assert.equal(lo.confidence.tier, 0.59)
})

test('rule 3 artifact floor: fast rises to balanced for deck/spreadsheet/document, source floor', () => {
  for (const cap of ['deck', 'spreadsheet', 'document']) {
    const d = decideRoute(base({ caps: { ...CAPS, [cap]: true } }))
    assert.deepEqual([d.tier, d.source, d.floors], ['balanced', 'floor', ['artifact']], cap)
  }
  const keep = decideRoute(base({ answer: ans('complex'), caps: { ...CAPS, deck: true } }))
  assert.deepEqual([keep.tier, keep.source, keep.floors], ['complex', 'router', []])
})

test('rule 3 vision floor: a non-vision tier model moves up to the next tier with vision', () => {
  const p = policy({ fast: 'databricks-glm-5-3', balanced: 'databricks-claude-sonnet-5-5' })
  const d = decideRoute(base({ policy: p, hasImages: true }))
  assert.deepEqual([d.tier, d.model, d.source, d.floors], ['balanced', 'databricks-claude-sonnet-5-5', 'floor', ['vision']])
  const p2 = policy({ fast: 'databricks-glm-5-3', balanced: 'databricks-llama-4-maverick' })
  const d2 = decideRoute(base({ policy: p2, hasImages: true }))
  assert.deepEqual([d2.tier, d2.model], ['complex', 'databricks-claude-opus-5-5'])
  const none = policy({ fast: 'databricks-glm-5-3', balanced: 'databricks-llama-4-maverick', complex: 'databricks-glm-5-3' })
  const d3 = decideRoute(base({ policy: none, hasImages: true }))
  assert.deepEqual([d3.tier, d3.floors], ['fast', []]) // none has vision: keep the tier
  const noImg = decideRoute(base({ policy: p }))
  assert.deepEqual([noImg.tier, noImg.floors], ['fast', []])
})

test('rule 4 availability: null or no-longer-enabled tier uses balanced, then the default; source tier_unavailable', () => {
  const nul = decideRoute(base({ answer: ans('complex'), policy: policy({ complex: null }) }))
  assert.deepEqual([nul.model, nul.source], ['databricks-claude-sonnet-5-5', 'tier_unavailable'])
  const gone = decideRoute(base({ answer: ans('fast'), policy: policy({ fast: 'databricks-removed' }) }))
  assert.deepEqual([gone.model, gone.source], ['databricks-claude-sonnet-5-5', 'tier_unavailable'])
  const both = decideRoute(base({ answer: ans('fast'), policy: policy({ fast: null, balanced: null }), defaultModel: 'databricks-glm-5-3' }))
  assert.deepEqual([both.model, both.source], ['databricks-glm-5-3', 'tier_unavailable'])
  const balGone = decideRoute(base({ answer: null, policy: policy({ balanced: 'databricks-removed' }), defaultModel: 'databricks-glm-5-3' }))
  assert.equal(balGone.model, 'databricks-glm-5-3')
})

test('rule 5 reasoning: confidence >= 0.5 is taken, else null; fallback is always null', () => {
  const hi = decideRoute(base({ answer: ans('balanced', 0.9, 'medium', 0.5) }))
  assert.deepEqual([hi.requestedReasoning, hi.reasoningEffort, hi.confidence.reasoning], ['medium', 'medium', 0.5])
  const lo = decideRoute(base({ answer: ans('balanced', 0.9, 'medium', 0.49) }))
  assert.deepEqual([lo.requestedReasoning, lo.reasoningEffort], [null, null])
  const fb = decideRoute(base({ answer: null }))
  assert.equal(fb.reasoningEffort, null)
})

test('rule 5 reasoning is clamped through the chosen model (no flag -> null)', () => {
  const noflag = decideRoute(base({ answer: ans('fast', 0.9, 'high'), policy: policy({ fast: 'databricks-llama-4-maverick' }) }))
  assert.deepEqual([noflag.requestedReasoning, noflag.reasoningEffort], ['high', null])
  const flagged = decideRoute(base({ answer: ans('complex', 0.9, 'high') }))
  assert.equal(flagged.reasoningEffort, 'high')
})

test('a low-confidence tier still honours a confident reasoning level on the balanced model', () => {
  const d = decideRoute(base({ answer: ans('complex', 0.3, 'low', 0.9) }))
  assert.deepEqual([d.tier, d.reasoningEffort], ['balanced', 'low'])
})

// ------------------------------------------------------------------ effectiveReasoning

test('effectiveReasoning against the real MODELS flags', () => {
  const flagged = MODELS.filter((m) => m.reasoning)
  assert.ok(flagged.length > 0)
  for (const m of flagged) {
    const levels = m.reasoning!.levels
    for (const l of ['low', 'medium', 'high'] as const) assert.equal(effectiveReasoning(m.id, l), levels.includes(l) ? l : l === 'high' ? levels.at(-1) : effectiveReasoning(m.id, l), m.id)
    const none = effectiveReasoning(m.id, 'none')
    assert.equal(none, levels.includes('none') ? 'none' : levels[0], m.id)
  }
  for (const m of MODELS.filter((x) => !x.reasoning)) for (const l of LEVELS) assert.equal(effectiveReasoning(m.id, l), null, m.id)
  assert.equal(effectiveReasoning('databricks-claude-sonnet-5-5', null), null)
  assert.equal(effectiveReasoning('unknown-endpoint', 'high'), null)
})

test('effectiveReasoning clamps an unprobed level to the nearest probed one (synthetic flags)', () => {
  const m = modelById('databricks-claude-sonnet-5-5') as Loose
  const orig = m.reasoning
  try {
    m.reasoning = { param: 'openai', levels: ['low', 'medium'] }
    assert.equal(effectiveReasoning(m.id, 'high'), 'medium') // highest probed
    assert.equal(effectiveReasoning(m.id, 'none'), 'low') // lowest probed
    m.reasoning = { param: 'openai', levels: ['none', 'low', 'medium', 'high'] }
    assert.equal(effectiveReasoning(m.id, 'none'), 'none')
    m.reasoning = { param: 'openai', levels: ['low', 'high'] }
    assert.equal(effectiveReasoning(m.id, 'medium'), 'low') // not probed: nearest at or below
  } finally {
    m.reasoning = orig
  }
})

// ------------------------------------------------------------------ startModelRoute

const input = (o: Loose = {}): Loose => ({ message: 'hello', recentUserTurns: [], previousArtifact: null, imageCount: 0, fileCount: 0, ...o })

test('200: one request, both questions, a typed answer with usage', async () => {
  stub(async () => json(wire('complex', 0.8, 'high', 0.7)))
  const r = await startModelRoute('tok', input({ previousArtifact: 'deck', imageCount: 2, fileCount: 1 })).answer
  assert.equal(r.status, 'ok')
  assert.equal(r.answer!.tier.choice, 'complex')
  assert.equal(r.answer!.tier.confidence, 0.8)
  assert.equal(r.answer!.reasoning.choice, 'high')
  assert.deepEqual(r.answer!.usage, { input_tokens: 900, output_tokens: 0 })
  assert.equal(calls.length, 1)
  const body = JSON.parse(calls[0]!.init.body)
  assert.equal(body.model, 'system.ai.openjev-qwen35-4b')
  assert.deepEqual(Object.keys(body.questions).sort(), ['reasoning', 'tier'])
  assert.deepEqual(body.questions, routerQuestions())
  assert.equal(body.state.message, 'hello')
  assert.equal(body.state.previous_artifact, 'deck')
  assert.equal(body.state.image_count, 2)
  assert.equal(body.state.file_count, 1)
})

test('state: message truncated to 6000 chars, at most 2 prior user turns within 2000 chars in total, no tool names', async () => {
  stub(async () => json(wire('fast', 0.9, 'none', 0.9)))
  await startModelRoute('t', input({ message: 'a'.repeat(9000), recentUserTurns: ['t1'.repeat(900), 't2'.repeat(900), 't3'.repeat(900)] })).answer
  const s = JSON.parse(calls[0]!.init.body).state
  assert.equal(s.message.length, 6000)
  assert.ok(s.recent_user_turns.length <= 2)
  assert.ok(s.recent_user_turns.join('').length <= 2000)
  assert.equal(JSON.stringify(s).includes('tool'), false)
  assert.equal(s.previous_artifact, 'none')
})

test('MODEL_ROUTER_ENDPOINT overrides the model; empty string is off (unavailable, no fetch)', async () => {
  stub(async () => json(wire('fast', 0.9, 'none', 0.9)))
  process.env.MODEL_ROUTER_ENDPOINT = 'my-endpoint'
  await startModelRoute('t', input()).answer
  assert.equal(JSON.parse(calls[0]!.init.body).model, 'my-endpoint')
  process.env.MODEL_ROUTER_ENDPOINT = ''
  const r = await startModelRoute('t', input()).answer
  assert.deepEqual(r, { status: 'unavailable', answer: null })
  assert.equal(calls.length, 1)
})

test('failures never reject: 5xx and 422 are error, invalid JSON, unknown choice and missing answer are error', async () => {
  const bodies: [string, () => Promise<Response>][] = [
    ['500', async () => json({}, 500)],
    ['422', async () => json({}, 422)],
    ['bad json', async () => new Response('nope')],
    ['network', () => Promise.reject(new TypeError('boom'))],
    ['unknown tier', async () => json(wire('huge', 0.9, 'low', 0.9))],
    ['unknown level', async () => json(wire('fast', 0.9, 'extreme', 0.9))],
    ['missing question', async () => json({ answers: { tier: wire('fast', 0.9, 'low', 0.9).answers.tier } })],
  ]
  for (const [name, fn] of bodies) {
    resetSystemOneForTests()
    stub(fn)
    const r = await startModelRoute('t', input()).answer
    assert.deepEqual(r, { status: 'error', answer: null }, name)
  }
})

test('a choice missing confidence is accepted with confidence 0 (so decideRoute falls back to balanced)', async () => {
  const w: Loose = wire('complex', 0.9, 'high', 0.9)
  delete w.answers.tier.confidence
  stub(async () => json(w))
  const r = await startModelRoute('t', input()).answer
  assert.equal(r.status, 'ok')
  assert.equal(r.answer!.tier.confidence, 0)
  assert.equal(decideRoute(base({ answer: r.answer })).source, 'low_confidence')
})

test('404 parks the endpoint: status unavailable, the second call makes no fetch', async () => {
  stub(async () => json({}, 404))
  assert.equal((await startModelRoute('t', input()).answer).status, 'unavailable')
  assert.equal((await startModelRoute('t', input()).answer).status, 'unavailable')
  assert.equal(calls.length, 1)
})

test('a hung fetch that ignores the signal still settles at the 1 s cap with status timeout', async () => {
  stub(() => new Promise<Response>(() => {}))
  const t0 = performance.now()
  const r = await startModelRoute('t', input()).answer
  const ms = performance.now() - t0
  assert.deepEqual(r, { status: 'timeout', answer: null })
  assert.ok(ms >= ROUTER_TIMEOUT_MS - 50 && ms < ROUTER_TIMEOUT_MS + 1500, `settled in ${ms}ms`)
})

test('a client cancel settles as skipped; an already-aborted signal makes no fetch', async () => {
  stub(() => new Promise<Response>(() => {}))
  const pre = new AbortController()
  pre.abort()
  assert.equal((await startModelRoute('t', input(), pre.signal).answer).status, 'skipped')
  assert.equal(calls.length, 0)
  const c = new AbortController()
  const p = startModelRoute('t', input(), c.signal).answer
  c.abort()
  assert.deepEqual(await p, { status: 'skipped', answer: null })
})

test('an empty message is skipped with no fetch', async () => {
  stub(async () => json(wire('fast', 0.9, 'none', 0.9)))
  assert.deepEqual(await startModelRoute('t', input({ message: '   ' })).answer, { status: 'skipped', answer: null })
  assert.equal(calls.length, 0)
})

// ------------------------------------------------------------------ telemetry

test('modelRouterEvent carries decision metadata only, never message text', () => {
  const d = decideRoute(base({ answer: ans('complex', 0.8, 'high', 0.7) }))
  const e = mr.modelRouterEvent({ mode: 'on', route: 'chat', status: 'ok', ms: 140, answer: ans('complex', 0.8, 'high', 0.7), decision: d, applied: true, explicitModel: false })
  assert.deepEqual(Object.keys(e).sort(), ['applied', 'explicit_model', 'floors', 'mode', 'ms', 'questions', 'reasoning', 'reasoning_confidence', 'route', 'source', 'status', 'tier', 'tier_confidence', 'tier_probabilities'])
  assert.equal(e.tier, 'complex')
  assert.equal(e.questions, 'r1')
  const skipped = mr.modelRouterEvent({ mode: 'shadow', route: 'regenerate', status: 'timeout', ms: null, answer: null, decision: null, applied: false, explicitModel: true })
  assert.deepEqual([skipped.tier, skipped.ms, skipped.tier_confidence], ['', -1, -1])
  assert.doesNotThrow(() => mr.emitModelRouterEvent(e))
})
