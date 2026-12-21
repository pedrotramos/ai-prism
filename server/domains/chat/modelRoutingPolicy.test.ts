// The smart-routing policy (v2-scope routing T2): app_settings['model_routing'] = { mode, tiers }.
//   node --test server/domains/chat/modelRoutingPolicy.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_ROUTING_POLICY, MODEL_ROUTING_KEY, effectiveMode, normalizeRoutingPolicy, validateRoutingPatch } from './modelRoutingPolicy.ts'
import type { ModelRoutingPolicy } from './modelRoutingPolicy.ts'

const ENABLED = new Set(['chat-big', 'chat-mid', 'chat-small'])
const FULL = { complex: 'chat-big', balanced: 'chat-mid', fast: 'chat-small' }

test('the key and the default are exactly the design: shadow, no tier set', () => {
  assert.equal(MODEL_ROUTING_KEY, 'model_routing')
  assert.deepEqual(DEFAULT_ROUTING_POLICY, { mode: 'shadow', tiers: { complex: null, balanced: null, fast: null } })
})

test('normalizeRoutingPolicy: an absent or malformed stored value reads as the default', () => {
  for (const raw of [undefined, null, 'on', 7, [], [1], true]) assert.deepEqual(normalizeRoutingPolicy(raw), DEFAULT_ROUTING_POLICY, JSON.stringify(raw))
  const out = normalizeRoutingPolicy(undefined)
  assert.notEqual(out, DEFAULT_ROUTING_POLICY, 'a fresh object: callers cannot mutate the default')
  assert.notEqual(out.tiers, DEFAULT_ROUTING_POLICY.tiers)
})

test('normalizeRoutingPolicy: each key is valid or its default; unknown keys are dropped', () => {
  assert.deepEqual(normalizeRoutingPolicy({ mode: 'on', tiers: FULL }), { mode: 'on', tiers: FULL })
  assert.equal(normalizeRoutingPolicy({ mode: 'turbo', tiers: FULL }).mode, 'shadow')
  assert.deepEqual(normalizeRoutingPolicy({ mode: 'off', tiers: { complex: 5, balanced: '', fast: 'x', extra: 'y' } }), { mode: 'off', tiers: { complex: null, balanced: null, fast: 'x' } })
  assert.deepEqual(normalizeRoutingPolicy({ mode: 'off', tiers: 'oops' }), { mode: 'off', tiers: DEFAULT_ROUTING_POLICY.tiers })
  assert.deepEqual(Object.keys(normalizeRoutingPolicy({ mode: 'off', evil: 1 })).sort(), ['mode', 'tiers'])
})

test('normalizeRoutingPolicy: a stored "on" without all three tiers cannot turn routing on (reads as shadow)', () => {
  const p = normalizeRoutingPolicy({ mode: 'on', tiers: { complex: 'a', balanced: null, fast: 'c' } })
  assert.equal(p.mode, 'shadow')
  assert.deepEqual(p.tiers, { complex: 'a', balanced: null, fast: 'c' })
})

test('validateRoutingPatch: a valid body returns the policy; the same id may fill several tiers', () => {
  assert.deepEqual(validateRoutingPatch({ mode: 'on', tiers: FULL }, ENABLED), { policy: { mode: 'on', tiers: FULL } })
  const same = { complex: 'chat-big', balanced: 'chat-big', fast: 'chat-big' }
  assert.deepEqual(validateRoutingPatch({ mode: 'on', tiers: same }, ENABLED), { policy: { mode: 'on', tiers: same } })
})

test('validateRoutingPatch: off and shadow accept partial or empty tiers (a missing tier is null)', () => {
  assert.deepEqual(validateRoutingPatch({ mode: 'shadow', tiers: { balanced: 'chat-mid' } }, ENABLED), { policy: { mode: 'shadow', tiers: { complex: null, balanced: 'chat-mid', fast: null } } })
  assert.deepEqual(validateRoutingPatch({ mode: 'off' }, ENABLED), { policy: { mode: 'off', tiers: { complex: null, balanced: null, fast: null } } })
  assert.deepEqual(validateRoutingPatch({ mode: 'off', tiers: { complex: null, balanced: null, fast: null } }, ENABLED), { policy: { mode: 'off', tiers: DEFAULT_ROUTING_POLICY.tiers } })
})

test('validateRoutingPatch: invalid_mode', () => {
  for (const body of [null, undefined, 'on', [], {}, { mode: 'turbo' }, { mode: 1 }, { tiers: FULL }]) {
    assert.deepEqual(validateRoutingPatch(body, ENABLED), { error: 'invalid_mode' }, JSON.stringify(body))
  }
})

test('validateRoutingPatch: unknown_model (not enabled, not a string, a tiers value of the wrong shape)', () => {
  assert.deepEqual(validateRoutingPatch({ mode: 'shadow', tiers: { complex: 'nope' } }, ENABLED), { error: 'unknown_model' })
  assert.deepEqual(validateRoutingPatch({ mode: 'shadow', tiers: { fast: 7 } }, ENABLED), { error: 'unknown_model' })
  assert.deepEqual(validateRoutingPatch({ mode: 'shadow', tiers: 'x' }, ENABLED), { error: 'unknown_model' })
  assert.deepEqual(validateRoutingPatch({ mode: 'on', tiers: { ...FULL, fast: 'disabled-model' } }, ENABLED), { error: 'unknown_model' })
})

test('validateRoutingPatch: image_model for an image-generation endpoint', () => {
  assert.deepEqual(validateRoutingPatch({ mode: 'shadow', tiers: { fast: 'databricks-gemini-3-1-flash-image' } }, ENABLED), { error: 'image_model' })
})

test('validateRoutingPatch: tiers_incomplete only for mode on, after the models were checked', () => {
  assert.deepEqual(validateRoutingPatch({ mode: 'on', tiers: { complex: 'chat-big', balanced: 'chat-mid' } }, ENABLED), { error: 'tiers_incomplete' })
  assert.deepEqual(validateRoutingPatch({ mode: 'on' }, ENABLED), { error: 'tiers_incomplete' })
  assert.deepEqual(validateRoutingPatch({ mode: 'on', tiers: { complex: 'nope' } }, ENABLED), { error: 'unknown_model' }, 'the bad model is reported first')
})

test('validateRoutingPatch: JSON-parsed __proto__ / constructor keys are never copied', () => {
  const body = JSON.parse('{"mode":"off","__proto__":{"mode":"on"},"constructor":{"prototype":{"x":1}},"tiers":{"__proto__":{"fast":"chat-small"},"constructor":"chat-big"}}')
  const r = validateRoutingPatch(body, ENABLED) as { policy: ModelRoutingPolicy }
  assert.deepEqual(r, { policy: { mode: 'off', tiers: { complex: null, balanced: null, fast: null } } })
  assert.equal(({} as Record<string, unknown>).x, undefined)
})

test('validateRoutingPatch never trusts keys it does not own', () => {
  const r = validateRoutingPatch({ mode: 'off', tiers: { ...FULL, bogus: 'x' }, admin: true }, ENABLED) as { policy: ModelRoutingPolicy }
  assert.deepEqual(Object.keys(r.policy).sort(), ['mode', 'tiers'])
  assert.deepEqual(Object.keys(r.policy.tiers).sort(), ['balanced', 'complex', 'fast'])
})

test('effectiveMode: MODEL_ROUTER=off forces off; anything else lets the setting decide', () => {
  const on: ModelRoutingPolicy = { mode: 'on', tiers: FULL }
  assert.equal(effectiveMode(on, { MODEL_ROUTER: 'off' }), 'off')
  assert.equal(effectiveMode({ ...on, mode: 'shadow' }, { MODEL_ROUTER: 'off' }), 'off')
  for (const v of [undefined, '', 'on', 'OFF2', 'shadow', '0']) assert.equal(effectiveMode(on, { MODEL_ROUTER: v }), 'on', String(v))
  assert.equal(effectiveMode({ ...on, mode: 'shadow' }, {}), 'shadow')
  assert.equal(effectiveMode({ ...on, mode: 'off' }, {}), 'off')
})

// ---- the views the routes share ----
import { routingAvailable, tierStatuses, resolveTiers } from './modelRoutingPolicy.ts'
const CATALOG = [
  { id: 'chat-big', label: 'Big', vision: true },
  { id: 'chat-mid', label: 'Mid', vision: true },
  { id: 'chat-small', label: 'Small', vision: false },
]

test('resolveTiers: id + label for tiers that point at an enabled model, null otherwise', () => {
  assert.deepEqual(resolveTiers({ mode: 'on', tiers: { ...FULL, fast: 'gone' } }, CATALOG), { complex: { id: 'chat-big', label: 'Big' }, balanced: { id: 'chat-mid', label: 'Mid' }, fast: null })
  assert.deepEqual(resolveTiers(DEFAULT_ROUTING_POLICY, CATALOG), { complex: null, balanced: null, fast: null })
})

test('tierStatuses: ok | unset | disabled | no_vision (informational)', () => {
  assert.deepEqual(tierStatuses({ mode: 'shadow', tiers: { complex: 'chat-big', balanced: null, fast: 'chat-small' } }, CATALOG), { complex: 'ok', balanced: 'unset', fast: 'no_vision' })
  assert.deepEqual(tierStatuses({ mode: 'shadow', tiers: { complex: 'removed', balanced: 'chat-mid', fast: 'chat-small' } }, CATALOG).complex, 'disabled')
})

test('routingAvailable: only when the effective mode is on AND all three tiers resolve to enabled models', () => {
  const on: ModelRoutingPolicy = { mode: 'on', tiers: FULL }
  assert.equal(routingAvailable(on, CATALOG, {}), true)
  assert.equal(routingAvailable(on, CATALOG, { MODEL_ROUTER: 'off' }), false)
  assert.equal(routingAvailable({ ...on, mode: 'shadow' }, CATALOG, {}), false)
  assert.equal(routingAvailable({ ...on, mode: 'off' }, CATALOG, {}), false)
  assert.equal(routingAvailable({ ...on, tiers: { ...FULL, balanced: 'removed' } }, CATALOG, {}), false)
  assert.equal(routingAvailable({ ...on, tiers: { ...FULL, fast: null } }, CATALOG, {}), false)
})
