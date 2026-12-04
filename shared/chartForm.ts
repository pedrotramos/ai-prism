// The form of a chart is decided by the SERVER, from the data (design-charts.md §5.1, ADR-C1). One pure function per question, so the whole
// policy is a table of cases with tests (rules 1-8, first match wins), like Metabase's sensibility ranking:
//
//   detectExplicitChartRequest   what the USER asked for ("faz em pizza"), from the user's own text only
//   classifyLabels               temporal | ordinal | categorical, with the sort order of the labels
//   chooseChartForm              rules 1-8 -> { chartType, orientation, order, reason }
//   applyChartForm               sorts, sets the orientation, stamps formAdjusted (or turns a single value into a table)
//   chartDataSignature           the data without its form: two blocks with the same signature are the same dataset (ADR-C2)
//   CHART_FORM_RULES_PT          the same rules as prompt text, so the model mostly agrees and the server rarely corrects it
//
// Imported by the server (blocks.ts, analysis.ts). The client only needs the types. No I/O, no clock, no locale beyond the label dictionaries
// below (pt, en, es).
import type { ChartKind } from './chartValue.ts'

export type FormReason =
  | 'kept'
  | 'explicit_request'
  | 'categorical_labels'
  | 'temporal_labels'
  | 'ordinal_labels'
  | 'pie_not_requested'
  | 'pie_too_many_parts'
  | 'pie_negative'
  | 'single_value'
  | 'geo_labels'
  | 'too_few_regions'
  | 'too_few_time_points'

/** The kinds a decision may name: today's chart kinds, a table (a single value is not a chart) and the choropleth the geo task (C4) renders. */
export type FormKind = ChartKind | 'choropleth' | 'table'

export type LabelClass = { kind: 'temporal' | 'ordinal' | 'categorical'; order?: number[] } // order = sort index per label
export interface ExplicitChartRequest {
  kind: ChartKind
} // from the user's text only

/** A point of any chart series: label/value kinds carry `value`, a scatter carries `x` and `y`. */
export interface FormPoint {
  label: string
  value?: number | null
  x?: number
  y?: number
}
export interface FormSeries {
  name: string
  data: FormPoint[]
}
/** What the geo matcher (shared/geo/match.ts, C4) reports: how many labels resolved to a region. Until C4 the server passes null. */
export interface GeoMatchInfo {
  matched: number
  total: number
}
export interface ChartFormInput {
  chartType: ChartKind
  series: FormSeries[]
  explicit: ExplicitChartRequest | null
  geo: GeoMatchInfo | null
}
export interface ChartFormDecision {
  chartType: FormKind // 'table' = not a chart (single value)
  orientation: 'vertical' | 'horizontal'
  order: 'value_desc' | 'chronological' | 'natural' | 'given'
  reason: FormReason
}

/** The fields of a chart block this module reads or writes; every other field passes through untouched. */
export interface ChartBlockLike {
  type: 'chart'
  chartType: ChartKind
  title?: string
  series: FormSeries[]
  orientation?: 'horizontal'
  formAdjusted?: { from: ChartKind; reason: FormReason }
  [k: string]: unknown
}
export interface TableBlockLike {
  type: 'table'
  title?: string
  columns: string[]
  rows: unknown[][]
  formAdjusted?: { from: ChartKind; reason: FormReason }
  [k: string]: unknown
}

// ── thresholds (judgment, design §5.1; the table is in the tests) ───────────────────────────────────────────────────────
const MATCH_SHARE = 0.8 // labels that must parse (or match a region) before a class (or a map) is trusted
const MIN_TIME_POINTS = 3
const MIN_REGIONS = 6
const PIE_MIN_PARTS = 2
const PIE_MAX_PARTS = 6
const HORIZONTAL_ABOVE_CATEGORIES = 8
const HORIZONTAL_ABOVE_CHARS = 14

const fold = (s: unknown): string =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()

// ── explicit requests ──────────────────────────────────────────────────────────────────────────────────────────────────
// A kind word counts only in a chart context ("gráfico de linha", "line chart", "em pizza", "as a donut"): "linha de produtos" and "pizza" as a data
// subject are not requests. heatmap / scatter / histogram are unambiguous and match bare. "mapa" (geo) is added with the map kinds (C4).
const KIND_WORDS: Array<{ kind: ChartKind; re: string; bare?: boolean; verb?: boolean }> = [
  { kind: 'pie', re: 'pizzas?|pies?|tortas?|roscas?|donuts?|doughnuts?|pastel|setores', verb: true },
  { kind: 'line', re: 'linhas?|lines?|lineas?|linea' },
  { kind: 'bar', re: 'barras?|bars?|colunas?|columnas?|columns?', verb: true },
  { kind: 'area', re: 'areas?' },
  { kind: 'scatter', re: 'dispersao|dispersion|dispersiones|scatter', bare: true },
  { kind: 'histogram', re: 'histogramas?|histograms?', bare: true },
]
const CHART_WORD = '(?:grafico|graficos|chart|charts|plot|graph|diagrama)'
const HEATMAP_RE = /\bmapa\s+de\s+calor\b|\bmapa\s+termico\b|\bheat\s*maps?\b/

// Negation (pt, en, es). A form named after a negation cue, in the same clause, is NOT a request ("não em linha", "not a pie chart", "sin torta",
// "instead of a pie chart"). A clause ends at . ; : ! ? , a newline or a contrast word (mas, but, pero, e sim). With a negated and an affirmative
// mention, the affirmative one is the request. The cue may sit up to 3 words before the form ("não use um gráfico de linha").
const CLAUSE_BREAK = /[.;:!?\n,]|\b(?:mas|porem|but|however|pero|sino|e sim|and instead)\b/g
const NEGATION_CUE =
  /(?:\b(?:nao|nunca|jamais|nem|sem|not|never|without|sin|tampoco|ni|nada de|em vez de|ao inves de|no lugar de|instead of|rather than|in place of|en vez de|en lugar de|do not|don'?t|dont|no quiero|nao quero|no uses?|no usar|no hagas|no dibujes|no muestres|nao use|nao faca|nao desenhe|no)\b)(?:\s+\S+){0,3}\s*$/
// bare "no" is "in the" in pt ("no gráfico de linha"): it negates only before a hit that starts like "en ..." (es) or reads "<kind> chart" (en)
const BARE_NO = /\bno\s*$/

function isNegated(t: string, hitIndex: number, hitText: string, kindFirst: boolean): boolean {
  const before = t.slice(0, hitIndex)
  let start = 0
  for (const m of before.matchAll(CLAUSE_BREAK)) start = (m.index ?? 0) + m[0].length
  const prefix = before.slice(start)
  const cue = NEGATION_CUE.exec(prefix)
  if (!cue) return false
  const head = prefix.slice(cue.index)
  if (/^no\b/.test(head) && !/^no\s+(?:quiero|uses?|usar|hagas|dibujes|muestres)\b/.test(head)) {
    // a bare "no": only "no en <kind>" (es), "no <kind> chart" (en) or "no <kind>" right before the form
    const adjacent = BARE_NO.test(prefix) || /^no\s+(?:an?\s+|un\s+|una\s+)?$/.test(head)
    return adjacent && (/^en\b/.test(hitText) || kindFirst)
  }
  return true
}

export function detectExplicitChartRequest(userText: string): ExplicitChartRequest | null {
  if (typeof userText !== 'string' || !userText.trim()) return null
  const t = fold(userText)
  const hits: Array<{ index: number; kind: ChartKind; negated: boolean }> = []
  const heat = HEATMAP_RE.exec(t)
  if (heat) hits.push({ index: heat.index, kind: 'heatmap', negated: isNegated(t, heat.index, heat[0], true) })
  for (const { kind, re, bare, verb } of KIND_WORDS) {
    const patterns = [
      `\\b${CHART_WORD}\\s+(?:de\\s+|en\\s+|of\\s+|em\\s+|tipo\\s+)?(?:an?\\s+|um\\s+|una\\s+)?(?:${re})\\b`,
      `\\b(?:${re})\\s+${CHART_WORD}\\b`,
      `\\b(?:em|como|en|in|as|tipo|formato|estilo|na\\s+forma\\s+de)\\s+(?:um\\s+|uma\\s+|a\\s+|an\\s+|una\\s+)?(?:${re})\\b`,
    ]
    if (bare) patterns.push(`\\b(?:${re})\\b`)
    // "quero barras" / "make pies": only for the words that are not also everyday nouns ("linha", "area" are left out)
    if (verb) patterns.push(`\\b(?:quero|queria|quiero|quisiera|faz|faca|fazer|make|want|use|usa|usar|uses|dame|give me|show|mostre|muestra|prefiro|prefiero|prefer|prefers|preferably|i'?d rather(?: have| use| see| get)?|would rather(?: have| use| see| get)?|mejor|melhor)\\s+(?:um\\s+|uma\\s+|a\\s+|an\\s+|una\\s+|as\\s+|os\\s+|las\\s+|los\\s+)?(?:${re})\\b`)
    patterns.forEach((p, i) => {
      for (const m of t.matchAll(new RegExp(p, 'g'))) hits.push({ index: m.index ?? 0, kind, negated: isNegated(t, m.index ?? 0, m[0], i === 1 || i === 3) })
    })
  }
  // the first AFFIRMATIVE mention is the request; a form that is only ever negated is not one
  const affirmative = hits.filter((h) => !h.negated).sort((a, b) => a.index - b.index)
  const first = affirmative[0]
  return first ? { kind: first.kind } : null
}

// ── label classification ───────────────────────────────────────────────────────────────────────────────────────────────
const MONTHS: Record<string, number> = {}
for (const [m, names] of Object.entries({
  1: ['janeiro', 'jan', 'january', 'enero', 'ene'],
  2: ['fevereiro', 'fev', 'february', 'feb', 'febrero'],
  3: ['marco', 'mar', 'march', 'marzo'],
  4: ['abril', 'abr', 'april', 'apr'],
  5: ['maio', 'mai', 'may', 'mayo'],
  6: ['junho', 'jun', 'june', 'junio'],
  7: ['julho', 'jul', 'july', 'julio'],
  8: ['agosto', 'ago', 'august', 'aug'],
  9: ['setembro', 'set', 'september', 'sep', 'sept', 'septiembre', 'setiembre'],
  10: ['outubro', 'out', 'october', 'oct', 'octubre'],
  11: ['novembro', 'nov', 'november', 'noviembre'],
  12: ['dezembro', 'dez', 'december', 'dec', 'diciembre', 'dic'],
}))
  for (const n of names) MONTHS[n] = Number(m)

const WEEKDAYS: Record<string, number> = {}
for (const [i, names] of [
  ['segunda', 'seg', 'monday', 'mon', 'lunes', 'lun'],
  ['terca', 'ter', 'tuesday', 'tue', 'tues', 'martes'],
  ['quarta', 'qua', 'wednesday', 'wed', 'miercoles', 'mie'],
  ['quinta', 'qui', 'thursday', 'thu', 'thur', 'thurs', 'jueves', 'jue'],
  ['sexta', 'sex', 'friday', 'fri', 'viernes', 'vie'],
  ['sabado', 'sab', 'saturday', 'sat'],
  ['domingo', 'dom', 'sunday', 'sun', 'domingo'],
].entries())
  for (const n of names) WEEKDAYS[n] = i

// scales that carry their own order (rank within the scale; a label set is read against one scale at a time)
const SCALES: Record<string, number> = {}
for (const scale of [
  ['discordo totalmente', 'discordo', 'neutro', 'concordo', 'concordo totalmente'],
  ['strongly disagree', 'disagree', 'neutral', 'agree', 'strongly agree'],
  ['totalmente en desacuerdo', 'en desacuerdo', 'neutral', 'de acuerdo', 'totalmente de acuerdo'],
  ['muito ruim', 'ruim', 'regular', 'bom', 'muito bom'],
  ['very poor', 'poor', 'fair', 'good', 'very good'],
  ['muy malo', 'malo', 'regular', 'bueno', 'muy bueno'],
  ['muito insatisfeito', 'insatisfeito', 'neutro', 'satisfeito', 'muito satisfeito'],
  ['very dissatisfied', 'dissatisfied', 'neutral', 'satisfied', 'very satisfied'],
  ['baixo', 'medio', 'alto'],
  ['low', 'medium', 'high'],
  ['bajo', 'medio', 'alto'],
  ['pequeno', 'medio', 'grande'],
  ['small', 'medium', 'large'],
])
  scale.forEach((n, i) => {
    SCALES[n] ??= i
  })

const year2 = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y))
const utc = (y: number, m: number, d = 1) => Date.UTC(y, m - 1, d)

/** A sort key for a label that reads as a point in time, else null. Weekdays are NOT time (they cycle): they are ordinal. */
function temporalKey(label: string): number | null {
  const raw = String(label ?? '').trim()
  const s = fold(raw)
  let m: RegExpExecArray | null
  if ((m = /^(\d{4})-(\d{2})-(\d{2})(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?$/.exec(s))) {
    const t = Date.parse(raw)
    return Number.isFinite(t) ? t : utc(Number(m[1]), Number(m[2]), Number(m[3]))
  }
  if ((m = /^(\d{4})-(\d{2})$/.exec(s))) return Number(m[2]) >= 1 && Number(m[2]) <= 12 ? utc(Number(m[1]), Number(m[2])) : null
  if ((m = /^(\d{2})\/(\d{4})$/.exec(s))) return Number(m[1]) >= 1 && Number(m[1]) <= 12 ? utc(Number(m[2]), Number(m[1])) : null
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) {
    const a = Number(m[1])
    const b = Number(m[2])
    const [d, mo] = b > 12 ? [b, a] : [a, b] // day first (pt, es); month first only when it cannot be a month
    return mo >= 1 && mo <= 12 && d >= 1 && d <= 31 ? utc(Number(m[3]), mo, d) : null
  }
  if ((m = /^(\d{4})$/.exec(s))) return Number(m[1]) >= 1900 && Number(m[1]) <= 2100 ? utc(Number(m[1]), 1) : null
  if ((m = /^([a-z]+)\.?(?:[\s/.,-]+(?:de\s+)?(\d{4}|\d{2}))?$/.exec(s))) {
    const mo = MONTHS[m[1] ?? '']
    if (mo) return utc(m[2] ? year2(m[2]) : 2000, mo)
  }
  const q = (y: string | undefined, n: string | undefined, size: number) => (y && n ? utc(year2(y), (Number(n) - 1) * size + 1) : null)
  if ((m = /^q([1-4])[\s/-]*(\d{4}|\d{2})$/.exec(s))) return q(m[2], m[1], 3)
  if ((m = /^(\d{4})[\s/-]*q([1-4])$/.exec(s))) return q(m[1], m[2], 3)
  if ((m = /^([1-4])t[\s/-]*(\d{4}|\d{2})$/.exec(s))) return q(m[2], m[1], 3)
  if ((m = /^t([1-4])[\s/-]*(\d{4}|\d{2})$/.exec(s))) return q(m[2], m[1], 3)
  if ((m = /^([1-4])[o°]?\s*(?:trimestre|trim|quarter)\s*(?:de\s+)?(\d{4}|\d{2})$/.exec(s))) return q(m[2], m[1], 3)
  if ((m = /^s([12])[\s/-]*(\d{4}|\d{2})$/.exec(s))) return q(m[2], m[1], 6)
  if ((m = /^(\d{4})[\s/-]*s([12])$/.exec(s))) return q(m[1], m[2], 6)
  if ((m = /^([12])s[\s/-]*(\d{4}|\d{2})$/.exec(s))) return q(m[2], m[1], 6)
  return null
}

const NUM = '(\\d+(?:[.,]\\d+)?)'
const toNum = (s: string | undefined) => Number(String(s ?? '').replace(',', '.'))

/** A sort key for a label with a natural order: weekdays, scales (Likert...), numbers and numeric ranges ("18-24 anos", "35+", "até 10"). */
function ordinalKey(label: string): number | null {
  const s = fold(label).replace(/-feira$/, '').replace(/\s+/g, ' ')
  if (s in SCALES) return SCALES[s] ?? null
  if (s in WEEKDAYS) return WEEKDAYS[s] ?? null
  let m: RegExpExecArray | null
  if ((m = new RegExp(`^(?:ate|up to|<=?|menos de|under|hasta)\\s*${NUM}`).exec(s))) return toNum(m[1]) - 0.5
  if ((m = new RegExp(`^(?:mais de|acima de|over|above|>=?|mas de)\\s*${NUM}`).exec(s))) return toNum(m[1]) + 0.5
  if ((m = new RegExp(`^${NUM}\\s*(?:\\+|ou mais|or more|o mas)`).exec(s))) return toNum(m[1])
  if ((m = new RegExp(`^\\D{0,3}${NUM}\\s*(?:-|a|to|ate|–|—)\\s*\\D{0,3}${NUM}\\D{0,14}$`).exec(s))) return toNum(m[1])
  if ((m = new RegExp(`^-?${NUM}$`).exec(s))) return s.startsWith('-') ? -toNum(m[1]) : toNum(m[1])
  return null
}

function rankByKeys(keys: Array<number | null>): number[] {
  const idx = keys.map((k, i) => ({ k: k ?? Number.POSITIVE_INFINITY, i }))
  idx.sort((a, b) => (a.k === b.k ? a.i - b.i : a.k < b.k ? -1 : 1))
  const rank = new Array<number>(keys.length).fill(0)
  idx.forEach((e, pos) => {
    rank[e.i] = pos
  })
  return rank
}

/** temporal (>= 80% parse as a time), ordinal (>= 80% have a natural order) or categorical. `order` = the sort position of each label. */
export function classifyLabels(labels: string[]): LabelClass {
  const n = labels.length
  if (!n) return { kind: 'categorical' }
  const enough = (keys: Array<number | null>) => keys.filter((k) => k != null).length >= n * MATCH_SHARE
  const tKeys = labels.map(temporalKey)
  if (enough(tKeys)) return { kind: 'temporal', order: rankByKeys(tKeys) }
  const oKeys = labels.map(ordinalKey)
  if (enough(oKeys)) return { kind: 'ordinal', order: rankByKeys(oKeys) }
  return { kind: 'categorical' }
}

// ── the decision ───────────────────────────────────────────────────────────────────────────────────────────────────────
const LABEL_VALUE_KINDS: readonly string[] = ['bar', 'line', 'area', 'pie']
const FORM_SPECIFIC: readonly string[] = ['scatter', 'histogram', 'pivot', 'heatmap']

function uniqueLabels(series: FormSeries[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const s of series) {
    for (const p of s.data) {
      const l = String(p.label ?? '')
      if (!seen.has(l)) {
        seen.add(l)
        out.push(l)
      }
    }
  }
  return out
}

function orientationFor(chartType: FormKind, labels: string[]): 'vertical' | 'horizontal' {
  if (chartType !== 'bar') return 'vertical'
  const longest = labels.reduce((a, l) => Math.max(a, l.length), 0)
  return labels.length > HORIZONTAL_ABOVE_CATEGORIES || longest > HORIZONTAL_ABOVE_CHARS ? 'horizontal' : 'vertical'
}

function pieFits(series: FormSeries[]): boolean {
  const only = series.length === 1 ? series[0] : undefined
  if (!only || only.data.length < PIE_MIN_PARTS || only.data.length > PIE_MAX_PARTS) return false
  return only.data.every((p) => typeof p.value === 'number' && p.value >= 0)
}

function geoFits(geo: GeoMatchInfo | null, series: FormSeries[]): geo is GeoMatchInfo {
  return !!geo && geo.total > 0 && geo.matched / geo.total >= MATCH_SHARE && series.length === 1
}

export function chooseChartForm(input: ChartFormInput): ChartFormDecision {
  const { chartType, series, explicit, geo } = input
  const labels = uniqueLabels(series)
  const classOf = () => classifyLabels(labels)
  const make = (kind: FormKind, order: ChartFormDecision['order'], reason: FormReason): ChartFormDecision => ({ chartType: kind, orientation: orientationFor(kind, labels), order, reason })
  const barOrder = (): ChartFormDecision['order'] => {
    const c = classOf()
    return c.kind === 'temporal' ? 'chronological' : c.kind === 'ordinal' ? 'natural' : 'value_desc'
  }

  // 1. form-specific shapes are already validated and kept
  if (FORM_SPECIFIC.includes(chartType)) return make(chartType, 'given', 'kept')

  // 2. the user asked for a form and the data fits it
  if (explicit && LABEL_VALUE_KINDS.includes(chartType)) {
    const k = explicit.kind
    const fits = k === 'pie' ? pieFits(series) : k === 'bar' || k === 'line' || k === 'area'
    if (fits) {
      const c = classOf()
      const order: ChartFormDecision['order'] = k === 'pie' ? 'value_desc' : k === 'bar' ? barOrder() : c.kind === 'temporal' ? 'chronological' : 'given'
      return make(k, order, 'explicit_request')
    }
  }

  // 3. one point per series is a figure, not a chart
  if (series.length > 0 && series.every((s) => s.data.length === 1)) return make('table', 'given', 'single_value')

  // 4. regions: a map for 6 or more, bars for fewer
  if (geoFits(geo, series)) return geo.matched >= MIN_REGIONS ? make('choropleth', 'given', 'geo_labels') : make('bar', 'value_desc', 'too_few_regions')

  // 5. time: a line in chronological order (an area only when the model asked for one series of it)
  const cls = classOf()
  if (cls.kind === 'temporal') {
    if (labels.length < MIN_TIME_POINTS) return make('bar', 'chronological', 'too_few_time_points')
    return make(chartType === 'area' && series.length === 1 ? 'area' : 'line', 'chronological', 'temporal_labels')
  }

  // 6. a pie nobody asked for (or that does not fit what was asked) is a ranked bar
  if (chartType === 'pie' || explicit?.kind === 'pie') {
    const only = series.length === 1 ? series[0] : undefined
    const negative = series.some((s) => s.data.some((p) => typeof p.value === 'number' && p.value < 0))
    const reason: FormReason = negative ? 'pie_negative' : only && only.data.length > PIE_MAX_PARTS ? 'pie_too_many_parts' : 'pie_not_requested'
    if (chartType === 'pie' || reason !== 'pie_not_requested') return make('bar', cls.kind === 'ordinal' ? 'natural' : 'value_desc', reason)
  }

  // 7. a natural order (ages, weekdays, scales) is kept
  if (cls.kind === 'ordinal') return make('bar', 'natural', 'ordinal_labels')

  // 8. categories: bars, biggest first
  return make('bar', 'value_desc', 'categorical_labels')
}

// ── applying it ────────────────────────────────────────────────────────────────────────────────────────────────────────
const OTHER = new Set(['outros', 'outras', 'demais', 'others', 'other', 'otros', 'otras'])
const isOther = (label: string) => OTHER.has(fold(label))
const collator = new Intl.Collator('pt')

function sortSeries(series: FormSeries[], order: ChartFormDecision['order']): FormSeries[] {
  if (order === 'given' || series.length === 0) return series
  const labels = uniqueLabels(series)
  const rank = new Map<string, number>()
  if (order === 'value_desc') {
    const ref = series[series.length - 1]
    const val = new Map<string, number>()
    for (const p of ref?.data ?? []) if (!val.has(p.label)) val.set(p.label, typeof p.value === 'number' ? p.value : Number.NEGATIVE_INFINITY)
    const sorted = [...labels].sort((a, b) => {
      const o = Number(isOther(a)) - Number(isOther(b))
      if (o) return o
      const va = val.get(a) ?? Number.NEGATIVE_INFINITY
      const vb = val.get(b) ?? Number.NEGATIVE_INFINITY
      return va === vb ? collator.compare(a, b) : vb - va
    })
    sorted.forEach((l, i) => rank.set(l, i))
  } else {
    const c = classifyLabels(labels)
    labels.forEach((l, i) => rank.set(l, c.order?.[i] ?? i))
  }
  return series.map((s) => ({
    ...s,
    data: s.data
      .map((p, i) => ({ p, i }))
      .sort((a, b) => (rank.get(a.p.label) ?? 0) - (rank.get(b.p.label) ?? 0) || a.i - b.i)
      .map((e) => e.p),
  }))
}

function toTable(block: ChartBlockLike, d: ChartFormDecision): TableBlockLike {
  const labels = uniqueLabels(block.series)
  const lookup = block.series.map((s) => new Map(s.data.map((p) => [p.label, p.value ?? null] as const)))
  const table: TableBlockLike = {
    type: 'table',
    columns: ['', ...block.series.map((s) => s.name)],
    rows: labels.map((l) => [l, ...lookup.map((m) => m.get(l) ?? null)]),
    formAdjusted: { from: block.chartType, reason: d.reason },
  }
  if (block.title) table.title = block.title
  return table
}

/** Sorts, sets the orientation and stamps `formAdjusted` when the kind changed. A single value becomes a table block. */
export function applyChartForm(block: ChartBlockLike, d: ChartFormDecision): ChartBlockLike | TableBlockLike {
  if (d.chartType === 'table') return toTable(block, d)
  const out: ChartBlockLike = { ...block, chartType: d.chartType as ChartKind, series: sortSeries(block.series, d.order) }
  delete out.orientation
  if (d.chartType === 'bar' && d.orientation === 'horizontal') out.orientation = 'horizontal'
  if (block.chartType !== d.chartType) out.formAdjusted = { from: block.chartType, reason: d.reason }
  return out
}

// ── the dataset's identity ─────────────────────────────────────────────────────────────────────────────────────────────
const FNV_OFFSET = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const MASK64 = 0xffffffffffffffffn
const encoder = new TextEncoder()

function fnv1a64(text: string): string {
  let h = FNV_OFFSET
  for (const byte of encoder.encode(text)) h = ((h ^ BigInt(byte)) * FNV_PRIME) & MASK64
  return h.toString(16).padStart(16, '0')
}

/** FNV-1a 64 over the canonical (series name, label, value) tuples, sorted so the row order does not matter. The chart kind is NOT part of it. */
export function chartDataSignature(block: Pick<ChartBlockLike, 'series'>): string {
  const tuples: string[] = []
  for (const s of block.series ?? []) {
    for (const p of s.data ?? []) {
      const cell = typeof p.x === 'number' || typeof p.y === 'number' ? `${p.x ?? ''},${p.y ?? ''}` : String(p.value ?? '')
      tuples.push(JSON.stringify([s.name, String(p.label ?? ''), cell]))
    }
  }
  tuples.sort()
  return fnv1a64(tuples.join('\n'))
}

/** The user's explicit form wins when the data fits it (rule 2). Shared by CHART_POLICY and the deck outline policy, so the two cannot drift. */
export const CHART_FORM_EXPLICIT_PT = 'Se o usuário pedir uma forma específica (linha, barras, pizza, área), respeite-a quando os dados couberem nela.'

// ── the same rules, as prompt text ─────────────────────────────────────────────────────────────────────────────────────
export const CHART_FORM_RULES_PT =
  'ESCOLHA DA FORMA (o app confere e corrige a forma de todo gráfico): desenhe um único gráfico por conjunto de dados — ' +
  'nunca os mesmos números em duas formas (barras e pizza, tabela dinâmica e mapa de calor). ' +
  'Categorias (times, produtos, regiões) → barras ordenadas do maior para o menor (deitadas quando houver mais de 8 ' +
  'categorias ou rótulos longos). Tempo (meses, trimestres, anos; 3 pontos ou mais) → linha em ordem cronológica; nunca ' +
  'linha para categorias. Faixas e escalas com ordem natural (idades, dias da semana, notas) → barras nessa ordem. ' +
  'Pizza só quando o usuário pedir, e só com 2 a 6 partes positivas. Um único valor não é gráfico: escreva-o no texto. ' +
  CHART_FORM_EXPLICIT_PT +
  '\n'
