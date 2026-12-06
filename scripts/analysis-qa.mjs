#!/usr/bin/env node
// Analysis QA (W2-9) — the golden net for pivot / heatmap / scatter / histogram.
//
//   node scripts/analysis-qa.mjs            # check against the golden
//   node scripts/analysis-qa.mjs --update   # rewrite the golden (review the diff!)
//
// 1. analyzeSpreadsheet over scripts/fixtures/analysis-sales.golden.csv, and
//    over the same rows written as .xlsx: same candidates either way, every
//    new kind present, ids candidate_1..N, identical across runs, and equal to
//    scripts/fixtures/analysis-candidates.golden.json (titles, metadata, the
//    descriptors and a per-series point count + checksum, so a silent change of
//    a number trips). Candidates are type-neutral datasets (CH3, D39): no
//    chartType, the model picks the type.
// 2. Every candidate resolves as a v2 chart block by ref (Mode 1) AND the same
//    data given inline (Mode 2) round-trips unchanged, with the type the model
//    gave; a histogram given raw values is binned exactly like the candidate.
// 3. The chart renderers carry no raw colour literal (token palette only) and
//    the repo ships no geodata.
// 4. A workbook with the new native kinds (scatter, histogram, heatmap) renders
//    via renderXlsx, re-opens with ExcelJS, and its injected chart parts are
//    well-formed, of the right OOXML type and point at real cells; the heatmap
//    is a colour-scale conditional format over the value cells.
// Headless and CI-fast.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import * as XLSX from 'xlsx'
import JSZip from 'jszip'
import ExcelJS from 'exceljs'
import { analyzeSpreadsheet, chartCandidatesFromRows } from '../server/analysis.ts'
import { extractPrismBlocks, sanitizeSpreadsheet } from '../server/blocks.ts'
import { binValues } from '../shared/chartDerive.ts'
import { renderXlsx } from '../server/xlsx-export.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CSV_PATH = join(HERE, 'fixtures', 'analysis-sales.golden.csv')
const GOLDEN_PATH = join(HERE, 'fixtures', 'analysis-candidates.golden.json')
const SHAPES = ['series', 'matrix', 'bins', 'points']
const UPDATE = process.argv.includes('--update')

let failures = 0
const fail = (msg) => {
  console.error(`FAIL: ${msg}`)
  failures++
}
const ok = (msg) => console.log(`ok  : ${msg}`)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const round = (n) => Math.round(n * 1000) / 1000
function summarize(c) {
  const meta = {}
  for (const k of ['xLabel', 'yLabel', 'rowLabel', 'colLabel', 'valueLabel']) if (c[k]) meta[k] = c[k]
  const series = (c.data.series ?? []).map((s) => ({
    name: s.name,
    points: s.data.length,
    checksum: round(s.data.reduce((a, d) => a + (d.value ?? 0), 0)),
    labels: s.data.map((d) => d.label),
  }))
  const pts = c.data.points
  return {
    id: c.id,
    title: c.title,
    ...meta,
    descriptors: c.descriptors,
    ...(series.length ? { series } : {}),
    ...(pts ? { points: { count: pts.length, checksum: round(pts.reduce((a, p) => a + p.x * 2 + p.y, 0)), groups: [...new Set(pts.map((p) => p.group))] } } : {}),
  }
}

// ---- 1. candidates --------------------------------------------------------
function candidates() {
  const csv = readFileSync(CSV_PATH)
  const a = analyzeSpreadsheet('vendas.csv', csv).chartCandidates
  const b = analyzeSpreadsheet('vendas.csv', csv).chartCandidates
  if (same(a, b)) ok(`determinístico: ${a.length} candidatos idênticos em duas execuções`)
  else fail('analyzeSpreadsheet não é determinístico')

  a.forEach((c, i) => c.id !== `candidate_${i + 1}` && fail(`id fora de ordem: ${c.id} na posição ${i + 1}`))
  if (new Set(a.map((c) => c.id)).size === a.length) ok('ids únicos e sequenciais candidate_1..N')

  for (const k of SHAPES) {
    const n = a.filter((c) => c.descriptors?.shape === k).length
    if (n) ok(`${k}: ${n} candidato(s)`)
    else fail(`nenhum candidato ${k}`)
  }
  if (a.every((c) => !('chartType' in c))) ok('nenhum candidato carrega forma de gráfico (chartType)')
  else fail('candidato com chartType: o modelo escolhe o tipo')
  if (a.every((c) => !c.geo)) ok('nenhum candidato geográfico')
  else fail('candidato geográfico emitido')

  // the same rows as a real .xlsx: same analysis
  const rows = XLSX.utils.sheet_to_json(XLSX.read(csv.toString('utf8'), { type: 'string', raw: true }).Sheets.Sheet1, { defval: null, raw: true })
  const typed = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v != null && v !== '' && !isNaN(Number(v)) ? Number(v) : v])))
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(typed), 'Vendas')
  const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
  const x = analyzeSpreadsheet('vendas.xlsx', xlsxBuf).chartCandidates
  if (same(x.map(summarize), a.map(summarize))) ok('.xlsx e .csv com as mesmas linhas geram os mesmos candidatos')
  else fail('.xlsx e .csv divergem')

  // Genie path: same shapes, local ids
  const g = chartCandidatesFromRows('Genie One', typed)
  if (SHAPES.every((k) => g.some((c) => c.descriptors?.shape === k)) && g.every((c, i) => c.id === `c${i + 1}`)) ok('chartCandidatesFromRows: mesmos formatos de dados com ids locais c1..N')
  else fail('chartCandidatesFromRows sem os mesmos formatos ou ids fora de ordem')

  const summary = a.map(summarize)
  if (UPDATE || !existsSync(GOLDEN_PATH)) {
    writeFileSync(GOLDEN_PATH, JSON.stringify(summary, null, 2) + '\n')
    ok(`golden ${UPDATE ? 'reescrito' : 'criado'}: ${GOLDEN_PATH}`)
  } else {
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8'))
    if (same(golden, summary)) ok('candidatos iguais ao golden')
    else {
      for (let i = 0; i < Math.max(golden.length, summary.length); i++)
        if (!same(golden[i], summary[i])) fail(`golden difere em ${golden[i]?.id || summary[i]?.id}: ${JSON.stringify(summary[i])?.slice(0, 200)}`)
    }
  }
  return a
}

// ---- 2. chart blocks ------------------------------------------------------
// the type the model would choose for each shape in this check (any is valid: the server keeps what it is given)
const TYPE_FOR = { series: 'bar', matrix: 'heatmap', bins: 'histogram', points: 'scatter' }
function blocks(cands) {
  const fence = (o) => '```prism-block\n' + JSON.stringify(o) + '\n```'
  for (const c of cands.filter((x) => x.descriptors.shape !== 'series')) {
    const type = TYPE_FOR[c.descriptors.shape]
    const [byRef] = extractPrismBlocks(fence({ type: 'chart', v: 2, spec: { type, data: { ref: c.id } } }), cands).blocks
    if (!byRef || byRef.spec?.type !== type || !same(byRef.spec.data.series ?? byRef.spec.data.points, c.data.series ?? c.data.points)) fail(`${c.id} (${type}): Modo 1 não resolve`)
    const inline = c.data.points ? { points: c.data.points } : { series: c.data.series }
    const [byInline] = extractPrismBlocks(fence({ type: 'chart', v: 2, spec: { type, data: inline } }), []).blocks
    if (!byInline || byInline.spec?.type !== type || !same(byInline.spec.data.series ?? byInline.spec.data.points, c.data.series ?? c.data.points)) fail(`${c.id} (${type}): Modo 2 não faz round-trip`)
    // the dimension names of the candidate become the axis names of its ref (when the model gave none)
    const xTitle = byRef?.spec?.format?.axes?.x?.title
    const yTitle = byRef?.spec?.format?.axes?.y?.title
    if (type === 'scatter' && (xTitle !== c.xLabel || yTitle !== c.yLabel)) fail(`${c.id}: nomes de eixo perdidos`)
    if (type === 'heatmap' && (xTitle !== c.colLabel || yTitle !== c.rowLabel || byRef?.spec?.format?.valueLabel !== c.valueLabel)) fail(`${c.id}: nomes de dimensão perdidos`)
  }
  ok('Modo 1 (ref) e Modo 2 (em linha) resolvem para todos os formatos de dados, com o tipo dado pelo modelo')

  const hist = cands.find((c) => c.descriptors.shape === 'bins')
  const csvRows = readFileSync(CSV_PATH, 'utf8').trim().split('\n')
  const header = csvRows[0].split(',')
  const col = header.indexOf(hist.valueLabel)
  const values = csvRows.slice(1).map((l) => Number(l.split(',')[col]))
  const [raw] = extractPrismBlocks(fence({ type: 'chart', chartType: 'histogram', series: [{ name: hist.data.series[0].name, values }] }), []).blocks
  const binned = raw && raw.spec.data.distributions ? binValues(raw.spec.data.distributions[0].values).map(({ label, value }) => ({ label, value })) : null
  if (binned && same(binned, hist.data.series[0].data)) ok('histograma com valores brutos em linha = faixas do candidato')
  else fail('histograma em linha diverge do candidato')
}

// ---- 3. tokens only, no geodata -----------------------------------------
function tokensAndGeo() {
  const files = ['client/src/components/blocks/ChartBlock.tsx', 'client/src/components/blocks/PivotBlock.tsx']
  for (const f of files) {
    const src = readFileSync(join(ROOT, f), 'utf8').replace(/\/\/.*$/gm, '')
    const hex = src.match(/#[0-9a-fA-F]{3,8}\b/g) || []
    const rgb = src.match(/\brgba?\(\s*\d/g) || []
    if (hex.length || rgb.length) fail(`${f}: cor literal ${[...hex, ...rgb].join(', ')}`)
    else ok(`${f}: só tokens (nenhum hex/rgb literal)`)
  }
  if (existsSync(join(ROOT, 'client/public/geo'))) fail('client/public/geo existe (geodata fora do escopo)')
  else ok('nenhum geodata no repositório')
}

// ---- 4. xlsx --------------------------------------------------------------
// same rough well-formedness check as spreadsheet-qa (no XML parser dependency)
function wellFormed(label, xml) {
  if (!/^<\?xml|^</.test(xml.trim())) return fail(`${label}: não começa como XML`)
  const opens = (xml.match(/<[a-zA-Z]/g) || []).length
  const closes = (xml.match(/<\/[a-zA-Z]/g) || []).length
  const selfClose = (xml.match(/\/>/g) || []).length
  if (opens - selfClose !== closes) return fail(`${label}: tags desbalanceadas`)
  ok(`${label}: XML bem-formado`)
}

async function xlsx(cands) {
  const pivot = cands.find((c) => c.descriptors.shape === 'matrix')
  const hist = cands.find((c) => c.descriptors.shape === 'bins')
  const scatter = cands.find((c) => c.descriptors.shape === 'points')
  const pivotSeries = pivot.data.series
  const histRows = hist.data.series[0].data
  const pts = scatter.data.points
  const spec = sanitizeSpreadsheet({
    title: 'Análise',
    sheets: [
      {
        name: 'Pivot',
        blocks: [
          {
            kind: 'table',
            columns: [{ header: pivot.rowLabel }, ...pivotSeries.map((s) => ({ header: s.name, format: 'number' }))],
            rows: pivotSeries[0].data.map((d, r) => [d.label, ...pivotSeries.map((s) => s.data[r].value)]),
          },
        ],
        charts: [{ kind: 'heatmap', title: pivot.title, tableBlock: 0, categoryColumn: 0, valueColumns: pivotSeries.map((_, i) => i + 1) }],
      },
      {
        name: 'Distribuição',
        blocks: [{ kind: 'table', columns: [{ header: 'Faixa' }, { header: 'Contagem' }], rows: histRows.map((d) => [d.label, d.value]) }],
        charts: [{ kind: 'histogram', title: hist.title, tableBlock: 0, categoryColumn: 0, valueColumns: [1] }],
      },
      {
        name: 'Dispersão',
        blocks: [{ kind: 'table', columns: [{ header: scatter.xLabel }, { header: scatter.yLabel }], rows: pts.map((p) => [p.x, p.y]) }],
        charts: [{ kind: 'scatter', title: scatter.title, tableBlock: 0, categoryColumn: 0, valueColumns: [1] }],
      },
    ],
  })
  if (!spec) return fail('sanitizeSpreadsheet devolveu null')
  const kinds = spec.sheets.map((s) => s.charts?.[0]?.kind)
  if (same(kinds, ['heatmap', 'histogram', 'scatter'])) ok('sanitizeSpreadsheet mantém heatmap/histogram/scatter')
  else fail(`tipos de gráfico após sanitize: ${kinds}`)

  const buf = await renderXlsx(spec, { primaryColor: '#1B3139', secondaryColor: '#2272B4', accentColor: '#FF3621', backgroundColor: '#FFFFFF' })
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf)
  ok(`reabre com ExcelJS: ${wb.worksheets.length} abas`)

  const zip = await JSZip.loadAsync(buf)
  const chartFiles = Object.keys(zip.files).filter((f) => /^xl\/charts\/chart\d+\.xml$/.test(f)).sort()
  if (chartFiles.length === 2) ok('2 partes de gráfico injetadas (histograma + dispersão; o heatmap é formatação condicional)')
  else fail(`esperadas 2 partes de gráfico, há ${chartFiles.length}`)
  const rawXmls = await Promise.all(chartFiles.map((f) => zip.file(f).async('string')))
  rawXmls.forEach((x, i) => wellFormed(chartFiles[i], x))
  // formulas are XML-escaped ('Sheet' → &apos;Sheet&apos;); match on the decoded text
  const xmls = rawXmls.map((x) => x.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
  const histXml = xmls.find((x) => x.includes('<c:barChart>'))
  if (histXml && histXml.includes('<c:gapWidth val="0"/>')) ok('histograma: barras contíguas (gapWidth 0)')
  else fail('histograma sem barChart/gapWidth 0')
  if (histXml && histXml.includes(`'Distribuição'!$A$`) && histXml.includes(`'Distribuição'!$B$`)) ok('histograma ligado às células da tabela de faixas')
  else fail('histograma não referencia as células da tabela')
  const scXml = xmls.find((x) => x.includes('<c:scatterChart>'))
  if (scXml && /<c:xVal><c:numRef><c:f>'Dispersão'!\$A\$\d+:\$A\$\d+<\/c:f>/.test(scXml) && /<c:yVal><c:numRef><c:f>'Dispersão'!\$B\$/.test(scXml))
    ok('dispersão: scatterChart com xVal/yVal nas colunas reais')
  else fail('dispersão sem scatterChart/xVal/yVal corretos')
  if (scXml && (scXml.match(/<c:valAx>/g) || []).length === 2) ok('dispersão: dois eixos de valor')
  else fail('dispersão sem dois valAx')

  const sheetFiles = Object.keys(zip.files).filter((f) => /^xl\/worksheets\/sheet\d+\.xml$/.test(f))
  const sheetXmls = await Promise.all(sheetFiles.map((f) => zip.file(f).async('string')))
  const heat = sheetXmls.find((x) => x.includes('<colorScale>'))
  const lastRow = 1 + pivotSeries[0].data.length
  const lastCol = String.fromCharCode(65 + pivotSeries.length)
  if (heat && new RegExp(`sqref="B\\d+:B${lastRow}[^"]*${lastCol}\\d+:${lastCol}${lastRow}"`).test(heat)) ok(`heatmap: escala de cor sobre B..${lastCol} até a linha ${lastRow}`)
  else fail('heatmap sem colorScale sobre as células de valor')
}

async function main() {
  const cands = candidates()
  blocks(cands)
  tokensAndGeo()
  await xlsx(cands)
  if (failures) {
    console.error(`\nanalysis-qa: ${failures} falha(s)`)
    process.exit(1)
  }
  console.log('\nanalysis-qa: OK')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
