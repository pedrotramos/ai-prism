// Model catalog refresh (D147): the newest model of each family is on by default, the superseded versions stay curated but
// OFF, and an id that is no longer curated at all still resolves (old chats / settings keep working).
// Flags below come from live probes on the gateway (fe-vm-lojinha-do-tio-pedro, 2026-12-14); see the PR body.
//   node --test server/modelCatalog.refresh.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABRICKS_HOST = 'https://gateway.invalid'
const { MODELS, modelById } = (await import('./llm.ts')) as Record<string, any>
const { recommendedModelIds } = await import('./serving.ts')
const { DEFAULT_MEDIA_MODEL } = await import('./domains/chat/transcribe.ts')

// older id -> the newer one of the same family/tier that replaced it
const SUPERSEDED: Record<string, string> = {
  'databricks-claude-sonnet-5': 'databricks-claude-sonnet-5-6',
  'databricks-claude-sonnet-5-5': 'databricks-claude-sonnet-5-6',
  'databricks-claude-opus-5': 'databricks-claude-opus-5-6',
  'databricks-claude-opus-5-5': 'databricks-claude-opus-5-6',
  'databricks-claude-fable-5': 'databricks-claude-fable-5-1',
  'databricks-claude-haiku-4-5': 'databricks-claude-haiku-5-5',
  'databricks-gpt-5-6-luna': 'databricks-gpt-6-luna',
  'databricks-gpt-5-6-terra': 'databricks-gpt-6-1-terra',
  'databricks-gpt-5-6-sol': 'databricks-gpt-6-1-sol',
  'databricks-gemini-3-6-flash': 'databricks-gemini-3-8-flash',
  'databricks-glm-5-2': 'databricks-glm-5-3',
}

test('a superseded model is never in the default list but stays curated (flags + price) for chats that use it', () => {
  const defaults = recommendedModelIds(null)
  for (const [old, next] of Object.entries(SUPERSEDED)) {
    const m = MODELS.find((x: any) => x.id === old)
    assert.ok(m, `${old} stays curated`)
    assert.equal(m.defaultOn, false, `${old} is off by default`)
    assert.ok(!defaults.includes(old), `${old} not recommended`)
    assert.ok(defaults.includes(next), `${next} (its successor) is on by default`)
    assert.equal(modelById(old).label, m.label, `${old} still resolves to its curated entry`)
  }
})

test('an id that is not curated at all still resolves with safe flags (never throws, never 400s)', () => {
  const m = modelById('databricks-claude-opus-4-1')
  assert.equal(m.id, 'databricks-claude-opus-4-1')
  assert.equal(m.noTemperature, true)
  assert.equal(m.streamUsage, false)
  assert.equal(modelById('').id, MODELS[0].id, 'no id falls back to the default model')
})

test('Grok 4.7 (newest xAI endpoint): probed flags, list price from docs.grok.com/developers/pricing', () => {
  const m = MODELS.find((x: any) => x.id === 'databricks-grok-4-7')
  assert.ok(m, 'curated')
  assert.equal(m.provider, 'xAI')
  assert.deepEqual([m.in, m.out], [2, 6])
  assert.equal(m.vision, true)
  assert.equal(m.streamUsage, true)
  assert.ok(!m.noTemperature, 'the endpoint accepts a custom temperature')
  assert.ok(!m.reasoning, 'reasoning_effort is validated but has no demonstrable effect (163 vs 171 tokens low/high): not flagged')
  assert.equal(m.maxOut, 32768)
  assert.ok(recommendedModelIds(null).includes('databricks-grok-4-7'))
})

test('the media (audio/video) default is the newest Gemini Flash, not a superseded one', () => {
  assert.equal(DEFAULT_MEDIA_MODEL, 'databricks-gemini-3-8-flash')
})

test('no default-on model is superseded by another default-on model of its family (the list has one newest per tier)', () => {
  const on = MODELS.filter((m: any) => m.defaultOn !== false && !m.modality).map((m: any) => m.id)
  for (const old of Object.keys(SUPERSEDED)) assert.ok(!on.includes(old), old)
})
