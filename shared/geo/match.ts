// matchGeo (charts C4, design-charts §5.2): which map layer a column of labels reads as, and the key of each label.
//
// Pure: the key index is passed in (server/geoKeys.ts loads it from shared/geo/data), so this file runs anywhere. The server only SAYS the
// data is geographic and how it matches; the model chooses the chart. A map the model chose needs >= 80% of its labels matched, else the
// validator says `geo_unmatched` and the answer falls back to a table.
//
// Matching, in order: exact key, then an accent- and case-folded index.
//   world  ISO alpha-2 and alpha-3, names in pt, en and es
//   br-uf  sigla ("SP"), "BR-SP", name ("São Paulo"), IBGE code (35)
//   br-mun IBGE 7-digit code, "Nome - UF", "Nome/UF", "Nome (UF)"; a bare name only when it is unique (never guessed)
// The layer with the highest match rate wins (ties: br-uf, world, br-mun; the column name breaks a remaining tie), and it must reach 80%.
import type { GeoLayer, MunKey, UfKey, WorldKey } from './types.ts'

export interface GeoKeyIndex {
  world: WorldKey[]
  ufs: UfKey[]
  muns: MunKey[]
  /** manifest file names: the whole layer, and one municipality file per UF sigla */
  files: { world: string; 'br-uf': string; 'br-mun': string; munByUf: Record<string, string> }
}

export interface GeoMatch {
  layer: GeoLayer
  /** 'BR-SP' when every matched municipality is in one UF */
  scope?: string
  /** the manifest file the map draws from */
  file: string
  /** one per input label, in order; null = unmatched */
  keys: (string | null)[]
  matched: number
  total: number
  /** labels dropped because a DIFFERENT label already owns their region ("SP" then "São Paulo"); absent when 0 */
  collisions?: number
}

export const GEO_MIN_SHARE = 0.8

/** Lowercase, accents dropped, anything that is not a letter or digit becomes one space. */
export function foldLabel(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

interface Lookup {
  world: Map<string, string>
  uf: Map<string, string>
  munCode: Set<string>
  /** folded name -> codes of every municipality with that name; `${folded}|${UF}` -> code */
  munName: Map<string, string[]>
  munNameUf: Map<string, string>
  munUf: Map<string, string>
}

const lookups = new WeakMap<GeoKeyIndex, Lookup>()

function lookup(index: GeoKeyIndex): Lookup {
  const hit = lookups.get(index)
  if (hit) return hit
  const world = new Map<string, string>()
  for (const w of index.world) {
    world.set(w.k.toLowerCase(), w.k)
    if (w.a2) world.set(w.a2.toLowerCase(), w.k)
    for (const f of w.f) if (!world.has(f)) world.set(f, w.k)
  }
  const uf = new Map<string, string>()
  for (const u of index.ufs) {
    uf.set(u.k.toLowerCase(), u.k)
    uf.set(u.uf.toLowerCase(), u.k)
    uf.set(String(u.code), u.k)
    uf.set(u.f, u.k)
  }
  const munCode = new Set<string>()
  const munName = new Map<string, string[]>()
  const munNameUf = new Map<string, string>()
  const munUf = new Map<string, string>()
  for (const m of index.muns) {
    munCode.add(m.k)
    munUf.set(m.k, m.uf)
    const list = munName.get(m.f)
    if (list) list.push(m.k)
    else munName.set(m.f, [m.k])
    munNameUf.set(`${m.f}|${m.uf.toLowerCase()}`, m.k)
  }
  const l = { world, uf, munCode, munName, munNameUf, munUf }
  lookups.set(index, l)
  return l
}

const asText = (v: unknown): string => (typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'string' ? v : '').trim()

function matchWorld(l: Lookup, raw: string): string | null {
  return l.world.get(raw.toLowerCase()) ?? l.world.get(foldLabel(raw)) ?? null
}
function matchUf(l: Lookup, raw: string): string | null {
  return l.uf.get(raw.toLowerCase()) ?? l.uf.get(foldLabel(raw)) ?? null
}
function matchMun(l: Lookup, raw: string): string | null {
  if (/^\d{7}$/.test(raw)) return l.munCode.has(raw) ? raw : null
  // "Nome - UF", "Nome/UF", "Nome (UF)"
  const m = /^(.+?)\s*(?:[-–/]\s*|\(\s*)([A-Za-z]{2})\s*\)?$/.exec(raw)
  if (m) {
    const hit = l.munNameUf.get(`${foldLabel(m[1]!)}|${m[2]!.toLowerCase()}`)
    if (hit) return hit
  }
  const codes = l.munName.get(foldLabel(raw))
  return codes && codes.length === 1 ? codes[0]! : null // a bare name shared by several municipalities is never guessed
}

const LAYER_ORDER: GeoLayer[] = ['br-uf', 'world', 'br-mun']
const COLUMN_HINT: Array<[RegExp, GeoLayer]> = [
  [/(^|[^a-z])(uf|estado|estados|state|states|sigla)([^a-z]|$)/i, 'br-uf'],
  [/pa[ií]s|paises|countr|nation/i, 'world'],
  [/munic|cidade|city|cities|ibge/i, 'br-mun'],
]

/**
 * The layer a column of labels reads as, or null when no layer reaches 80%. `labels` may hold numbers (a UF code read from a cell).
 * Unmatched labels keep a null key so `keys` lines up with the input.
 */
export function matchGeo(index: GeoKeyIndex, labels: ReadonlyArray<string | number>, hint?: { column?: string }): GeoMatch | null {
  const r = resolve(index, labels, hint)
  if (!r || r.matched / r.total < GEO_MIN_SHARE) return null
  const { layer, keys, matched, total, collisions } = r
  const l = lookup(index)
  let scope: string | undefined
  let file = index.files[layer] as string
  if (layer === 'br-mun') {
    const ufs = new Set(keys.filter((k): k is string => !!k).map((k) => l.munUf.get(k)))
    if (ufs.size === 1) {
      const uf = [...ufs][0]!
      const scoped = index.files.munByUf[uf]
      if (scoped) {
        scope = `BR-${uf}`
        file = scoped
      }
    }
  }
  return { layer, ...(scope ? { scope } : {}), file, keys, matched, total, ...(collisions ? { collisions } : {}) }
}

/** The best layer's keys with collisions already removed, before any threshold: what matchGeo and the counts of matchGeoRows both read. */
function resolve(index: GeoKeyIndex, labels: ReadonlyArray<string | number>, hint?: { column?: string }): { layer: GeoLayer; keys: (string | null)[]; matched: number; total: number; collisions: number } | null {
  const total = labels.length
  if (!total) return null
  const l = lookup(index)
  const texts = labels.map(asText)
  const run: Record<GeoLayer, (t: string) => string | null> = {
    world: (t) => matchWorld(l, t),
    'br-uf': (t) => matchUf(l, t),
    'br-mun': (t) => matchMun(l, t),
  }
  const hinted = hint?.column ? COLUMN_HINT.find(([re]) => re.test(hint.column!))?.[1] : undefined
  let best: { layer: GeoLayer; keys: (string | null)[]; matched: number } | null = null
  for (const layer of LAYER_ORDER) {
    const keys = texts.map((t) => (t ? run[layer](t) : null))
    const matched = keys.reduce((n, k) => n + (k ? 1 : 0), 0)
    if (!best || matched > best.matched || (matched === best.matched && layer === hinted)) best = { layer, keys, matched }
  }
  if (!best) return null
  // Two DISTINCT labels that resolve to one region are a collision (charts-ch1b-keys K-12): the first owns the key, the later is unmatched
  // and never merged or summed. The same label repeated is a repeat (the caller's pivot rule), and keeps its key.
  const owner = new Map<string, string>()
  let collisions = 0
  const keys = best.keys.map((k, i) => {
    if (!k) return null
    const text = texts[i] as string
    const o = owner.get(k)
    if (o === undefined) {
      owner.set(k, text)
      return k
    }
    if (o === text) return k
    collisions++
    return null
  })
  return { layer: best.layer, keys, matched: best.matched - collisions, total, collisions }
}

/** The `ValidateContext.matchGeo` of validateChartSpec (chartSpecValidate.ts): the share of rows that resolve. */
export function matchGeoRows(
  index: GeoKeyIndex,
  type: 'choropleth' | 'pointmap',
  geo: ReadonlyArray<ReadonlyArray<string | number | undefined>>,
): { matched: number; total: number } {
  if (type === 'pointmap') return { matched: geo.length, total: geo.length } // lat/lng ranges are checked by the validator itself
  const labels = geo.map((r) => String(r[0] ?? ''))
  // the counts of the best layer AFTER distinct-label collisions are removed, whether or not it reaches 80% (the validator applies the threshold)
  const r = resolve(index, labels)
  return r ? { matched: r.matched, total: r.total } : { matched: 0, total: labels.length }
}
