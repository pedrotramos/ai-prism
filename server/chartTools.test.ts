// update_chart (design-charts §R.5, ADR-C12, CH4): a format-only merge patch over the stored spec of a chart of THIS chat. The data has no channel
// into the tool; the result is a NEW block with `derivedFrom`, staged like every tool-made artifact; every kind of "not mine" is the same not-found.
//   node --test server/chartTools.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { applyChartEdit, isChatChartId, knownCharts, UPDATE_CHART_NOT_FOUND, readChatChartTx } from './chartTools.ts'
import { artifactToolDefs, invokeArtifactTool, knownArtifacts } from './domains/artifacts/artifactTools.ts'
import { createArtifactStage, applyStagedArtifacts } from './domains/artifacts/artifactPersist.ts'
import { extractPrismBlocks } from './domains/chat/blocks.ts'
import type { ChartSpec } from '../shared/chartSpec.ts'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const pt = (label: string, value: number) => ({ label, value })
const SPEC: ChartSpec = {
  v: 2,
  type: 'bar',
  data: { series: [{ name: 'Receita', data: [pt('Norte', 10), pt('Sul', 30), pt('Leste', 20)] }] },
  format: { title: 'Sul lidera', labels: { show: 'all' }, annotations: [{ kind: 'line', axis: 'y', value: 15, label: 'meta' }], legend: { position: 'none' } },
}
const BLOCK = { type: 'chart', v: 2, spec: SPEC, chartId: 'c:41:0' }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// ------------------------------------------------------------- applyChartEdit

test('merge patch: a key is merged, null deletes it, an array replaces whole, the rest is untouched', () => {
  const r = applyChartEdit(SPEC, { format: { title: 'Novo título', labels: null, annotations: [{ kind: 'line', axis: 'y', value: 25 }], legend: { position: 'top' } } }) as Loose
  assert.equal(r.ok, true, JSON.stringify(r))
  const f = r.spec.format
  assert.equal(f.title, 'Novo título')
  assert.ok(!('labels' in f), 'null deleted the key')
  assert.deepEqual(f.annotations, [{ kind: 'line', axis: 'y', value: 25 }], 'the array was replaced, not merged')
  assert.deepEqual(f.legend, { position: 'top' })
})

test('merge patch recurses into objects: one axis field changes, its siblings stay', () => {
  const base: ChartSpec = { ...SPEC, format: { axes: { y: { title: 'R$', zero: true }, x: { title: 'Região' } } } }
  const r = applyChartEdit(base, { format: { axes: { y: { title: null, scale: 'linear' } } } }) as Loose
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual(r.spec.format.axes.x, { title: 'Região' })
  assert.equal(r.spec.format.axes.y.zero, true)
  assert.equal(r.spec.format.axes.y.scale, 'linear')
  assert.ok(!('title' in r.spec.format.axes.y))
})

test('the data is byte-identical after any accepted patch, and the input is never mutated', () => {
  const before = JSON.stringify(SPEC)
  for (const patch of [{ format: { title: 'x' } }, { format: { labels: null } }, { type: 'line' as const }, { type: 'area' as const, format: { stack: 'stacked' as const } }]) {
    const r = applyChartEdit(SPEC, patch) as Loose
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.ok(same(r.spec.data, SPEC.data), 'data byte-identical')
  }
  assert.equal(JSON.stringify(SPEC), before)
})

test('a `data` key is refused with unknown_key (inside the format, or beside it), and nothing is applied', () => {
  const inFormat = applyChartEdit(SPEC, { format: { data: { series: [] } } } as Loose) as Loose
  assert.equal(inFormat.ok, false)
  assert.ok(inFormat.issues.some((i: Loose) => i.code === 'unknown_key'))
  const beside = applyChartEdit(SPEC, { format: { title: 'x' }, data: { series: [] } } as Loose) as Loose
  assert.equal(beside.ok, false)
  assert.deepEqual(beside.issues.map((i: Loose) => i.code), ['unknown_key'])
  assert.equal(beside.issues[0].path, 'data')
  assert.equal(JSON.stringify(beside).includes('Receita'), false, 'an issue never carries the data')
})

test('an unknown format key or a bad enum is refused rather than silently dropped', () => {
  for (const format of [{ colour: 'red' }, { legend: { position: 'middle' } }, { orientation: 'diagonal' }]) {
    const r = applyChartEdit(SPEC, { format } as Loose) as Loose
    assert.equal(r.ok, false, JSON.stringify(format))
    assert.ok(r.issues.every((i: Loose) => i.code === 'unknown_key'))
  }
})

test('a type that does not fit the data is refused with the types that do fit', () => {
  const r = applyChartEdit(SPEC, { type: 'sankey' }) as Loose
  assert.equal(r.ok, false)
  assert.ok(Array.isArray(r.compatible_types) && r.compatible_types.includes('bar') && r.compatible_types.includes('line'))
  assert.ok(!r.compatible_types.includes('sankey'))
  const unknown = applyChartEdit(SPEC, { type: 'radar' } as Loose) as Loose
  assert.equal(unknown.ok, false)
  assert.ok(unknown.issues.some((i: Loose) => i.code === 'unknown_type'))
})

test('a type that fits is applied, and the format the old type had is kept as written (the server chooses nothing)', () => {
  const r = applyChartEdit(SPEC, { type: 'line' }) as Loose
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.spec.type, 'line')
  assert.equal(r.spec.format.title, 'Sul lidera')
})

test('an empty edit, a non-object format and extra top-level keys are refused', () => {
  assert.equal((applyChartEdit(SPEC, {}) as Loose).ok, false)
  assert.equal((applyChartEdit(SPEC, { format: 'bold' } as Loose) as Loose).ok, false)
  assert.equal((applyChartEdit(SPEC, { format: [1] } as Loose) as Loose).ok, false)
  assert.equal((applyChartEdit(SPEC, { format: {}, series: [] } as Loose) as Loose).ok, false)
})

test('a patch cannot reach the prototype', () => {
  const evil = JSON.parse('{"format":{"axes":{"__proto__":{"polluted":true}},"__proto__":{"polluted":true}}}')
  const r = applyChartEdit(SPEC, evil) as Loose
  assert.equal(({} as Loose).polluted, undefined)
  assert.equal(r.ok, false)
})

// ------------------------------------------------------------- knownCharts

test('knownCharts lists the stamped, drawable chart blocks of the history, newest first, bounded, with title and type', () => {
  const fatal = { type: 'chart', v: 2, fatal: true, chartId: 'c:9:0', spec: { v: 2, type: 'table', data: { series: [] } } }
  const history = [
    { id: '41', blocks: [BLOCK, { type: 'table' }] },
    { id: '42', blocks: [fatal, { type: 'chart', v: 2, spec: { ...SPEC, format: undefined }, chartId: 'c:42:1' }] },
    { id: '43', blocks: [{ type: 'chart', v: 2, spec: SPEC }] }, // not stamped yet: not addressable
    { id: '44', blocks: null },
  ]
  assert.deepEqual(knownCharts(history), [
    { id: 'c:42:1', title: '', type: 'bar' },
    { id: 'c:41:0', title: 'Sul lidera', type: 'bar' },
  ])
  const many = Array.from({ length: 20 }, (_, i) => ({ blocks: [{ ...BLOCK, chartId: `c:${i}:0` }] }))
  assert.equal(knownCharts(many).length, 8)
  assert.deepEqual(knownCharts(undefined as Loose), [])
})

test('knownArtifacts carries the charts, and the other three kinds are as before', () => {
  assert.deepEqual(knownArtifacts(undefined), { deck: [], spreadsheet: [], document: [], chart: [] })
  assert.equal(knownArtifacts([{ blocks: [BLOCK] }]).chart[0]?.id, 'c:41:0')
})

// ------------------------------------------------------------- the tool

const defs = (known: Loose) => artifactToolDefs({ known }).map((d) => d.def.function.name)

test('update_chart exists only when the chat has a chart, needs no artifact capability, and has no data parameter', () => {
  assert.deepEqual(defs({}), [])
  assert.deepEqual(defs({ chart: [] }), [])
  assert.deepEqual(defs({ chart: [{ id: 'c:41:0', title: 'Sul lidera', type: 'bar' }] }), ['update_chart'])
  const d = artifactToolDefs({ known: { chart: [{ id: 'c:41:0', title: 'Sul "lidera"', type: 'bar' }] } })[0]!
  assert.match(d.def.function.description, /c:41:0/)
  assert.match(d.def.function.description, /bar/)
  const params = d.def.function.parameters as Loose
  assert.deepEqual(Object.keys(params.properties).sort(), ['chart_id', 'format', 'type'])
  assert.deepEqual(params.required, ['chart_id'])
})

function harness(stored: Loose = SPEC) {
  const reads: unknown[][] = []
  const deps = {
    readChart: async (email: string, token: unknown, sessionId: unknown, id: string) => {
      reads.push([email, sessionId, id])
      return id === 'c:41:0' ? stored : null
    },
  } as Loose
  const stage = createArtifactStage()
  const ctx = { email: 'a@test.invalid', sessionId: '7', toolCallId: 'tc1', artifacts: stage } as Loose
  const resolver = artifactToolDefs({ known: { chart: [{ id: 'c:41:0', title: 't', type: 'bar' }] } })[0]!.resolver
  return { deps, ctx, stage, resolver, reads }
}

test('update_chart stages ONE new chart block with derivedFrom and the patched format; the old block is not touched', async () => {
  const h = harness()
  const r = await invokeArtifactTool('tok', h.resolver, { chart_id: 'c:41:0', format: { title: 'Sul vence', labels: null } }, h.ctx, h.deps)
  assert.deepEqual(h.reads, [['a@test.invalid', '7', 'c:41:0']], 'read through the owner and chat scope')
  assert.equal(JSON.parse(r.resultText.slice(r.resultText.indexOf('{'), r.resultText.lastIndexOf('}') + 1)).ok, true)
  assert.equal(h.stage.size, 1)
  const [b] = h.stage.entries()
  assert.equal(b!.block.type, 'chart')
  assert.equal(b!.block.derivedFrom, 'c:41:0')
  assert.equal((b!.block.spec as Loose).format.title, 'Sul vence')
  assert.ok(same((b!.block.spec as Loose).data, SPEC.data))
  assert.equal(SPEC.format!.title, 'Sul lidera', 'the stored spec was not mutated')
})

test('the staged block reaches the answer as a chart block with derivedFrom, and only a SERVER-staged fence can carry it', async () => {
  const h = harness()
  await invokeArtifactTool('tok', h.resolver, { chart_id: 'c:41:0', format: { title: 'Sul vence' } }, h.ctx, h.deps)
  const text = applyStagedArtifacts('Pronto. {{toolcall:tc1}}', h.stage)
  const out = extractPrismBlocks(text, [], undefined, [], {}, h.stage.stagedFences())
  const chart = out.blocks.find((b: Loose) => b.type === 'chart') as Loose
  assert.ok(chart, 'a chart block')
  assert.equal(chart.derivedFrom, 'c:41:0')
  assert.equal(chart.spec.format.title, 'Sul vence')
  assert.ok(same(chart.spec.data, SPEC.data))
  // the same fence typed by the model (no server record) is a chart with no provenance
  const typed = extractPrismBlocks('```prism-block\n' + JSON.stringify({ type: 'chart', v: 2, spec: SPEC, derivedFrom: 'c:41:0' }) + '\n```')
  assert.equal((typed.blocks[0] as Loose).derivedFrom, undefined)
})

test('a restyle is not dropped as a duplicate of the chart the same answer already wrote (same type and data)', async () => {
  const h = harness()
  await invokeArtifactTool('tok', h.resolver, { chart_id: 'c:41:0', format: { title: 'Sul vence' } }, h.ctx, h.deps)
  const model = '```prism-block\n' + JSON.stringify({ type: 'chart', v: 2, spec: SPEC }) + '\n```\n'
  const text = applyStagedArtifacts(model + '{{toolcall:tc1}}', h.stage)
  const out = extractPrismBlocks(text, [], undefined, [], {}, h.stage.stagedFences())
  assert.equal(out.blocks.filter((b: Loose) => b.type === 'chart').length, 2)
  assert.equal(out.blocks.filter((b: Loose) => b.derivedFrom).length, 1)
})

test('the same chart edited twice in one answer keeps the latest, not two blocks', async () => {
  const h = harness()
  await invokeArtifactTool('tok', h.resolver, { chart_id: 'c:41:0', format: { title: 'um' } }, h.ctx, h.deps)
  await invokeArtifactTool('tok', h.resolver, { chart_id: 'c:41:0', format: { title: 'dois' } }, { ...h.ctx, toolCallId: 'tc2' }, h.deps)
  assert.equal(h.stage.size, 1)
  assert.equal(((h.stage.entries()[0]!.block as Loose).spec).format.title, 'dois')
})

test('refusals reach the model as an error carrying the issues and compatible_types, and stage nothing', async () => {
  const h = harness()
  await assert.rejects(
    invokeArtifactTool('tok', h.resolver, { chart_id: 'c:41:0', format: { data: {} } }, h.ctx, h.deps),
    (e: Loose) => /unknown_key/.test(e.message) && !/Receita/.test(e.message)
  )
  await assert.rejects(invokeArtifactTool('tok', h.resolver, { chart_id: 'c:41:0', type: 'sankey' }, h.ctx, h.deps), (e: Loose) => /compatible_types/.test(e.message) && /"line"/.test(e.message))
  assert.equal(h.stage.size, 0)
})

test('a missing, foreign, other-chat, deleted or malformed id is the SAME not-found, and a malformed id never reaches the database', async () => {
  const h = harness()
  const messages = new Set<string>()
  for (const id of ['c:41:9', 'c:999:0', 'c:41', 'x', '', 'c:41:0; DROP TABLE chat_messages', 's:1:Sheet1:0', 'c:-1:0', `c:${'9'.repeat(30)}:0`, 7, null, { a: 1 }]) {
    await assert.rejects(invokeArtifactTool('tok', h.resolver, { chart_id: id, format: { title: 'x' } }, h.ctx, h.deps), (e: Loose) => {
      messages.add(e.message)
      return e.status === 404
    })
  }
  assert.deepEqual([...messages], [UPDATE_CHART_NOT_FOUND])
  assert.ok(h.reads.every(([, , id]) => /^c:\d+:\d+$/.test(String(id))), 'only well-formed ids are looked up')
  assert.equal(h.stage.size, 0)
})

test('a chart the read does not return (a stored table fallback is never returned) is the same not-found', async () => {
  const h = harness(null)
  await assert.rejects(invokeArtifactTool('tok', h.resolver, { chart_id: 'c:41:0', format: { title: 'x' } }, h.ctx, h.deps), (e: Loose) => e.message === UPDATE_CHART_NOT_FOUND)
})

test('nulling EVERY known format key is a plain deletion (the key probe never refuses a real key)', () => {
  const keys = ['title', 'subtitle', 'source', 'caption', 'orientation', 'stack', 'curve', 'markers', 'axes', 'series', 'labels', 'legend', 'sort', 'highlight', 'annotations', 'numbers', 'locale', 'color', 'interaction', 'totals', 'bins', 'valueLabel', 'view']
  const patch = Object.fromEntries(keys.map((k) => [k, null]))
  const r = applyChartEdit(SPEC, { format: patch }) as Loose
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.ok(!r.spec.format || Object.keys(r.spec.format).length === 0)
  const axes = applyChartEdit({ ...SPEC, format: { axes: { y: { title: 'R$' } } } }, { format: { axes: { y: { title: null, scale: null, min: null, max: null, zero: null, ticks: null, format: null, reverse: null, hidden: null, grid: null } } } }) as Loose
  assert.equal(axes.ok, true, JSON.stringify(axes))
})

test('ids up to the BIGINT maximum are addressable; one past it, or malformed, is not', () => {
  assert.equal(isChatChartId('c:9223372036854775807:0'), true)
  assert.equal(isChatChartId('c:9223372036854775808:0'), false)
  assert.equal(isChatChartId('c:9999999999999999999:0'), false)
  assert.equal(isChatChartId(`c:${'9'.repeat(20)}:0`), false)
})

test('an unknown key is refused even when its value is null, at any depth (the deletion never hides a key)', () => {
  for (const format of [{ colour: null }, { labels: { colour: null } }, { axes: { y: { colour: null } } }, { title: 'x', data: null }]) {
    const r = applyChartEdit(SPEC, { format } as Loose) as Loose
    assert.equal(r.ok, false, JSON.stringify(format))
    assert.ok(r.issues.some((i: Loose) => i.code === 'unknown_key'), JSON.stringify(format))
  }
})

// --- merged from chartTools.qa.red.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('qa.red', () => {
const stored = {
  v: 2 as const,
  type: 'bar' as const,
  data: { series: [{ name: 'S', data: [{ label: 'A', value: 1 }] }] },
  format: { title: 'Old', axes: { y: { title: 'Y', zero: true } } },
}

test('a null-valued data key at the format root is still refused', () => {
  const result = applyChartEdit(stored, { format: { data: null } })
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.code === 'unknown_key'))
})

test('a null-valued data key cannot accompany a valid format edit', () => {
  const result = applyChartEdit(stored, { format: { title: 'New', data: null } })
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.code === 'unknown_key'))
})

test('a nested null-valued data key is still refused', () => {
  const result = applyChartEdit(stored, { format: { axes: { y: { data: null } } } })
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.code === 'unknown_key'))
})

test('a BIGINT-valid 19-digit message id is accepted', () => {
  assert.equal(isChatChartId('c:9223372036854775807:0'), true)
})

test('a BIGINT-valid 19-digit session id can read its chart', async () => {
  const client = {
    query: async () => ({ rows: [{ blocks: [{ type: 'chart', v: 2, spec: stored, chartId: 'c:41:0' }] }] }),
  }
  const result = await readChatChartTx(client as never, 'a@test.invalid', '9223372036854775807', 'c:41:0')
  assert.deepEqual(result, stored)
})
})
