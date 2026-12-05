// Label profiling (cherry-picked from #253, branch kilobrain/v2-scope/charts-c1): what KIND of labels a dataset has (a point in time, a scale
// with its own order, or plain categories), with the sort position of each label. These are FACTS handed to the model (design-charts.md §R.5,
// describeCandidates); nothing here picks a chart type or reorders a chart. Pure: no I/O, no clock; the dictionaries below are pt, en and es.

export type LabelClass = { kind: 'temporal' | 'ordinal' | 'categorical'; order?: number[] } // order = sort index per label

const MATCH_SHARE = 0.8 // labels that must parse before a class is trusted

const fold = (s: unknown): string =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()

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
