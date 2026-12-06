// Deterministic parsing of spreadsheets/CSVs into chart-ready structures.
// Chart *data* always comes from here, never from the model — this keeps
// numbers trustworthy (the LLM only narrates/selects among real candidates).
//
// A candidate is a type-NEUTRAL dataset (design-charts §R.5, D39): `data` (ChartData: series, or points) plus `descriptors` (facts: the shape of
// the data, the row count, what kind of labels, the signs of the values) and the dimension names. It carries no chart form: the model reads the
// descriptors and chooses the type, and the server never picks or swaps it. (A candidate stored by an older turn still has chartType + series;
// candidateData/candidateTypeHint read both.)
import * as XLSX from 'xlsx'
import { histogramBins, toChartNumber } from '../shared/chartValue.js'
import { matchGeo, type GeoKeyIndex } from '../shared/geo/match.ts'
import { loadGeoKeyIndex } from './geoKeys.ts'
import { classifyLabels } from '../shared/chartProfile.ts'
import type { ChartData, ScatterPoint } from '../shared/chartSpec.ts'

// `any`: untyped JSON from the LLM / spreadsheet cells; shapes are validated at runtime.
type Json = any

const MAX_ROWS_SCANNED = 5000
const MAX_CATEGORIES = 20
// Geography (charts C4): the server only says the data is geographic and how it matches; the model picks the chart. A geo dimension may have
// more regions than MAX_CATEGORIES (27 UFs, 177 countries): the bar series keeps the bar limit, geo.rows keeps up to the choropleth limit.
const MAX_BAR_POINTS = 30
const MAX_GEO_REGIONS = 250
const MAX_GEO_POINTS = 500
const LAT_RE = /^(lat|latitude)$/i
const LNG_RE = /^(lng|lon|long|longitude)$/i

function ext(name: Json) {
  const i = name.lastIndexOf('.')
  return i >= 0 ? name.slice(i + 1).toLowerCase() : ''
}

function inferType(values: Json) {
  const sample = values.filter((v: Json) => v !== null && v !== undefined && v !== '').slice(0, 200)
  if (!sample.length) return 'empty'
  const numeric = sample.filter((v: Json) => typeof v === 'number' || (!isNaN(v) && v !== '')).length
  if (numeric / sample.length > 0.8) return 'numeric'
  const dates = sample.filter((v: Json) => v instanceof Date || !isNaN(Date.parse(v))).length
  if (dates / sample.length > 0.8) return 'date'
  return 'categorical'
}

function summarizeColumn(name: Json, values: Json) {
  const type = inferType(values)
  const col: Json = { name, type }
  // distinctCount is computed for every type, not just categorical — it's
  // what lets a numeric-looking column (year, month, a region code) be
  // recognized as a grouping dimension instead of a continuous metric below.
  col.distinctCount = new Set(values.filter((v: Json) => v !== null && v !== undefined && v !== '')).size
  if (type === 'numeric') {
    const nums = values.map(Number).filter((n: Json) => !isNaN(n))
    col.stats = {
      count: nums.length,
      min: nums.length ? Math.min(...nums) : null,
      max: nums.length ? Math.max(...nums) : null,
      sum: nums.reduce((a: Json, b: Json) => a + b, 0),
      avg: nums.length ? nums.reduce((a: Json, b: Json) => a + b, 0) / nums.length : null,
    }
  }
  return col
}

// SQL/spreadsheet column names are rarely presentable as-is ("numero_pedidos",
// "ticket_medio") — chart titles need natural-language phrases instead. A
// small dictionary of exact, known metric names (from this app's own demo
// datasets) gives a perfect phrase for the common cases; anything else falls
// back to a generic underscore-to-space + accent-restoration pass so a raw
// identifier is never dumped straight into a title.
const KNOWN_METRIC_PHRASES: Record<string, string> = {
  regiao: 'região',
  estado: 'estado',
  receita_total: 'receita total',
  receita_total_reais: 'receita total',
  numero_pedidos: 'número de pedidos',
  quantidade_pedidos: 'número de pedidos',
  numero_clientes_unicos: 'número de clientes únicos',
  ticket_medio: 'ticket médio',
  nota_media_avaliacao: 'nota média de avaliação',
  nota_media: 'nota média',
}
const WORD_ACCENTS: Record<string, string> = {
  numero: 'número',
  numeros: 'números',
  regiao: 'região',
  regioes: 'regiões',
  medio: 'médio',
  media: 'média',
  avaliacao: 'avaliação',
  avaliacoes: 'avaliações',
  unicos: 'únicos',
  unico: 'único',
  unica: 'única',
  unicas: 'únicas',
  preco: 'preço',
  precos: 'preços',
  pais: 'país',
  mes: 'mês',
  meses: 'meses',
}

function humanize(raw: Json) {
  const key = String(raw).toLowerCase().trim()
  const known = KNOWN_METRIC_PHRASES[key]
  const phrase = known || key.split(/[_\s]+/).filter(Boolean).map((w) => WORD_ACCENTS[w] || w).join(' ')
  return phrase.charAt(0).toUpperCase() + phrase.slice(1)
}

// SQL aggregations routinely GROUP BY a column that's numeric-typed but is
// really a dimension (year, month, a region/category id) — not a continuous
// metric. inferType alone can't tell them apart, so this name heuristic
// backstops it: if it looks like a time unit, prefer treating it as one.
const TIME_LIKE_NAME_RE = /^(ano|year|m[eê]s|month|dia|day|data|date|trimestre|quarter|semana|week|semestre)/i

// A text column whose distinct values read as regions (>= 80%): a geographic dimension even with one row per region.
function geoDimensions(columns: Json, rows: Json, index: GeoKeyIndex | null): string[] {
  if (!index) return []
  const out: string[] = []
  for (const c of columns) {
    if (c.type !== 'categorical') continue
    const distinct = [...new Set(rows.map((r: Json) => r[c.name]).filter((v: Json) => v != null && String(v).trim() !== '').map((v: Json) => String(v).trim()))] as string[]
    if (distinct.length >= 2 && distinct.length <= MAX_GEO_REGIONS && matchGeo(index, distinct, { column: c.name })) out.push(c.name)
  }
  return out
}

// geo.rows: [key, value], one per region. `agg` is in ROW order: when two distinct labels resolve to one region ("SP" then "São Paulo") the
// first owns the key and the later one is dropped and counted in `collisions`, never summed (charts-ch1b-keys K-12; matchGeo does the claiming).
// Unmatched labels are not in rows, only counted.
function regionsDescriptor(index: GeoKeyIndex, column: string, agg: Array<{ label: string; value: number }>): Json {
  const m = matchGeo(index, agg.map((a) => a.label), { column })
  if (!m) return undefined
  const rows: Array<[string, number]> = []
  agg.forEach((a, i) => {
    const k = m.keys[i]
    if (k) rows.push([k, a.value])
  })
  rows.sort((a, b) => b[1] - a[1] || (a[0] > b[0] ? 1 : -1))
  return { kind: 'regions', layer: m.layer, ...(m.scope ? { scope: m.scope } : {}), file: m.file, column, matched: m.matched, total: m.total, ...(m.collisions ? { collisions: m.collisions } : {}), rows }
}

// lat/lng columns with valid ranges (>= 80% of the filled rows): the rows a point map would draw, [lat, lng, value, label?].
function pointsCandidate(columns: Json, rows: Json): Json | null {
  const latCol = columns.find((c: Json) => c.type === 'numeric' && LAT_RE.test(c.name))?.name
  const lngCol = columns.find((c: Json) => c.type === 'numeric' && LNG_RE.test(c.name))?.name
  if (!latCol || !lngCol) return null
  const valueCol = columns.find((c: Json) => c.type === 'numeric' && c.name !== latCol && c.name !== lngCol)?.name
  const labelCol = columns.find((c: Json) => c.type === 'categorical')?.name
  const pts: Json[] = []
  let filled = 0
  for (const r of rows) {
    const lat = toChartNumber(r[latCol])
    const lng = toChartNumber(r[lngCol])
    if (lat == null || lng == null) continue
    filled++
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) continue
    const v = valueCol ? toChartNumber(r[valueCol]) : 1
    if (v == null) continue
    const label = labelCol && r[labelCol] != null ? String(r[labelCol]).trim() : ''
    pts.push(label ? [lat, lng, v, label.slice(0, 80)] : [lat, lng, v])
  }
  if (!pts.length || pts.length / filled < 0.8) return null
  const kept = pts.slice(0, MAX_GEO_POINTS)
  const group = valueCol || 'pontos'
  const points: ScatterPoint[] = kept.map((p) => ({ x: p[1], y: p[0], group, ...(p[3] ? { label: p[3] } : {}) }))
  return {
    title: valueCol ? `${humanize(valueCol)} por coordenadas` : 'Pontos por coordenadas',
    xLabel: lngCol,
    yLabel: latCol,
    data: { points },
    descriptors: { shape: 'points', rows: points.length, groups: 1 },
    geo: { kind: 'points', latColumn: latCol, lngColumn: lngCol, total: filled, rows: kept },
  }
}

// ---- descriptors: facts about a dataset, never a verdict about its chart form ----------------------------------------------------------------------

type Signs = 'positive' | 'negative' | 'mixed'
function signsOf(values: number[]): Signs {
  if (values.every((v) => v >= 0)) return 'positive'
  if (values.every((v) => v <= 0)) return 'negative'
  return 'mixed'
}
/** shape, how many rows (categories, periods, bins), how many series, what the labels are and the signs of the values. Pure and deterministic. */
function seriesDescriptors(shape: 'series' | 'matrix' | 'bins', series: Array<{ name: string; data: Array<{ label: string; value: number | null }> }>): Json {
  const rows = series[0]?.data.length ?? 0
  const values = series.flatMap((s) => s.data.map((d) => d.value).filter((v): v is number => typeof v === 'number'))
  return {
    shape,
    rows,
    series: series.length,
    ...(shape === 'bins' ? {} : { labels: classifyLabels((series[0]?.data ?? []).map((d) => d.label)).kind }),
    signs: signsOf(values),
  }
}

/**
 * The ChartData behind a candidate, for Mode 1 refs. A current candidate carries it in `data`; one an older turn stored (chartType + series) is
 * read as series, a scatter as points.
 */
export function candidateData(c: Json): ChartData | null {
  if (c?.data && typeof c.data === 'object' && (Array.isArray(c.data.series) || Array.isArray(c.data.points))) return c.data as ChartData
  if (Array.isArray(c?.series)) {
    if (c.chartType === 'scatter') {
      const points: ScatterPoint[] = c.series.flatMap((s: Json) => (Array.isArray(s?.data) ? s.data : []).map((p: Json) => ({ x: p.x, y: p.y, group: s.name, ...(p.label ? { label: p.label } : {}) })))
      return { points }
    }
    return { series: c.series }
  }
  return null
}

/** The chart type an old candidate named (chartType), as a v2 type, for a ref that gives none; current candidates name none. */
export function candidateTypeHint(c: Json): string | undefined {
  const t = c?.chartType
  if (t === 'pivot') return 'heatmap'
  return typeof t === 'string' && ['bar', 'line', 'area', 'pie', 'heatmap', 'scatter', 'histogram'].includes(t) ? t : undefined
}

// Builds up to a handful of real, aggregated chart candidates from a sheet's
// (or a Genie query's) rows — an array of objects keyed by column name.
// A "dimension" is anything usable as a chart's x-axis/category: text
// columns, date columns, and low-cardinality numeric columns (year, month,
// a region code) that are clearly a grouping key, not a measure, because
// they repeat across rows. Dimension x measure -> bar/pie; a time-like or
// date dimension x measure -> line, sorted chronologically.
function buildChartCandidates(sheetName: Json, headers: Json, rows: Json, columns: Json) {
  const candidates = []
  const isRepeatingDimension = (c: Json) =>
    c.distinctCount != null && c.distinctCount >= 2 && c.distinctCount <= MAX_CATEGORIES && c.distinctCount < rows.length

  const timeCols = columns
    .filter((c: Json) => c.type === 'date' || (c.type === 'numeric' && TIME_LIKE_NAME_RE.test(c.name) && isRepeatingDimension(c)))
    .map((c: Json) => c.name)
  const categoricalCols = columns
    .filter((c: Json) => !timeCols.includes(c.name) && (c.type === 'categorical' || (c.type === 'numeric' && isRepeatingDimension(c))))
    .map((c: Json) => c.name)
  const geoIndex = loadGeoKeyIndex()
  const geoCols = geoDimensions(columns, rows, geoIndex).filter((n) => !timeCols.includes(n))
  const points = geoIndex ? pointsCandidate(columns, rows) : null
  const measureCols = columns
    .filter((c: Json) => c.type === 'numeric' && !timeCols.includes(c.name) && !categoricalCols.includes(c.name))
    .filter((c: Json) => !points || (c.name !== points.yLabel && c.name !== points.xLabel))
    .map((c: Json) => c.name)

  // sorted by value (top `max`), or with `inRowOrder` the same top `max` back in the order the rows first named them (geo claims go by row order)
  const aggregateBy = (keyCol: Json, valueCol: Json, max = MAX_CATEGORIES, inRowOrder = false) => {
    const agg = new Map()
    for (const r of rows) {
      const key = String(r[keyCol] ?? '—').trim() || '—'
      const val = Number(r[valueCol])
      if (isNaN(val)) continue
      agg.set(key, (agg.get(key) || 0) + val)
    }
    const top = [...agg.entries()].map(([label, value], idx) => ({ label, value, idx })).sort((a, b) => b.value - a.value).slice(0, max)
    if (inRowOrder) top.sort((a, b) => a.idx - b.idx)
    return top.map(({ label, value }) => ({ label, value: Math.round(value * 100) / 100 }))
  }

  const barKeys = [...categoricalCols.slice(0, 2), ...geoCols.filter((n: string) => !categoricalCols.slice(0, 2).includes(n)).slice(0, 1)]
  for (const keyCol of barKeys) {
    const isGeo = geoCols.includes(keyCol)
    for (const valueCol of measureCols.slice(0, 5)) {
      const full = aggregateBy(keyCol, valueCol, isGeo ? MAX_GEO_REGIONS : MAX_CATEGORIES)
      const data = full.slice(0, isGeo ? MAX_BAR_POINTS : MAX_CATEGORIES)
      if (data.length < 2) continue
      const id: string = `c${candidates.length + 1}`
      const geo = isGeo && geoIndex ? regionsDescriptor(geoIndex, keyCol, aggregateBy(keyCol, valueCol, MAX_GEO_REGIONS, true)) : undefined
      candidates.push({
        id,
        title: `${humanize(valueCol)} por ${humanize(keyCol)}`,
        data: { series: [{ name: valueCol, data }] },
        descriptors: seriesDescriptors('series', [{ name: valueCol, data }]),
        ...(geo ? { geo } : {}),
      })
    }
  }

  for (const timeCol of timeCols.slice(0, 1)) {
    for (const valueCol of measureCols.slice(0, 5)) {
      const data = aggregateBy(timeCol, valueCol).sort((a, b) => (a.label > b.label ? 1 : -1))
      if (data.length < 2) continue
      candidates.push({
        id: `c${candidates.length + 1}`,
        title: `${humanize(valueCol)} ao longo do tempo`,
        data: { series: [{ name: valueCol, data }] },
        descriptors: seriesDescriptors('series', [{ name: valueCol, data }]),
      })
    }
  }

  const all = [...candidates.slice(0, 15), ...buildAnalysisCandidates(rows, { timeCols, categoricalCols, measureCols }), ...(points ? [points] : [])]
  all.forEach((c, i) => (c.id = `c${i + 1}`))
  return all
}

// Richer analysis kinds (W2-9), appended AFTER the original bar/pie/line
// candidates so their ids never shift. Same data-honesty rule: every number is
// computed here from the real rows, the model only picks and narrates.
//   matrix           two dimensions x the first measure (sum), one series per
//                    column key, rows aligned; a missing combination is null
//                    (one dataset: whether it reads as a pivot or a heatmap is the model's call)
//   bins             distribution of a measure (shared Sturges binning)
//   points           two measures as x/y, grouped by the first dimension
const MAX_PIVOT_ROWS = 20
const MAX_PIVOT_COLS = 12
const MAX_SCATTER_POINTS = 500
const MAX_SCATTER_GROUPS = 6
const MIN_HISTOGRAM_VALUES = 10
const MAX_ANALYSIS_CANDIDATES = 10

const keyOf = (v: Json) => String(v ?? '—').trim() || '—'
const round2 = (n: Json) => Math.round(n * 100) / 100

function pivotSeries(rows: Json, rowCol: Json, colCol: Json, valueCol: Json, chronological: Json) {
  const cells = new Map() // row -> col -> sum
  const rowTotals = new Map()
  const colTotals = new Map()
  for (const r of rows) {
    const val = toChartNumber(r[valueCol])
    if (val == null) continue
    const rk = keyOf(r[rowCol])
    const ck = keyOf(r[colCol])
    if (!cells.has(rk)) cells.set(rk, new Map())
    const row = cells.get(rk)
    row.set(ck, (row.get(ck) || 0) + val)
    rowTotals.set(rk, (rowTotals.get(rk) || 0) + val)
    colTotals.set(ck, (colTotals.get(ck) || 0) + val)
  }
  // biggest rows/columns first (ties by label, so the order is total); a time
  // dimension as columns keeps its chronological order instead
  const byTotal = (m: Json) => [...m.entries()].sort((a, b) => b[1] - a[1] || (a[0] > b[0] ? 1 : -1)).map(([k]) => k)
  const rowKeys = byTotal(rowTotals).slice(0, MAX_PIVOT_ROWS)
  let colKeys = byTotal(colTotals).slice(0, MAX_PIVOT_COLS)
  if (chronological) colKeys = colKeys.sort((a, b) => (a > b ? 1 : a < b ? -1 : 0))
  return colKeys.map((ck) => ({
    name: ck,
    data: rowKeys.map((rk) => {
      const v = cells.get(rk)?.get(ck)
      return { label: rk, value: v == null ? null : round2(v) }
    }),
  }))
}

function scatterSeries(rows: Json, xCol: Json, yCol: Json, groupCol: Json) {
  const points = []
  for (const r of rows) {
    const x = toChartNumber(r[xCol])
    const y = toChartNumber(r[yCol])
    if (x == null || y == null) continue
    points.push({ group: groupCol ? keyOf(r[groupCol]) : yCol, x, y })
  }
  // deterministic down-sampling: an even stride over the row order
  const stride = Math.max(1, Math.ceil(points.length / MAX_SCATTER_POINTS))
  const kept = points.filter((_, i) => i % stride === 0).slice(0, MAX_SCATTER_POINTS)
  const groups = new Map()
  for (const p of kept) {
    if (!groups.has(p.group)) groups.set(p.group, [])
    groups.get(p.group).push({ label: '', x: p.x, y: p.y })
  }
  return [...groups.entries()].map(([name, data]) => ({ name, data }))
}

function buildAnalysisCandidates(rows: Json, { timeCols, categoricalCols, measureCols }: Json) {
  const out: Json[] = []
  const push = (c: Json) => out.push({ id: `c${out.length + 1}`, ...c })
  const valueCol = measureCols[0]

  // pivot/heatmap over the first two dimension pairs (time goes to the columns)
  const dims = [...categoricalCols.slice(0, 2).map((name: Json) => ({ name, time: false })), ...timeCols.slice(0, 1).map((name: Json) => ({ name, time: true }))]
  const pairs = []
  for (let i = 0; i < dims.length; i++) for (let j = i + 1; j < dims.length; j++) pairs.push([dims[i], dims[j]])
  if (valueCol) {
    for (const [a, b] of pairs.slice(0, 2)) {
      const [rowDim, colDim] = a.time ? [b, a] : [a, b]
      const series = pivotSeries(rows, rowDim.name, colDim.name, valueCol, colDim.time)
      if (series.length < 2 || (series[0]?.data.length ?? 0) < 2) continue
      const meta = { rowLabel: rowDim.name, colLabel: colDim.name, valueLabel: valueCol, data: { series }, descriptors: seriesDescriptors('matrix', series) }
      push({ title: `${humanize(valueCol)} por ${humanize(rowDim.name)} e ${humanize(colDim.name)}`, ...meta })
    }
  }

  for (const col of measureCols.slice(0, 2)) {
    const nums = rows.map((r: Json) => toChartNumber(r[col])).filter((n: Json) => n != null)
    if (nums.length < MIN_HISTOGRAM_VALUES || new Set(nums).size < 5) continue
    const data = histogramBins(nums).map(({ label, value }) => ({ label, value }))
    push({ title: `Distribuição de ${humanize(col)}`, valueLabel: col, data: { series: [{ name: col, data }] }, descriptors: seriesDescriptors('bins', [{ name: col, data }]) })
  }

  const groupCol = categoricalCols.find((c: Json) => {
    const n = new Set(rows.map((r: Json) => keyOf(r[c]))).size
    return n >= 2 && n <= MAX_SCATTER_GROUPS
  })
  const measurePairs = []
  const m = measureCols.slice(0, 3)
  for (let i = 0; i < m.length; i++) for (let j = i + 1; j < m.length; j++) measurePairs.push([m[i], m[j]])
  for (const [xCol, yCol] of measurePairs.slice(0, 2)) {
    const series = scatterSeries(rows, xCol, yCol, groupCol)
    const count = series.reduce((a, s) => a + s.data.length, 0)
    if (count < 5) continue
    const pts: ScatterPoint[] = series.flatMap((g) => g.data.map((p: Json) => ({ x: p.x, y: p.y, group: g.name })))
    push({ title: `${humanize(yCol)} vs ${humanize(xCol)}`, xLabel: xCol, yLabel: yCol, data: { points: pts }, descriptors: { shape: 'points', rows: pts.length, groups: series.length } })
  }

  return out.slice(0, MAX_ANALYSIS_CANDIDATES)
}

function sheetToRows(ws: Json) {
  const rows = XLSX.utils.sheet_to_json<Json>(ws, { defval: null, raw: true })
  return rows.slice(0, MAX_ROWS_SCANNED)
}

function analyzeWorkbook(wb: Json) {
  const sheets = []
  const chartCandidates = []
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name]
    const rows = sheetToRows(ws)
    if (!rows.length) {
      sheets.push({ name, headers: [], rowCount: 0, columns: [] })
      continue
    }
    const headers = Object.keys(rows[0])
    const columns = headers.map((h) => summarizeColumn(h, rows.map((r) => r[h])))
    sheets.push({ name, headers, rowCount: rows.length, columns })
    for (const cand of buildChartCandidates(name, headers, rows, columns)) {
      chartCandidates.push(cand)
    }
  }
  // re-number ids globally so refs are unambiguous across sheets
  chartCandidates.forEach((c, i) => (c.id = `candidate_${i + 1}`))
  return { sheets, chartCandidates }
}

export function analyzeSpreadsheet(filename: Json, buffer: Json) {
  const e = ext(filename)
  const wb =
    e === 'csv'
      ? XLSX.read(buffer.toString('utf-8'), { type: 'string', raw: true })
      : XLSX.read(buffer, { type: 'buffer' })
  return analyzeWorkbook(wb)
}

export function isSpreadsheet(filename: Json) {
  return ['xlsx', 'xls', 'csv'].includes(ext(filename))
}

// Same deterministic candidate-building heuristic as analyzeSpreadsheet, but
// for tabular data that didn't come from an uploaded file — e.g. rows a
// Genie Space query returned mid-conversation. `rows` is an array of plain
// objects keyed by column name; ids are local (`c1`, `c2`, ...) and must be
// re-numbered by the caller into the shared `candidate_N` namespace.
export function chartCandidatesFromRows(sourceLabel: Json, rows: Json) {
  if (!rows?.length) return []
  const headers = Object.keys(rows[0])
  const columns = headers.map((h) => summarizeColumn(h, rows.map((r: Json) => r[h])))
  return buildChartCandidates(sourceLabel, headers, rows, columns)
}

// Compact, LLM-facing description of chart candidates: enough to pick/narrate,
// never the raw data points a model could copy verbatim into hallucinated text.
export function describeCandidates(candidates: Json) {
  return candidates.map(describeCandidate).join('\n')
}

const GEO_LAYER_PT: Record<string, string> = { world: 'países', 'br-uf': 'estados (UF)', 'br-mun': 'municípios' }
// The model learns the data is geographic (so it MAY choose a map) but never sees the rows or keys.
function geoNote(c: Json): string {
  const g = c.geo
  if (g?.kind === 'regions') return ` — mapa possível: ${GEO_LAYER_PT[g.layer] ?? g.layer}, ${g.matched}/${g.total} reconhecidos`
  if (g?.kind === 'points') return ` — mapa por coordenadas possível: ${g.rows.length} pontos`
  return ''
}

function describeCandidate(c: Json) {
  return describeCandidateBase(c) + geoNote(c)
}

const LABELS_PT: Record<string, [string, string]> = { temporal: ['pontos no tempo', 'sequência temporal'], ordinal: ['níveis ordenados', 'escala com ordem própria'], categorical: ['categorias', 'rótulos sem ordem'] }
const SIGNS_PT: Record<string, string> = { positive: 'valores positivos', negative: 'valores negativos', mixed: 'valores positivos e negativos' }

// Descriptors only: the shape of the data and facts about it. Never a chart type, never the points (the first categories are named so the model can narrate).
function describeCandidateBase(c: Json) {
  const head = `- ${c.id}: "${c.title}" — `
  const d = c.descriptors ?? legacyDescriptors(c)
  const signs = SIGNS_PT[d.signs] ?? ''
  const series = c.data?.series ?? c.series ?? []
  if (d.shape === 'points') {
    const groups = [...new Set((c.data?.points ?? []).map((p: Json) => p.group).filter(Boolean))]
    return head + `${d.rows} pontos (x=${c.xLabel}, y=${c.yLabel})` + (groups.length ? `, grupos: ${groups.join(', ')}` : '')
  }
  if (d.shape === 'matrix') {
    return head + `${d.rows} linhas × ${d.series} colunas (${c.rowLabel} × ${c.colLabel}, soma de ${c.valueLabel}), ${signs}`
  }
  if (d.shape === 'bins') {
    return head + `${d.rows} faixas de ${c.valueLabel} (distribuição de uma medida)`
  }
  const [noun, kind] = LABELS_PT[d.labels] ?? LABELS_PT.categorical!
  return head + `${d.rows} ${noun} (${kind}), ${signs}, primeiros: ${series[0]?.data.slice(0, 3).map((p: Json) => `${p.label}=${p.value}`).join(', ')}`
}

// A candidate an older turn stored has no descriptors: derive them from its series.
function legacyDescriptors(c: Json): Json {
  const t = c?.chartType
  if (t === 'scatter') return { shape: 'points', rows: (c.series ?? []).reduce((a: number, s: Json) => a + (s.data?.length ?? 0), 0) }
  if (t === 'pivot' || t === 'heatmap') return { ...seriesDescriptors('matrix', c.series ?? []) }
  if (t === 'histogram') return { ...seriesDescriptors('bins', c.series ?? []) }
  return seriesDescriptors('series', c.series ?? [])
}
