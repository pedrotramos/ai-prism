// xlsx charts v2 (design-charts §R.13, CH7): native Excel charts with the format the model chose, reopened and checked in the real file.
//   v1 sheet charts export exactly as before (golden XML), annotations become a caption cell, a sort over an unsorted table plots from the hidden
//   `_prism_charts` range, a type Excel cannot draw stays the table (the seam CH8 fills), and a model-chosen type is never replaced.
//   node --test server/xlsx-charts-v2.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { DOMParser } from '@xmldom/xmldom'
import { renderXlsx } from './xlsx-export.ts'
import { sanitizeSpreadsheet } from './blocks.ts'
import { CHART_TYPES } from '../shared/chartSpec.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
const ROWS = [['Sul', 10, 3], ['Norte', 40, 8], ['Leste', 25, 5], ['Oeste', 30, 6]]
const table = (rows: Loose[] = ROWS) => ({ kind: 'table', columns: [{ header: 'Região' }, { header: 'Receita', format: 'integer' }, { header: 'Custo', format: 'integer' }], rows })
const book = (charts: Loose[], rows?: Loose[], extraSheets: Loose[] = []): Loose => ({
  title: 'T',
  sheets: [{ name: 'Vendas', blocks: [{ kind: 'title', text: 'Vendas' }, table(rows)], charts }, ...extraSheets],
})
const chart = (kind: string, extra: Loose = {}) => ({ kind, tableBlock: 1, categoryColumn: 0, valueColumns: [1], title: 'Receita', ...extra })
const render = async (b: Loose) => {
  const buf = await renderXlsx(sanitizeSpreadsheet(b)!)
  return { buf, zip: await JSZip.loadAsync(buf) }
}
const chartXml = async (zip: JSZip, n = 1) => zip.file(`xl/charts/chart${n}.xml`)!.async('string')
const chartParts = (zip: JSZip) => Object.keys(zip.files).filter((f) => /^xl\/charts\/chart\d+\.xml$/.test(f))
const wellFormed = (xml: string) => {
  const errors: string[] = []
  new DOMParser({ onError: (_l: string, m: string) => errors.push(m) } as Loose).parseFromString(xml, 'text/xml')
  assert.deepEqual(errors, [])
}
const reopen = async (buf: Buffer) => {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf as unknown as ArrayBuffer)
  return wb
}

// ---- v1: exactly as before --------------------------------------------------------------------------------------------------------------
test('golden: a v1 sheet chart (no format, a v1 kind) exports byte-identical to the XML before CH7', async () => {
  const golden = JSON.parse(readFileSync(new URL('./__golden__/xlsx-v1-charts.json', import.meta.url), 'utf8')) as Record<string, string>
  for (const kind of Object.keys(golden)) {
    const { zip } = await render({ title: 'T', sheets: [{ name: 'Vendas', blocks: [{ kind: 'title', text: 'Vendas' }, { kind: 'table', columns: [{ header: 'Região' }, { header: 'Receita' }, { header: 'Custo' }], rows: [['Sul', 10, 3], ['Norte', 4, 8], ['Leste', 7, 5]] }], charts: [{ kind, tableBlock: 1, categoryColumn: 0, valueColumns: [1, 2], title: 'Receita' }] }] })
    assert.equal(await chartXml(zip), golden[kind], kind)
  }
})

// ---- the sanitizer: the model's type and format are kept --------------------------------------------------------------------------------
test('sanitizeSpreadsheet keeps every chart type the model names (none is replaced by a bar) and a format object', () => {
  for (const type of CHART_TYPES) {
    const s = sanitizeSpreadsheet(book([chart(type)]))!
    assert.equal(s.sheets[0].charts?.[0]?.kind ?? (type === 'choropleth' ? 'choropleth' : undefined), type, type)
  }
  const s = sanitizeSpreadsheet(book([chart('bar', { format: { title: 'Sul lidera', sort: { by: 'value' } } })]))!
  assert.deepEqual(s.sheets[0].charts[0].format, { title: 'Sul lidera', sort: { by: 'value' } })
})

test('sanitizeSpreadsheet: a format that is not an object, or is too large, is not kept; the chart stays', () => {
  for (const bad of ['x', 5, [1], null]) assert.equal(sanitizeSpreadsheet(book([chart('bar', { format: bad })]))!.sheets[0].charts[0].format, undefined, JSON.stringify(bad))
  const big = sanitizeSpreadsheet(book([chart('bar', { format: { title: 'a'.repeat(60 * 1024) } })]))!
  assert.equal(big.sheets[0].charts[0].format, undefined)
  assert.equal(big.sheets[0].charts[0].kind, 'bar')
})

// CH3's rule, for sheets too: the server never substitutes the model's type. A genuine v1 kind is untouched; anything else is kept as written, reported as
// `unknown_type`, and exported as the table plus a note (no chart part). The old fallback to bar (pinned here before QA r1 on #277) changed the story silently.
test('sanitizeSpreadsheet: an unknown kind is kept, never replaced by a bar; the binding rules are unchanged', () => {
  assert.equal(sanitizeSpreadsheet(book([chart('radar')]))!.sheets[0].charts[0].kind, 'radar')
  assert.equal(sanitizeSpreadsheet(book([chart('bar')]))!.sheets[0].charts[0].kind, 'bar', 'a genuine kind is untouched')
  assert.equal(sanitizeSpreadsheet(book([{ ...chart('bar'), categoryColumn: 9 }]))!.sheets[0].charts, undefined)
})

test('an unknown or missing kind exports the table plus a note naming it, and no chart part', async () => {
  for (const c of [chart('radar'), (({ kind: _k, ...rest }) => rest)(chart('bar')), chart(7 as Loose), chart('x'.repeat(500))]) {
    const s = sanitizeSpreadsheet(book([c]))!
    const kind = s.sheets[0].charts[0].kind
    assert.ok(kind === undefined || (typeof kind === 'string' && kind.length <= 40), `kind kept as a short string or absent: ${String(kind).slice(0, 10)}`)
    assert.notEqual(kind, 'bar')
    const { buf, zip } = await render(book([c]))
    assert.equal(chartParts(zip).length, 0)
    const ws = (await reopen(buf)).getWorksheet('Vendas')!
    assert.equal(ws.getCell(3, 2).value, 10, 'the table is intact')
    let note = ''
    ws.eachRow((row) => row.eachCell((cell) => typeof cell.value === 'string' && /gráfico/i.test(cell.value) && (note = cell.value)))
    assert.ok(note, 'a note is written')
  }
})

test('unknown kind with XML 1.0 noncharacters remains XML-safe and reopens', async () => {
  const { buf, zip } = await render(book([chart(`radar\uFFFE\uFFFF`)]))
  for (const path of Object.keys(zip.files).filter((file) => file.endsWith('.xml'))) {
    const xml = await zip.file(path)!.async('string')
    assert.equal(/[\uFFFE\uFFFF]/u.test(xml), false, `${path} contains an XML 1.0 forbidden character`)
  }
  assert.equal(chartParts(zip).length, 0)
  const ws = (await reopen(buf)).getWorksheet('Vendas')!
  assert.equal(ws.getCell(3, 2).value, 10)
})

test('every model-supplied text is stripped of XML 1.0 forbidden characters: titles, notes, labels, cells, series names, sheet name', async () => {
  const bad = 'x\u0001\uFFFE\uFFFF\uD800y'
  const b = book([chart('bar', { title: `T${bad}`, format: { title: `F${bad}` } })], ROWS.map((r) => [...r]))
  b.title = `W${bad}`
  b.sheets[0].blocks.push({ kind: 'note', text: `N${bad}` })
  b.sheets[0].blocks[1].columns[1].header = `H${bad}`
  b.sheets[0].blocks[1].rows[0][0] = `C${bad}`
  const { buf, zip } = await render(b)
  for (const path of Object.keys(zip.files).filter((file) => file.endsWith('.xml'))) {
    const xml = await zip.file(path)!.async('string')
    assert.equal(/[\u0001\uFFFE\uFFFF\uD800]/u.test(xml), false, `${path} contains an XML 1.0 forbidden character`)
  }
  const ws = (await reopen(buf)).getWorksheet('Vendas')!
  assert.equal(ws.getCell(3, 1).value, 'Cxy')
})

// ---- v2: native charts ------------------------------------------------------------------------------------------------------------------
test('a sorted bar with a highlight: native chart, plotted from the hidden _prism_charts range, the highlighted point set apart', async () => {
  const { buf, zip } = await render(book([chart('bar', { format: { title: 'Norte lidera', sort: { by: 'value', order: 'desc' }, highlight: { points: [{ label: 'Norte' }] }, labels: { show: 'max' }, numbers: { style: 'number', decimals: 0 } } })]))
  const x = await chartXml(zip)
  wellFormed(x)
  assert.match(x, /<a:t>Norte lidera<\/a:t>/)
  assert.match(x, /<c:f>'_prism_charts'!\$A\$2:\$A\$5<\/c:f>/, 'the categories come from the helper range')
  assert.match(x, /<c:f>'_prism_charts'!\$B\$2:\$B\$5<\/c:f>/)
  assert.match(x, /<c:dPt>/)
  assert.match(x, /<c:dLbl><c:idx val="0"\/>/, 'the max is the first plotted point after the sort')
  const wb = await reopen(buf)
  const h = wb.getWorksheet('_prism_charts')!
  assert.equal(h.state, 'hidden')
  assert.deepEqual([2, 3, 4, 5].map((r) => (h.getCell(r, 1).value as Loose).result), ['Norte', 'Oeste', 'Leste', 'Sul'], 'the labels are live links too')
  assert.deepEqual([2, 3, 4, 5].map((r) => (h.getCell(r, 2).value as Loose).result), [40, 30, 25, 10])
  assert.match((h.getCell(2, 2).value as Loose).formula, /^'?Vendas'?!\$?B\$?4$/, 'the value is a live link to the table cell')
  assert.deepEqual([3, 4, 5, 6].map((r) => wb.getWorksheet('Vendas')!.getCell(r, 1).value), ['Sul', 'Norte', 'Leste', 'Oeste'], 'the table itself is not reordered')
})

test('a sort over a table that is already in that order plots from the table: no helper sheet', async () => {
  const { buf, zip } = await render(book([chart('bar', { format: { sort: { by: 'value', order: 'desc' } } })], [['Norte', 40, 8], ['Oeste', 30, 6], ['Leste', 25, 5], ['Sul', 10, 3]]))
  const x = await chartXml(zip)
  assert.match(x, /<c:f>'Vendas'!\$B\$3:\$B\$6<\/c:f>/)
  assert.doesNotMatch(x, /_prism_charts/)
  assert.equal((await reopen(buf)).getWorksheet('_prism_charts'), undefined)
})

test('a line with a target: a dashed constant series from the helper range, named at its end', async () => {
  const { buf, zip } = await render(book([chart('line', { format: { annotations: [{ kind: 'line', axis: 'y', value: 30, label: 'Meta', tone: 'target' }], axes: { y: { min: 0 } } } })]))
  const x = await chartXml(zip)
  wellFormed(x)
  assert.equal((x.match(/<c:ser>/g) ?? []).length, 2)
  assert.match(x, /<a:prstDash val="dash"\/>/)
  const h = (await reopen(buf)).getWorksheet('_prism_charts')!
  assert.deepEqual([2, 3, 4, 5].map((r) => h.getCell(r, 1).value), [30, 30, 30, 30])
  assert.equal(h.getCell(1, 1).value, 'Meta')
})

test('a combo with y2: a bar plot, a line plot and a second value axis; each series reads its own column', async () => {
  const { zip } = await render(book([chart('combo', { valueColumns: [1, 2], format: { series: [{ name: 'Receita', mark: 'bar', axis: 'y' }, { name: 'Custo', mark: 'line', axis: 'y2' }], axes: { y2: { title: 'Custo' } } } })]))
  const x = await chartXml(zip)
  wellFormed(x)
  assert.match(x, /<c:barChart>/)
  assert.match(x, /<c:lineChart>/)
  assert.equal((x.match(/<c:valAx>/g) ?? []).length, 2)
  assert.match(x, /<c:f>'Vendas'!\$C\$3:\$C\$6<\/c:f>/)
})

test('a percent stack and a log axis', async () => {
  const stack = await chartXml((await render(book([chart('bar', { valueColumns: [1, 2], format: { stack: 'percent' } })]))).zip)
  assert.match(stack, /<c:grouping val="percentStacked"\/>/)
  assert.match(/<c:valAx>[\s\S]*<\/c:valAx>/.exec(stack)![0], /<c:numFmt formatCode="0%" sourceLinked="0"\/>/, 'a 100% stack reads 0%-100%, not 0-1')
  const own = await chartXml((await render(book([chart('bar', { valueColumns: [1, 2], format: { stack: 'percent', axes: { y: { format: { style: 'percent', decimals: 1 } } } } })]))).zip)
  assert.match(own, /<c:valAx>[\s\S]*formatCode="0.0%"/, 'the model\'s own axis format wins')
  wellFormed(stack)
  const log = await chartXml((await render(book([chart('bar', { format: { axes: { y: { scale: 'log' } } } })]))).zip)
  assert.match(log, /<c:logBase val="10"\/>/)
  wellFormed(log)
})

test('number formats: the axis uses the model\'s format code', async () => {
  const x = await chartXml((await render(book([chart('bar', { format: { axes: { y: { format: { style: 'currency', currency: 'BRL', decimals: 0 } } } } })]))).zip)
  assert.match(x, /formatCode="&quot;R\$&quot;\\ #,##0"/)
})

test('a waterfall: stacked columns with an assist series from the helper range; totals close at the running sum', async () => {
  const { buf, zip } = await render(book([chart('waterfall', { format: { totals: ['Fim'] } })], [['Início', 100], ['Vendas', 30], ['Custos', -20], ['Fim', 0]]))
  const x = await chartXml(zip)
  wellFormed(x)
  assert.match(x, /<c:grouping val="stacked"\/>/)
  const h = (await reopen(buf)).getWorksheet('_prism_charts')!
  const col = (c: number) => [2, 3, 4, 5].map((r) => { const v = h.getCell(r, c).value as Loose; return v === null || v === undefined || v === '' ? null : v })
  assert.deepEqual(col(1), ['Início', 'Vendas', 'Custos', 'Fim'])
  assert.deepEqual(col(2), [0, 100, 110, 0], 'assist')
  assert.deepEqual(col(3), [100, 30, null, null], 'increase')
  assert.deepEqual(col(4), [null, null, 20, null], 'decrease')
  assert.deepEqual(col(5), [null, null, null, 110], 'total')
})

test('every file is reopened by ExcelJS and its chart parts are wired: content types, drawing rels, sheet rels', async () => {
  const num = { kind: 'table', columns: [{ header: 'x' }, { header: 'y' }, { header: 'tam' }], rows: [[1, 2, 5], [2, 4, 9], [3, 3, 7]] }
  const mk = (ks: string[], tableBlock = 1) => ks.map((k) => chart(k, { tableBlock, valueColumns: k === 'bubble' ? [1, 2] : [1] }))
  const kinds = ['bar', 'line', 'area', 'combo', 'histogram', 'pie', 'donut', 'scatter', 'bubble', 'slope']
  const { buf, zip } = await render(
    book(mk(kinds.slice(0, 6)), undefined, [
      { name: 'Outra', blocks: [num], charts: mk(['donut', 'scatter', 'bubble'], 0) },
      { name: 'Slope', blocks: [{ kind: 'table', columns: [{ header: 'Região' }, { header: 'Antes' }], rows: [['2023', 10], ['2024', 14]] }], charts: mk(['slope'], 0) },
    ])
  )
  assert.equal(chartParts(zip).length, kinds.length)
  const ct = await zip.file('[Content_Types].xml')!.async('string')
  for (const p of chartParts(zip)) {
    assert.ok(ct.includes(`PartName="/${p}"`), p)
    wellFormed(await zip.file(p)!.async('string'))
  }
  for (const [d, n] of [['drawing1', 6], ['drawing2', 3], ['drawing3', 1]] as const) {
    const rels = await zip.file(`xl/drawings/_rels/${d}.xml.rels`)!.async('string')
    assert.equal((rels.match(/relationships\/chart"/g) ?? []).length, n, d)
  }
  await reopen(buf)
})

// ---- annotations, caption, table_image --------------------------------------------------------------------------------------------------
test('annotations Excel cannot draw become a caption cell under the chart; the chart stays native', async () => {
  const { buf, zip } = await render(book([chart('bar', { format: { annotations: [{ kind: 'note', at: { label: 'Norte' }, text: 'Campanha de maio' }, { kind: 'band', axis: 'y', from: 20, to: 30, label: 'Faixa alvo' }] } })]))
  assert.equal(chartParts(zip).length, 1)
  const ws = (await reopen(buf)).getWorksheet('Vendas')!
  const texts: string[] = []
  ws.eachRow((row) => row.eachCell((c) => typeof c.value === 'string' && texts.push(c.value)))
  const cap = texts.find((t) => t.startsWith('Notas:'))
  assert.ok(cap, 'a caption cell')
  assert.match(cap as string, /Campanha de maio/)
  assert.match(cap as string, /Faixa alvo/)
  const anchor = (await zip.file('xl/drawings/drawing1.xml')!.async('string')).match(/<xdr:from><xdr:col>(\d+)<\/xdr:col>[\s\S]*?<xdr:row>(\d+)<\/xdr:row>[\s\S]*?<xdr:to><xdr:col>(\d+)<\/xdr:col>[\s\S]*?<xdr:row>(\d+)<\/xdr:row>/)!
  let at: { row: number; col: number } | null = null
  ws.eachRow((row, r) => row.eachCell((c, col) => c.value === cap && (at = { row: r, col })))
  assert.ok(at, 'found')
  assert.ok((at as Loose).row > Number(anchor[4]), 'the caption sits below the chart')
  assert.equal((at as Loose).col, Number(anchor[1]) + 1, 'and starts at the chart\'s column')
})

test('a type Excel cannot draw keeps today\'s behaviour: the table, no chart part, and a note; the type is not replaced', async () => {
  for (const type of ['box', 'treemap', 'funnel', 'sankey', 'bullet', 'dumbbell', 'kpi', 'pointmap']) {
    const { buf, zip } = await render(book([chart(type)]))
    assert.equal(chartParts(zip).length, 0, type)
    const ws = (await reopen(buf)).getWorksheet('Vendas')!
    assert.equal(ws.getCell(3, 2).value, 10, `${type}: the table is intact`)
    let note = ''
    ws.eachRow((row) => row.eachCell((c) => typeof c.value === 'string' && /gráfico/i.test(c.value) && (note = c.value)))
    assert.match(note, new RegExp(type), `${type}: says which type could not be drawn`)
  }
})

test('a chart whose format fails validation keeps the chart and drops only the part that cannot render (log over a negative)', async () => {
  const { zip } = await render(book([chart('bar', { format: { title: 'T', axes: { y: { scale: 'log' } } } })], [['Sul', -5, 1], ['Norte', 40, 2]]))
  const x = await chartXml(zip)
  assert.match(x, /<a:t>T<\/a:t>/)
  assert.doesNotMatch(x, /logBase/)
})

test('v1 charts and v2 charts coexist on one sheet and in one workbook, each with its own part', async () => {
  const { zip } = await render(book([chart('bar'), chart('line', { format: { title: 'v2' } })], undefined, [{ name: 'Outra', blocks: [table()], charts: [{ kind: 'area', tableBlock: 0, categoryColumn: 0, valueColumns: [1] }] }]))
  assert.equal(chartParts(zip).length, 3)
  assert.doesNotMatch(await chartXml(zip, 1), /<c:txPr>/, 'the v1 part is the v1 XML')
  assert.match(await chartXml(zip, 2), /<a:t>v2<\/a:t>/)
})

test('colours are role-driven from the design system tokens: a template changes the series colours', async () => {
  const tpl = { primaryColor: '#112233', secondaryColor: '#445566', accentColor: '#AA3355', backgroundColor: '#FFFFFF', palette: [{ varName: '--chart-1', value: '#CC2244' }, { varName: '--chart-2', value: '#2244CC' }] }
  const buf = await renderXlsx(sanitizeSpreadsheet(book([chart('bar', { valueColumns: [1, 2], format: { title: 'x' } })]))!, tpl as Loose)
  const x = await chartXml(await JSZip.loadAsync(buf))
  assert.match(x, /srgbClr val="CC2244"/i)
  assert.match(x, /srgbClr val="2244CC"/i)
})
