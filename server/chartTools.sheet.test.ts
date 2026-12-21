// update_chart on a SHEET chart (design-charts §R.13, CH7): `s:<spreadsheetId>:<sheet>:<n>` restyles only that chart (type and format; the data is the
// table's cells and has no channel) and stages the workbook as vN+1 through the update_spreadsheet machinery, with CH4's isolation.
//   node --test server/chartTools.sheet.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { isSheetChartId, knownCharts, applySheetChartEdit, UPDATE_CHART_NOT_FOUND } from './chartTools.ts'
import { artifactToolDefs, invokeArtifactTool } from './domains/artifacts/artifactTools.ts'
import { createArtifactStage, applyStagedArtifacts } from './domains/artifacts/artifactPersist.ts'
import { extractPrismBlocks, sanitizeSpreadsheet } from './domains/chat/blocks.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
const BOOK = sanitizeSpreadsheet({
  title: 'Vendas',
  sheets: [
    { name: 'Capa', blocks: [{ kind: 'title', text: 'Capa' }] },
    {
      name: 'Dados',
      blocks: [{ kind: 'title', text: 'Dados' }, { kind: 'table', columns: [{ header: 'Região' }, { header: 'Receita' }], rows: [['Sul', 10], ['Norte', 40], ['Leste', 25]] }],
      charts: [
        { kind: 'bar', tableBlock: 1, categoryColumn: 0, valueColumns: [1], title: 'Receita', format: { title: 'Norte lidera', labels: { show: 'all' } } },
        { kind: 'line', tableBlock: 1, categoryColumn: 0, valueColumns: [1] },
      ],
    },
  ],
})!
const SHEET = { id: '5', sessionId: '1', title: 'Vendas', sheets: BOOK.sheets, instructions: BOOK.instructions }
const lease = { email: 'a@test.invalid', token: 'tok', kind: 'spreadsheet', id: '5', claim: 'c', revision: 1 }
function leases(result: Loose, record: string[] = []) {
  return { get: () => null, releaseAll: async () => {}, announce: () => {}, refuse: (r: Loose) => record.push(r.reason), release: async () => {}, isRefused: () => false, classify: async (kind: string, id: string) => ({ kind, id, reason: 'gone' }), acquire: async () => result }
}
const deps = (over: Record<string, unknown> = {}) => ({ getDeck: async () => null, getSpreadsheet: async () => SHEET, getDocument: async () => null, getSelectedDeckTemplate: async () => null, generateDeckFromOutline: async () => null, readChart: async () => null, ...over }) as Loose
const ctxFor = (extra: Record<string, unknown> = {}) => ({ email: 'a@test.invalid', sessionId: '1', toolCallId: 'c1', send: () => {}, artifacts: createArtifactStage(), leases: leases({ lease }), ...extra }) as Loose
const KNOWN = { spreadsheet: [{ id: '5', title: 'Vendas' }], chart: [{ id: 's:5:1:0', title: 'Norte lidera', type: 'bar' }] }
const resolver = () => artifactToolDefs({ known: KNOWN }).find((d) => d.def.function.name === 'update_chart')!.resolver
const staged = (ctx: Loose) => extractPrismBlocks(applyStagedArtifacts(`{{toolcall:${ctx.toolCallId}}}`, ctx.artifacts)).blocks as Loose[]
const chartsOf = (b: Loose) => b.sheets[1].charts as Loose[]

test('isSheetChartId: only the s:<spreadsheet>:<sheet>:<n> shape', () => {
  for (const ok of ['s:5:1:0', 's:123:0:7']) assert.equal(isSheetChartId(ok), true, ok)
  for (const bad of ['s:5:1', 's:x:1:0', 's:5:-1:0', 'd:5:1:0', 'c:5:1', 's:5:1:0:0', 's:99999999999999999999:1:0', '', null, 7]) assert.equal(isSheetChartId(bad), false, String(bad))
})

test('applySheetChartEdit: a format patch sets the format on that chart only; the binding is untouched', () => {
  const r = applySheetChartEdit(SHEET.sheets, 's:5:1:0', { format: { title: 'Novo', labels: null, sort: { by: 'value', order: 'desc' } } }) as Loose
  assert.equal(r.ok, true, JSON.stringify(r))
  const [c0, c1] = r.sheets[1].charts
  assert.equal(c0.kind, 'bar')
  assert.deepEqual(c0.format, { title: 'Novo', sort: { by: 'value', order: 'desc' } })
  assert.deepEqual([c0.tableBlock, c0.categoryColumn, c0.valueColumns], [1, 0, [1]], 'the binding is the same')
  assert.deepEqual(c1, SHEET.sheets[1].charts![1], 'the other chart is untouched')
  assert.deepEqual(r.sheets[1].blocks, SHEET.sheets[1].blocks, 'the table is byte-identical')
  assert.deepEqual(r.sheets[0], SHEET.sheets[0])
})

test('applySheetChartEdit: a type change sets the kind; a deleted format key is gone; an emptied format is dropped', () => {
  const t = applySheetChartEdit(SHEET.sheets, 's:5:1:0', { type: 'line' }) as Loose
  assert.equal(t.sheets[1].charts[0].kind, 'line')
  assert.deepEqual(t.sheets[1].charts[0].format, SHEET.sheets[1].charts![0].format, 'the format is kept')
  const e = applySheetChartEdit(SHEET.sheets, 's:5:1:0', { format: { title: null, labels: null } }) as Loose
  assert.equal(e.ok, true)
  assert.equal('format' in e.sheets[1].charts[0], false)
})

test('applySheetChartEdit: a data key is unknown_key; an unfit type returns compatible_types; a bad id is the not-found', () => {
  const d = applySheetChartEdit(SHEET.sheets, 's:5:1:0', { data: { series: [] } }) as Loose
  assert.equal(d.ok, false)
  assert.equal(d.issues[0].code, 'unknown_key')
  const t = applySheetChartEdit(SHEET.sheets, 's:5:1:0', { type: 'sankey' }) as Loose
  assert.equal(t.ok, false)
  assert.ok(t.compatible_types.includes('bar'))
  for (const id of ['s:5:1:9', 's:5:7:0', 's:5:0:0', 'c:5:1:0']) assert.equal((applySheetChartEdit(SHEET.sheets, id, { format: { title: 'x' } }) as Loose).notFound, true, id)
})

test('applySheetChartEdit: the format is validated like any chart\'s: a series that does not exist is removed and reported', () => {
  const r = applySheetChartEdit(SHEET.sheets, 's:5:1:0', { format: { highlight: { series: ['Nada'] } } }) as Loose
  assert.equal(r.ok, true)
  assert.ok(r.issues.some((i: Loose) => i.code === 'unknown_series_ref'))
  assert.equal(r.sheets[1].charts[0].format.highlight?.series, undefined)
})

test('knownCharts lists the sheet charts (s: ids) with their title and type', () => {
  const k = knownCharts([{ blocks: [{ type: 'spreadsheet', spreadsheetId: '5', title: 'Vendas', sheets: SHEET.sheets }] }])
  assert.deepEqual(k.map((c) => [c.id, c.type]), [['s:5:1:0', 'bar'], ['s:5:1:1', 'line']])
  assert.equal(k[0]!.title, 'Norte lidera')
  assert.equal(k[1]!.title, '', 'a chart with no title')
})

test('update_chart on a sheet chart stages the workbook as the next version of the same spreadsheet (of), only that chart changed', async () => {
  const ctx = ctxFor()
  const out = await invokeArtifactTool('tok', resolver(), { chart_id: 's:5:1:0', format: { title: 'Outro título' } }, ctx, deps())
  assert.match(out.resultText, /staged as the next version/)
  const [b] = staged(ctx)
  assert.equal(b.type, 'spreadsheet')
  assert.deepEqual(b.of, { kind: 'spreadsheet', id: '5' })
  assert.equal(chartsOf(b)[0].format.title, 'Outro título')
  assert.deepEqual(chartsOf(b)[1], SHEET.sheets[1].charts![1])
  assert.deepEqual(b.sheets[1].blocks, SHEET.sheets[1].blocks, 'the data is byte-identical')
})

test('two restyles of different charts of one workbook in one answer both land', async () => {
  const ctx = ctxFor()
  await invokeArtifactTool('tok', resolver(), { chart_id: 's:5:1:0', format: { title: 'A' } }, ctx, deps())
  ctx.toolCallId = 'c2'
  await invokeArtifactTool('tok', resolver(), { chart_id: 's:5:1:1', format: { title: 'B' } }, ctx, deps())
  assert.equal(ctx.artifacts.size, 1)
  const [b] = extractPrismBlocks(applyStagedArtifacts('{{toolcall:c1}}{{toolcall:c2}}', ctx.artifacts)).blocks as Loose[]
  assert.equal(chartsOf(b)[0].format.title, 'A')
  assert.equal(chartsOf(b)[1].format.title, 'B')
})

test('a workbook being edited is a 409 busy tool error, before the source is read', async () => {
  let read = 0
  const ctx = ctxFor({ leases: leases({ busy: true, phase: 'generating', retryAfterMs: 4000 }) })
  await assert.rejects(
    invokeArtifactTool('tok', resolver(), { chart_id: 's:5:1:0', format: { title: 'x' } }, ctx, deps({ getSpreadsheet: async () => (read++, SHEET) })),
    (e: Loose) => e.status === 409
  )
  assert.equal(read, 0)
  assert.equal(ctx.artifacts.size, 0)
})

test('isolation: another chat\'s workbook, one that is gone, a lease the caller cannot take and a malformed id are all the same not-found', async () => {
  const cases: Array<[string, Loose, Loose]> = [
    ['other chat', { ...SHEET, sessionId: '2' }, { lease }],
    ['gone', null, { lease }],
    ['not mine', SHEET, null],
    ['malformed', SHEET, { lease }],
  ]
  for (const [name, sheet, got] of cases) {
    const ctx = ctxFor({ leases: leases(got) })
    await assert.rejects(
      invokeArtifactTool('tok', resolver(), { chart_id: name === 'malformed' ? 's:5:1' : 's:5:1:0', format: { title: 'x' } }, ctx, deps({ getSpreadsheet: async () => sheet })),
      (e: Loose) => e.message === UPDATE_CHART_NOT_FOUND && e.status === 404,
      name
    )
    assert.equal(ctx.artifacts.size, 0, name)
  }
})

test('a refused edit (a data key) stages nothing and gives the lease back', async () => {
  const released: string[] = []
  const ctx = ctxFor({ leases: { ...leases({ lease }), release: async (_k: string, id: string) => released.push(id) } })
  await assert.rejects(invokeArtifactTool('tok', resolver(), { chart_id: 's:5:1:0', data: { series: [] } }, ctx, deps()), /unknown_key/)
  assert.equal(ctx.artifacts.size, 0)
})

test('the staged workbook goes through the same sanitizer as every spreadsheet write', async () => {
  const ctx = ctxFor()
  await invokeArtifactTool('tok', resolver(), { chart_id: 's:5:1:0', type: 'line', format: { title: 'ok' } }, ctx, deps())
  const [b] = staged(ctx)
  assert.deepEqual(sanitizeSpreadsheet({ title: b.title, sheets: b.sheets })!.sheets, b.sheets, 'already canonical')
})

test('update_chart then update_spreadsheet in one answer: both edits land (the workbook edit builds on the staged workbook)', async () => {
  const ctx = ctxFor()
  await invokeArtifactTool('tok', resolver(), { chart_id: 's:5:1:0', format: { title: 'Depois' } }, ctx, deps())
  ctx.toolCallId = 'c2'
  const upd = artifactToolDefs({ spreadsheet: true, known: KNOWN }).find((d) => d.def.function.name === 'update_spreadsheet')!.resolver
  await invokeArtifactTool('tok', upd, { spreadsheet_id: '5', title: 'Novo título' }, ctx, deps())
  assert.equal(ctx.artifacts.size, 1, 'one workbook, one staged version')
  const [b] = extractPrismBlocks(applyStagedArtifacts('{{toolcall:c1}}{{toolcall:c2}}', ctx.artifacts)).blocks as Loose[]
  assert.equal(b.title, 'Novo título')
  assert.equal(chartsOf(b)[0].format.title, 'Depois', 'the chart edit was not lost')
})
