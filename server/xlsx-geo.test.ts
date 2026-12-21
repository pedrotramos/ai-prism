// Choropleth in a sheet (charts C4, design-charts §5.5 and §R.7): not an OOXML chart, a colorScale on the value column,
// a geographic key column next to the table and an attribution note. Reopens the real .xlsx (memory project_spreadsheet_generation).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { renderXlsx } from './xlsx-export.ts'
import { sanitizeSpreadsheet } from './domains/chat/blocks.ts'

// `any`: the sanitizer and the model spec are untyped JSON
type Json = any

const UF = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO']
// ExcelJS reads conditional formats back but does not type them
const cfRefs = (ws: ExcelJS.Worksheet): string[] => (ws as unknown as { conditionalFormattings: Array<{ ref: string }> }).conditionalFormattings.map((c) => c.ref)
const table = (labels: string[]) => ({
  kind: 'table',
  columns: [{ header: 'UF' }, { header: 'Receita', format: 'currency' }],
  rows: labels.map((l, i) => [l, 100 + i * 10]),
})
const spec = (labels: string[], kind = 'choropleth'): Json => ({
  title: 'Mapa',
  sheets: [{ name: 'Receita', blocks: [{ kind: 'title', text: 'Receita por UF' }, table(labels)], charts: [{ kind, tableBlock: 1, categoryColumn: 0, valueColumns: [1], title: 'Receita por UF' }] }],
})

test('sanitizeSpreadsheet keeps a choropleth over a geographic category column and drops one over a non-geographic column', () => {
  const ok = sanitizeSpreadsheet(spec(UF))!
  assert.equal(ok.sheets[0].charts[0].kind, 'choropleth')
  const bad = sanitizeSpreadsheet(spec(['Palmeiras', 'Flamengo', 'Bahia2', 'Botafogo']))!
  assert.equal(bad.sheets[0].charts, undefined, 'unmatched (under 80%): the table stays, the map goes (geo_unmatched → table)')
})

test('xlsx choropleth: a colorScale over the value cells, no chart part', async () => {
  const buf = await renderXlsx(sanitizeSpreadsheet(spec(UF))!)
  const zip = await JSZip.loadAsync(buf)
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  assert.match(sheetXml, /<conditionalFormatting sqref="B3:B29">/)
  assert.match(sheetXml, /<colorScale>/)
  assert.equal(Object.keys(zip.files).filter((n) => n.startsWith('xl/charts/')).length, 0, 'a map is not an OOXML chart')
})

test('xlsx choropleth: a key column with the ISO-style key, next to the table, header and values', async () => {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load((await renderXlsx(sanitizeSpreadsheet(spec(UF))!)) as unknown as ArrayBuffer)
  const ws = wb.getWorksheet('Receita')!
  assert.equal(ws.getCell(2, 3).value, 'Chave geográfica')
  assert.equal(ws.getCell(3, 3).value, 'BR-AC')
  assert.equal(ws.getCell(27, 3).value, 'BR-SP')
  assert.equal(ws.getCell(2, 1).value, 'UF', 'the original columns do not move')
  assert.equal(ws.getCell(3, 2).value, 100)
})

test('xlsx choropleth: attribution note under the data', async () => {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load((await renderXlsx(sanitizeSpreadsheet(spec(UF))!)) as unknown as ArrayBuffer)
  const ws = wb.getWorksheet('Receita')!
  const texts: string[] = []
  ws.eachRow((row) => row.eachCell((c) => typeof c.value === 'string' && texts.push(c.value)))
  const note = texts.find((t) => /IBGE/.test(t))
  assert.ok(note, 'an attribution note')
  assert.match(note!, /Natural Earth/)
})

test('xlsx choropleth over municipality codes writes the IBGE code as the key', async () => {
  const sp = ['3550308', '3509502', '3548500', '3518800']
  const buf = await renderXlsx(sanitizeSpreadsheet({ ...spec(sp), sheets: [{ ...spec(sp).sheets[0] }] })!)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf as unknown as ArrayBuffer)
  assert.equal(wb.getWorksheet('Receita')!.getCell(3, 3).value, '3550308')
})

test('the heatmap path is unchanged: a heatmap still gets a colorScale and no key column', async () => {
  const buf = await renderXlsx(sanitizeSpreadsheet(spec(UF, 'heatmap'))!)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf as unknown as ArrayBuffer)
  assert.equal(wb.getWorksheet('Receita')!.getCell(2, 3).value, null)
})

test('xlsx choropleth: an alias of a region already in the table gets no key (first wins), so the map never reads it twice', async () => {
  const labels = [...UF.filter((u) => u !== 'SP').slice(0, 25), 'SP', 'São Paulo']
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load((await renderXlsx(sanitizeSpreadsheet(spec(labels))!)) as unknown as ArrayBuffer)
  const ws = wb.getWorksheet('Receita')!
  const keys: unknown[] = []
  for (let r = 3; r <= 2 + labels.length; r++) keys.push(ws.getCell(r, 3).value)
  assert.equal(keys.filter((k) => k === 'BR-SP').length, 1)
  assert.equal(ws.getCell(2 + labels.length, 3).value, null, 'the later alias row has an empty key')
})

test('xlsx choropleth colorScale excludes rows whose geographic key lost a collision', async () => {
  const labels = [...UF.filter((u) => u !== 'SP').slice(0, 25), 'SP', 'São Paulo']
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load((await renderXlsx(sanitizeSpreadsheet(spec(labels))!)) as unknown as ArrayBuffer)
  const ws = wb.getWorksheet('Receita')!
  assert.equal(ws.getCell(29, 3).value, null, 'the later alias row has no geographic key')
  assert.deepEqual(cfRefs(ws), ['B3:B28'], 'only keyed region values participate in the map scale')
})

test('xlsx choropleth colorScale: an alias row in the middle splits the range; the table values stay', async () => {
  const labels = ['SP', 'São Paulo', 'RJ', 'MG', 'BA', 'CE', 'PR', 'SC']
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load((await renderXlsx(sanitizeSpreadsheet(spec(labels))!)) as unknown as ArrayBuffer)
  const ws = wb.getWorksheet('Receita')!
  assert.deepEqual(cfRefs(ws), ['B3:B3 B5:B10'])
  assert.equal(ws.getCell(4, 2).value, 110, 'the alias row keeps its value in the table')
  assert.equal(ws.getCell(4, 3).value, null)
})

test('xlsx choropleth colorScale: with no collision the range is the whole column', async () => {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load((await renderXlsx(sanitizeSpreadsheet(spec(UF))!)) as unknown as ArrayBuffer)
  assert.deepEqual(cfRefs(wb.getWorksheet('Receita')!), ['B3:B29'])
})
