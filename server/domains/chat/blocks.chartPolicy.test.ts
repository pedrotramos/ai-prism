// CHART_POLICY and the chart skill (design-charts.md §R.5, CH3): a short core every turn carries, the full reference only on chart or data turns,
// and CHART_SPEC=v1 restoring the old text.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildBlocksInstruction, detectCapabilities, SYSTEM_SKILLS, activeSystemSkills } from './blocks.ts'
import { CHART_TYPES } from '../../../shared/chartSpec.ts'

// `any`: loosely-typed fixtures.
type Json = any

const NONE = { deck: false, spreadsheet: false, chart: false }
const approxTokens = (s: string) => Math.ceil(s.length / 4) // the repo's own estimate (server/llm.ts estimateTokens): ~4 chars per token
const without = (on: string, off: string) => on.slice(0, on.indexOf(off) >= 0 ? on.indexOf(off) : on.length)

function withEnv(name: string, value: string | undefined, fn: () => void) {
  const prev = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  try {
    fn()
  } finally {
    if (prev === undefined) delete process.env[name]
    else process.env[name] = prev
  }
}

test('the policy core is at most 1,200 tokens (chars / 4), with and without candidates, and names every type, the maps included', () => {
  const text = buildBlocksInstruction([], null, NONE)
  const core = text.slice(0, text.indexOf('\nNo momento não há dados tabulares'))
  const tokens = approxTokens(core)
  console.log(`CHART_POLICY core: ${core.length} chars ≈ ${tokens} tokens (chars/4)`)
  assert.ok(tokens <= 1200, `${tokens} tokens`)
  assert.ok(tokens >= 300, 'and it is a real policy, not a stub')
  for (const t of CHART_TYPES) assert.ok(core.includes(`"${t}"`) || core.includes(t), `the core names ${t}`)
  assert.match(core, /"choropleth"/)
  assert.match(core, /"pointmap"/)
  assert.doesNotMatch(core, /Não há mapa geográfico/, 'the old no-map line is gone')
  assert.match(core, /NUNCA responda com blocos de código/, 'the no-code rule stays')
  assert.match(core, /"v":2/)
  assert.match(core, /candidate_N|"ref":"candidate_1"/)
})

test('the policy states the contract: format is optional and the model\'s, the server never changes the choice, and what cannot be drawn becomes a table', () => {
  const core = buildBlocksInstruction([], null, NONE)
  assert.match(core, /opcional/)
  assert.match(core, /nunca troca|nunca altera|não altera/i)
  assert.match(core, /tabela/)
})

test('the chart skill is part of the prompt only on chart or data turns', () => {
  const off = buildBlocksInstruction([], null, NONE)
  const on = buildBlocksInstruction([], null, { ...NONE, chart: true })
  assert.ok(on.length > off.length + 2000, 'the full reference adds a real body')
  assert.ok(on.startsWith(off.slice(0, 500)), 'the core comes first, so the prompt-cache prefix is stable')
  assert.match(on, /Guia de gráficos/)
  assert.doesNotMatch(off, /Guia de gráficos/)
  for (const topic of ['destaque', 'anota', 'eixo', 'legenda', 'título']) assert.match(on, new RegExp(topic, 'i'), topic)
  assert.match(on, /Storytelling|história/i)
})

test('with candidates the skill rides along: a data turn that has chartable data always has the guide', () => {
  const cands = [{ id: 'candidate_1', title: 'Receita', data: { series: [{ name: 'r', data: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }] }] }, descriptors: { shape: 'series', rows: 2, series: 1, labels: 'categorical', signs: 'positive' } }]
  const t = buildBlocksInstruction(cands, null, NONE)
  assert.match(t, /Guia de gráficos/)
  assert.match(t, /candidate_1/)
})

test('callers that pass no caps keep the all-on default, the guide included', () => {
  assert.match(buildBlocksInstruction([], null, null), /Guia de gráficos/)
})

test('detectCapabilities: chart is on for a chart request, for a data request and for a thread that already has a chart; off for plain chat', () => {
  assert.equal(detectCapabilities('olá, tudo bem?', []).chart, false)
  assert.equal(detectCapabilities('explique o que é um monad', []).chart, false)
  assert.equal(detectCapabilities('monte um gráfico de barras da receita', []).chart, true)
  assert.equal(detectCapabilities('make a chart of revenue by region', []).chart, true)
  assert.equal(detectCapabilities('haz un gráfico de ventas por mes', []).chart, true)
  assert.equal(detectCapabilities('analise as vendas por região no último trimestre', []).chart, true, 'a data request')
  const history: Json[] = [{ role: 'assistant', content: 'x', blocks: [{ type: 'chart', v: 2, spec: {} }] }]
  assert.equal(detectCapabilities('agora destaque o Sul', history).chart, true, 'a follow-up edit keeps the guide warm')
  assert.equal(detectCapabilities('olá', [{ role: 'assistant', content: 'x', blocks: [{ type: 'table' }] }]).chart, false)
})

test('the classifier is authoritative for the data intent; a chart word alone still turns the guide on', () => {
  const cls = (data: boolean) => ({ intents: { deck: false, spreadsheet: false, image: false, document: false, data } })
  assert.equal(detectCapabilities('qual foi a receita?', [], { classifier: cls(true) }).chart, true)
  assert.equal(detectCapabilities('qual foi a receita?', [], { classifier: cls(false) }).chart, false)
  assert.equal(detectCapabilities('faça um gráfico', [], { classifier: cls(false) }).chart, true)
})

test('the chart system skill is gated by the chart capability, and its copy is in the catalog', () => {
  const s = SYSTEM_SKILLS.find((x: Json) => x.name === 'chart-generation') as Json
  assert.equal(s.cap, 'chart')
  assert.deepEqual(activeSystemSkills({ chart: true, deck: false }).map((x: Json) => x.name), [], 'chart stays out of the per-turn badge (it is not an artifact)')
})

test('CHART_SPEC=v1 restores the old policy text (v1 shapes, the eight chart kinds) and drops the guide', () => {
  withEnv('CHART_SPEC', 'v1', () => {
    const t = buildBlocksInstruction([], null, { ...NONE, chart: true })
    assert.match(t, /chartType é um de "bar" \| "line" \| "area" \| "pie" \| "pivot" \| "heatmap" \| "scatter" \| "histogram"/)
    assert.doesNotMatch(t, /"v":2/)
    assert.doesNotMatch(t, /Guia de gráficos/)
  })
  withEnv('CHART_SPEC', 'v2', () => assert.match(buildBlocksInstruction([], null, NONE), /"v":2/))
  withEnv('CHART_SPEC', undefined, () => assert.match(buildBlocksInstruction([], null, NONE), /"v":2/))
})

test('CHART_SPEC=v1 also stores v1 blocks (the client renders them forever)', async () => {
  const { extractPrismBlocks } = await import('./blocks.ts')
  withEnv('CHART_SPEC', 'v1', () => {
    const fence = '```prism-block\n' + JSON.stringify({ type: 'chart', chartType: 'bar', title: 'T', series: [{ name: 's', data: [{ label: 'a', value: 1 }] }] }) + '\n```'
    const [b] = extractPrismBlocks(fence).blocks as Json[]
    assert.equal(b.chartType, 'bar')
    assert.equal(b.v, undefined)
    assert.equal(b.title, 'T')
    assert.deepEqual(b.series, [{ name: 's', data: [{ label: 'a', value: 1 }] }])
  })
})

void without

test('the map types are in the policy with their data shape, and in the skill with when each fits (the model chooses; the server never substitutes)', () => {
  const core = buildBlocksInstruction([], null, NONE)
  assert.match(core, /"geo":\[\["SP",\d+\]/, 'choropleth rows: [region, value]')
  assert.match(core, /\[lat,lng,value/, 'pointmap rows: [lat, lng, value, label?]')
  const on = buildBlocksInstruction([], null, { ...NONE, chart: true })
  const skill = on.slice(on.indexOf('Guia de gráficos'))
  assert.match(skill, /choropleth/)
  assert.match(skill, /pointmap/)
  assert.match(skill, /80%/, 'the skill says a map needs the regions to resolve, else it becomes a table')
})
