import { stripUnsafeMarkdownHtml } from '../../../../shared/markdownSafety.ts'
import { stripXmlInvalid, stripXmlInvalidDeep } from '../../../../shared/xmlText.ts'
import { matchSheetCategory } from '../../../sheetGeo.ts'
import { logger } from '../../../log.ts'
import { CHART_TYPES, MAX_SPEC_BYTES } from '../../../../shared/chartSpec.ts'
import { type Json } from './types.ts'

const DECK_QUESTION_TYPES = new Set(['single', 'multi', 'text'])
const MAX_DECK_QUESTIONS = 8
const MAX_QUESTION_OPTIONS = 8


// Coerces the alternate chart shapes a model tends to improvise into the one
// canonical shape sanitizeChartSeries expects (series→data→{label,value}).
// Chart.js/Plotly-flavored `{labels:[...], series:[{values:[...]}]}` is the
// most common drift (it's what leaked as a raw code block before inline charts
// were allowed) — parallel `labels`+`values` arrays are zipped back into
// {label,value} points. Returns raw untouched when it's already the canonical
// array of series, so the normal path is unaffected.
export function normalizeChartSeries(raw: Json, container: Json) {
  if (Array.isArray(raw) && raw.every((s) => s && Array.isArray(s.data))) return raw
  // labels can sit on the chart-level `data` object or alongside the series
  const labels = Array.isArray(container?.labels)
    ? container.labels
    : Array.isArray(container?.data?.labels)
      ? container.data.labels
      : null
  // series may be raw itself, or nested under a `data` wrapper (data.series)
  const seriesList = Array.isArray(raw)
    ? raw
    : Array.isArray(container?.data?.series)
      ? container.data.series
      : null
  if (!Array.isArray(seriesList)) return raw
  return seriesList.map((s, si) => {
    if (s && Array.isArray(s.data)) return s // already canonical points
    const values = Array.isArray(s?.values) ? s.values : Array.isArray(s?.data) ? s.data : null
    if (!Array.isArray(values)) return s
    const data = values.map((v, i) => ({
      label: labels && labels[i] != null ? String(labels[i]) : String(i + 1),
      value: v,
    }))
    return { name: typeof s?.name === 'string' ? s.name : `Série ${si + 1}`, data }
  })
}

// --- element-canvas validation (freeform slides) -----------------------------











function sanitizeDeckQuestion(raw: Json) {
  if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) return null
  if (typeof raw.label !== 'string' || !raw.label.trim()) return null
  const type = DECK_QUESTION_TYPES.has(raw.type) ? raw.type : 'text'
  const q: Json = { id: raw.id.slice(0, 40), label: raw.label.slice(0, 200), type }
  if (typeof raw.description === 'string' && raw.description.trim()) q.description = raw.description.slice(0, 240)
  if (type !== 'text') {
    const options = Array.isArray(raw.options)
      ? raw.options.filter((o: Json) => typeof o === 'string' && o.trim()).slice(0, MAX_QUESTION_OPTIONS).map((o: Json) => o.slice(0, 80))
      : []
    if (!options.length) return null
    q.options = options
  }
  return q
}

// Sanitizes a model-authored `deck-questions` block (see DECK_POLICY) — the
// clarifying-questions step that always precedes a fresh `deck` block.
export function sanitizeDeckQuestions(raw: Json) {
  if (!raw || !Array.isArray(raw.questions)) return null
  const questions = raw.questions.slice(0, MAX_DECK_QUESTIONS).map(sanitizeDeckQuestion).filter(Boolean)
  if (!questions.length) return null
  const out: Json = { questions }
  if (typeof raw.intro === 'string' && raw.intro.trim()) out.intro = raw.intro.slice(0, 400)
  // answers are persisted into the block once the user submits (so the box
  // shows the history on reload and stays editable) — carry them through
  // sanitize too, keyed by question id. Values: string | string[].
  const answers = sanitizeQuestionAnswers(raw.answers, questions)
  if (answers) {
    out.answers = answers
    if (typeof raw.answeredAt === 'string') out.answeredAt = raw.answeredAt.slice(0, 40)
  }
  return out
}

// Coerces a client/model-supplied answers map to a safe shape: only keys that
// are real question ids, values trimmed strings (or string arrays for multi).
export function sanitizeQuestionAnswers(raw: Json, questions: Json) {
  if (!raw || typeof raw !== 'object') return null
  const byId = new Map<string, Json>(questions.map((q: Json) => [q.id, q]))
  const out: Json = {}
  for (const [qid, val] of Object.entries(raw)) {
    const q = byId.get(qid)
    if (!q) continue
    if (q.type === 'multi') {
      const arr = (Array.isArray(val) ? val : [val])
        .filter((v) => typeof v === 'string' && v.trim())
        .map((v) => v.slice(0, 200))
      if (arr.length) out[qid] = arr
    } else if (typeof val === 'string' && val.trim()) {
      out[qid] = val.slice(0, 500)
    }
  }
  return Object.keys(out).length ? out : null
}

// ---- spreadsheet blocks ---------------------------------------------------
// A `spreadsheet` block is the tabular sibling of a `deck`: the model authors
// a workbook spec (sheets → ordered blocks of title/note/section/table +
// native charts), we sanitize the SHAPE here, persist it (chat_spreadsheets),
// and render a real .xlsx on export (server/xlsx-export.js). Numbers/formulas
// are model/user-authored (SPREADSHEET_POLICY governs honesty); this only
// bounds shape and validates that formulas/charts reference real cells.
const MAX_SS_SHEETS = 8
const MAX_SS_BLOCKS = 24
const MAX_SS_COLS = 20
const MAX_SS_ROWS = 500
const MAX_SS_CHARTS = 6
const SS_COL_FORMATS = new Set([
  'text', 'number', 'integer', 'currency', 'usd', 'eur', 'percent', 'percent0', 'date', 'datetime',
])
const SS_CELL_ROLES = new Set(['input', 'key', 'formula', 'link', 'normal'])
const SS_BLOCK_KINDS = new Set(['title', 'note', 'section', 'table', 'spacer'])
// scatter: the category column is the numeric x; histogram: a bar chart with
// no gap over a table of bins; heatmap: a colour scale over the value cells
// (server/xlsx-export.js). Pivot needs no chart — the table IS the pivot.
// choropleth (charts C4): a colour scale over the value cells, a geographic key column and an attribution note (server/sheetGeo.ts); kept only
// when the category column reads as regions (pruneSheetCharts), otherwise the table stays on its own.
// v2 (charts CH7): the kind is any chart type the model chooses (shared/chartSpec.ts); it is never replaced. The workbook draws the ones Excel has natively and keeps the
// table for the rest (server/chartOoxml.ts exportPlan); an unknown kind is kept as the model wrote it and exported as the table plus a note.
const SS_CHART_KINDS = new Set<string>(CHART_TYPES)
// Excel sheet-name rules: ≤31 chars, no []:*?/\ — and unique per workbook.
function sanitizeSheetName(raw: Json, used: Json, idx: Json) {
  let name = typeof raw === 'string' ? raw.replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) : ''
  if (!name) name = `Planilha ${idx + 1}`
  let candidate = name
  let n = 2
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` ${n++}`
    candidate = name.slice(0, 31 - suffix.length) + suffix
  }
  used.add(candidate.toLowerCase())
  return candidate
}

function sanitizeSsColumn(raw: Json) {
  if (!raw || typeof raw !== 'object') return null
  const col: Json = { header: typeof raw.header === 'string' ? raw.header.slice(0, 80) : '' }
  if (typeof raw.key === 'string' && raw.key.trim()) col.key = raw.key.slice(0, 40)
  if (SS_COL_FORMATS.has(raw.format)) col.format = raw.format
  else if (typeof raw.format === 'string' && /[#0%@]|[ymdhs]/.test(raw.format)) col.format = raw.format.slice(0, 40)
  if (SS_CELL_ROLES.has(raw.role)) col.role = raw.role
  const w = Number(raw.width)
  if (Number.isFinite(w) && w > 0) col.width = Math.min(80, Math.max(4, Math.round(w)))
  if (Array.isArray(raw.dropdown)) {
    const opts = raw.dropdown.filter((o: Json) => o != null && String(o).trim()).slice(0, 40).map((o: Json) => String(o).slice(0, 60))
    if (opts.length) col.dropdown = opts
  }
  return col
}

// A cell is a scalar, a "=formula" string, or {v, role?, format?}. Formulas are
// kept verbatim (Excel evaluates them); we only cap length and strip nothing
// that would change semantics. Non-formula strings are length-capped.
function sanitizeSsCell(raw: Json) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const cell: Json = {}
    const inner = sanitizeSsCell(raw.v)
    cell.v = inner === undefined ? '' : inner
    if (SS_CELL_ROLES.has(raw.role)) cell.role = raw.role
    if (SS_COL_FORMATS.has(raw.format)) cell.format = raw.format
    // a stable NAME the renderer registers so other formulas can reference this
    // exact cell by [#name] regardless of where it lands in the grid
    if (typeof raw.name === 'string' && raw.name.trim()) cell.name = raw.name.trim().slice(0, 60)
    return cell
  }
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    if (raw[0] === '=') return raw.slice(0, 500) // formula, verbatim
    return raw.slice(0, 500)
  }
  return null
}

function sanitizeSsBlock(raw: Json) {
  if (!raw || !SS_BLOCK_KINDS.has(raw.kind)) return null
  if (raw.kind === 'spacer') return { kind: 'spacer' }
  if (raw.kind === 'title' || raw.kind === 'note' || raw.kind === 'section') {
    const text = typeof raw.text === 'string' ? raw.text.trim().slice(0, 200) : ''
    if (!text) return null
    return { kind: raw.kind, text }
  }
  // table
  const columns = (Array.isArray(raw.columns) ? raw.columns : []).slice(0, MAX_SS_COLS).map(sanitizeSsColumn).filter(Boolean)
  if (!columns.length) return null
  const colCount = columns.length
  const rows = (Array.isArray(raw.rows) ? raw.rows : []).slice(0, MAX_SS_ROWS).map((row: Json) => {
    const arr = Array.isArray(row) ? row : columns.map((col: Json) => (col.key ? row?.[col.key] : undefined))
    const cells = []
    for (let c = 0; c < colCount; c++) cells.push(sanitizeSsCell(arr[c]))
    return cells
  })
  const block: Json = { kind: 'table', columns, rows }
  if (raw.headerless === true) block.headerless = true
  return block
}

function sanitizeSsChart(raw: Json) {
  if (!raw || typeof raw !== 'object') return null
  // CH3's rule for sheets too: the model's type is never substituted. A known type is kept; anything else is kept as a short plain string (or absent) and
  // reported as `unknown_type`: the exporter writes the table plus a note and no chart (the code only: the kind is model text and is not logged).
  const kind = SS_CHART_KINDS.has(raw.kind) ? raw.kind : typeof raw.kind === 'string' ? stripXmlInvalid(raw.kind).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, 40) || undefined : undefined
  if (kind === undefined || !SS_CHART_KINDS.has(kind)) logger.info('chart_spec sheet issues=unknown_type')
  const tableBlock = Number(raw.tableBlock)
  const categoryColumn = Number(raw.categoryColumn)
  if (!Number.isInteger(tableBlock) || tableBlock < 0) return null
  if (!Number.isInteger(categoryColumn) || categoryColumn < 0) return null
  const valueColumns = (Array.isArray(raw.valueColumns) ? raw.valueColumns : [])
    .map(Number)
    .filter((n: Json) => Number.isInteger(n) && n >= 0)
    .slice(0, 6)
  if (!valueColumns.length) return null
  const chart: Json = { ...(kind !== undefined ? { kind } : {}), tableBlock, categoryColumn, valueColumns }
  if (typeof raw.title === 'string' && raw.title.trim()) chart.title = raw.title.slice(0, 120)
  if (raw.anchor && typeof raw.anchor === 'object') {
    const col = Number(raw.anchor.col)
    const row = Number(raw.anchor.row)
    if (Number.isInteger(col) && col >= 0 && Number.isInteger(row) && row >= 0) chart.anchor = { col, row }
  }
  // v2: the model's format (a ChartFormat). Kept as written, as a plain JSON copy no larger than a chart spec; it is validated against the table's data where the
  // chart is drawn (server/xlsx-export.ts) and where it is edited (update_chart), never here: this function sees no table.
  if (raw.format && typeof raw.format === 'object' && !Array.isArray(raw.format)) {
    try {
      const text = JSON.stringify(raw.format)
      if (text !== '{}' && new TextEncoder().encode(text).length <= MAX_SPEC_BYTES) chart.format = JSON.parse(text)
    } catch {
      // a format that cannot be serialized is not a format
    }
  }
  return chart
}

// Validates a chart references a table block that exists in its sheet, and
// that its columns are within that table's column count — a chart can never
// point at cells that don't exist (mirrors the deck data-honesty invariant).
function pruneSheetCharts(sheet: Json) {
  if (!sheet.charts?.length) return
  const tableIdx = sheet.blocks.map((b: Json, i: Json) => (b.kind === 'table' ? i : -1)).filter((i: Json) => i >= 0)
  sheet.charts = sheet.charts.filter((ch: Json) => {
    if (!tableIdx.includes(ch.tableBlock)) return false
    const table = sheet.blocks[ch.tableBlock]
    const cols = table.columns.length
    if (ch.categoryColumn >= cols) return false
    ch.valueColumns = ch.valueColumns.filter((c: Json) => c < cols && c !== ch.categoryColumn)
    if (ch.kind === 'choropleth' && !matchSheetCategory(table, ch.categoryColumn)) return false // geo_unmatched: a table, not a map
    return ch.valueColumns.length > 0
  })
  if (!sheet.charts.length) delete sheet.charts
}

export function sanitizeSpreadsheet(raw: Json) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.sheets)) return null
  const used = new Set()
  const sheets = raw.sheets
    .slice(0, MAX_SS_SHEETS)
    .map((s: Json, i: Json) => {
      if (!s || typeof s !== 'object') return null
      const blocks = (Array.isArray(s.blocks) ? s.blocks : []).slice(0, MAX_SS_BLOCKS).map(sanitizeSsBlock).filter(Boolean)
      if (!blocks.length) return null
      const sheet: Json = { name: sanitizeSheetName(s.name, used, i), blocks }
      if (typeof s.purpose === 'string' && s.purpose.trim()) sheet.purpose = s.purpose.trim().slice(0, 200)
      if (s.freeze && typeof s.freeze === 'object') {
        const row = Number(s.freeze.row)
        const col = Number(s.freeze.col)
        sheet.freeze = {
          row: Number.isInteger(row) && row >= 0 ? row : 0,
          col: Number.isInteger(col) && col >= 0 ? col : 0,
        }
      }
      const charts = (Array.isArray(s.charts) ? s.charts : []).slice(0, MAX_SS_CHARTS).map(sanitizeSsChart).filter(Boolean)
      if (charts.length) sheet.charts = charts
      pruneSheetCharts(sheet)
      return sheet
    })
    .filter(Boolean)
  if (!sheets.length) return null
  // every string the workbook will carry (titles, labels, cells, notes, series names, chart formats) is stripped of what XML 1.0 forbids, once, below
  const out: Json = { title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.slice(0, 160) : 'Planilha', sheets }
  if (Array.isArray(raw.instructions)) {
    const lines = raw.instructions.filter((l: Json) => typeof l === 'string' && l.trim()).slice(0, 12).map((l: Json) => l.trim().slice(0, 300))
    if (lines.length) out.instructions = lines
  }
  return stripXmlInvalidDeep(out)
}

// A `document` block: a markdown document the model authors directly (no
// external data). The Studio renders it as rich text, lets the user tweak it
// with AI, and exports to DOCX/Markdown/PDF (see server/index.js + db chat_documents).
export function sanitizeDocument(raw: Json) {
  if (!raw || typeof raw !== 'object') return null
  const markdown = typeof raw.markdown === 'string' ? raw.markdown : typeof raw.content === 'string' ? raw.content : ''
  if (!markdown.trim()) return null
  const title =
    typeof raw.title === 'string' && raw.title.trim()
      ? raw.title.trim().slice(0, 200)
      : // fall back to the first markdown heading, else a generic title
        (markdown.match(/^#{1,3}\s+(.+)$/m)?.[1] || 'Documento').trim().slice(0, 200)
  // cap at ~200k chars — a very long report, but bounded so one block can't be
  // unbounded. Longer content is truncated with a visible marker.
  // raw HTML and script-bearing link destinations are neutralized here (shared/markdownSafety.ts):
  // the WYSIWYG editor renders this markdown with innerHTML, so a tag written by one
  // member would run in every other member's editor
  const MAX = 200_000
  const safe = stripUnsafeMarkdownHtml(markdown.slice(0, MAX))
  const md = markdown.length > MAX ? safe + '\n\n<!-- truncado -->' : safe
  return { title, markdown: md }
}

// ---- uncertainty block (citations C3, design-citations §4 Q3) ----
// The model flags a provisional value with an inline [[?u1|value]] mark plus one `uncertainty` block that explains it. The
// server never invents anything here: it only keeps what is well formed, never decorates a confident value, and shows a
// review date only when the turn's own evidence contains that date.

export const MAX_UNCERTAINTY_ITEMS = 3
const UNC_LABEL_MAX = 80
const UNC_REASON_MAX = 300
const UNC_REVIEW_WINDOW_DAYS = 400
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

// month names and abbreviations (en, pt, es), lowercase and without accents
const MONTHS: Array<[number, string[]]> = [
  [1, ['january', 'jan', 'janeiro', 'enero', 'ene']],
  [2, ['february', 'feb', 'fevereiro', 'fev', 'febrero']],
  [3, ['march', 'mar', 'marco', 'marzo']],
  [4, ['april', 'apr', 'abril', 'abr']],
  [5, ['may', 'maio', 'mai', 'mayo']],
  [6, ['june', 'jun', 'junho', 'junio']],
  [7, ['july', 'jul', 'julho', 'julio']],
  [8, ['august', 'aug', 'agosto', 'ago']],
  [9, ['september', 'sept', 'sep', 'setembro', 'set', 'septiembre', 'setiembre']],
  [10, ['october', 'oct', 'outubro', 'out', 'octubre']],
  [11, ['november', 'nov', 'novembro', 'noviembre']],
  [12, ['december', 'dec', 'dezembro', 'dez', 'diciembre', 'dic']],
]
const MONTH_OF = new Map<string, number>(MONTHS.flatMap(([n, names]) => names.map((w) => [w, n] as [string, number])))
const MONTH_ALT = [...MONTH_OF.keys()].sort((a, b) => b.length - a.length).join('|')
const DAY_FIRST_RE = new RegExp(`(?<![\\d./-])(\\d{1,2})(?:st|nd|rd|th|º)?\\s*(?:de\\s+|of\\s+)?(${MONTH_ALT})\\b\\.?(?:\\s*(?:de\\s+|of\\s+|,\\s*)?(\\d{4})(?!\\d))?`, 'g')
const MONTH_FIRST_RE = new RegExp(`\\b(${MONTH_ALT})\\b\\.?\\s*(\\d{1,2})(?:st|nd|rd|th|º)?(?!\\d)(?:\\s*,?\\s*(\\d{4})(?!\\d))?`, 'g')
const NUMERIC_RE = /(?<![\d./-])(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{4}|\d{2}))?(?![\d/])/g
const ISO_IN_TEXT_RE = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g

const pad2 = (n: number) => String(n).padStart(2, '0')
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
const validMd = (m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= 31

/** The calendar days a text mentions: with a year ("2026-11-30") or without ("11-30", any year). */
export function evidenceDates(text: unknown): { full: Set<string>; md: Set<string> } {
  const full = new Set<string>()
  const md = new Set<string>()
  const t = fold(typeof text === 'string' ? text : '')
  const add = (y: string | undefined, m: number, d: number) => {
    if (!validMd(m, d)) return
    if (y) full.add(`${y.length === 2 ? `20${y}` : y}-${pad2(m)}-${pad2(d)}`)
    else md.add(`${pad2(m)}-${pad2(d)}`)
  }
  for (const m of t.matchAll(ISO_IN_TEXT_RE)) add(m[1], Number(m[2]), Number(m[3]))
  // dd/mm, dd/mm/yyyy, dd/mm/yy (also - and .): day first, as in pt and es; mm/dd is not guessed
  for (const m of t.matchAll(NUMERIC_RE)) add(m[3], Number(m[2]), Number(m[1]))
  for (const m of t.matchAll(DAY_FIRST_RE)) add(m[3], MONTH_OF.get(m[2]!)!, Number(m[1]))
  for (const m of t.matchAll(MONTH_FIRST_RE)) add(m[3], MONTH_OF.get(m[1]!)!, Number(m[2]))
  return { full, md }
}

const dayNumber = (iso: string): number => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86_400_000

/** `reviewBy` survives only as a real ISO day in [today, today + 400 days] that the evidence itself mentions. */
function evidencedReviewBy(raw: unknown, evidence: { full: Set<string>; md: Set<string> }, today: Date): string | undefined {
  if (typeof raw !== 'string') return undefined
  const m = ISO_DAY_RE.exec(raw)
  if (!m) return undefined
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const real = new Date(Date.UTC(y, mo - 1, d))
  if (real.getUTCFullYear() !== y || real.getUTCMonth() !== mo - 1 || real.getUTCDate() !== d) return undefined
  const base = Math.floor(today.getTime() / 86_400_000)
  const day = dayNumber(raw)
  if (day < base || day > base + UNC_REVIEW_WINDOW_DAYS) return undefined
  return evidence.full.has(raw) || evidence.md.has(`${m[2]}-${m[3]}`) ? raw : undefined
}

export interface UncertaintyOptions {
  /** registry ids (S1…) the answer may cite; without it an item keeps no sources */
  sourceIds?: Iterable<string>
  /** ids already accepted for this answer; the 3-item cap is across blocks, and it is updated here */
  used?: Set<string>
}

/**
 * Validates one `uncertainty` block. Returns null when no item survives (the block is dropped and its marks become text).
 * Per item: id `^u\d{1,2}$` and unique; label (≤80) and reason (≤300) required; confidence low|medium (high is dropped,
 * a confident value is never flagged); sources ⊆ registry ids; reviewBy only when evidenced. At most 3 items per answer.
 */
export function sanitizeUncertainty(raw: Json, evidenceText: string, today: Date, opts: UncertaintyOptions = {}) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) return null
  const known = new Set(opts.sourceIds ?? [])
  const used = opts.used ?? new Set<string>()
  const evidence = evidenceDates(evidenceText)
  const items: Json[] = []
  for (const it of raw.items) {
    if (used.size >= MAX_UNCERTAINTY_ITEMS) break
    if (!it || typeof it !== 'object') continue
    if (typeof it.id !== 'string' || !/^u\d{1,2}$/.test(it.id) || used.has(it.id)) continue
    const label = typeof it.label === 'string' ? it.label.trim() : ''
    const reason = typeof it.reason === 'string' ? it.reason.trim() : ''
    if (!label || label.length > UNC_LABEL_MAX || !reason || reason.length > UNC_REASON_MAX) continue
    if (it.confidence !== 'low' && it.confidence !== 'medium') continue
    const sources = Array.isArray(it.sources) ? [...new Set(it.sources.filter((s: unknown): s is string => typeof s === 'string' && known.has(s)))] : []
    const reviewBy = evidencedReviewBy(it.reviewBy, evidence, today)
    used.add(it.id)
    items.push({ id: it.id, label, reason, confidence: it.confidence, ...(reviewBy ? { reviewBy } : {}), ...(sources.length ? { sources } : {}) })
  }
  return items.length ? { type: 'uncertainty', items } : null
}

/**
 * After resolveCitations has numbered the sources: rewrites every uncertainty item's registry ids (S1) to the display
 * numbers the client shows, dropping ids with no number. Mutates the blocks (they are the turn's own resolved copies).
 */
export function numberUncertaintySources(blocks: Json, sources: Array<{ id: string; n: number | null }>): void {
  const numberOf = new Map(sources.map((s) => [s.id, s.n]))
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b?.type !== 'uncertainty' || !Array.isArray(b.items)) continue
    for (const it of b.items) {
      if (!Array.isArray(it.sources)) continue
      const nums = [...new Set(it.sources.map((id: string) => numberOf.get(id)).filter((n: unknown): n is number => typeof n === 'number'))].sort((a, b) => (a as number) - (b as number))
      if (nums.length) it.sources = nums
      else delete it.sources
    }
  }
}
