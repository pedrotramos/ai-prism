// The DS stylesheet channel (design-slides §4.6): the design system's OWN slide CSS (.card, .eyebrow, ul.bullets li::before …), made safe to load under every
// slide, so the model uses the DS's classes instead of re-declaring them from a truncated specimen. Pure and generic: nothing here names a brand; everything is
// derived from the style blocks of the DS's Slides / Templates specimen cards.
//
//   deriveDsStylesheet(cards)  → { css, hash, bytes, blocks }   cards = { group, html } (full cards, or just their <style> blocks)
//   attachDsStylesheet(tpl)    → tpl + { dsCss, dsCssHash }      memoized per (template id, relevant cards)
//
// What survives (and why):
//   - rules of the cards' <style data-ds-href> blocks (the stylesheets dsImport inlined from <link>): all of them, they are the DS's shared sheet;
//   - rules of authored <style> blocks only when the same rule is in ≥ 2 cards (a DS imported before the marker pasted its base into every slide); a
//     lone specimen keeps everything. For two variants of one selector the most-shared wins;
//   - page-level rules (html, body, deck-stage) are dropped: the stage is ours;
//   - a rule aimed at the `section` loses its geometry (width, height, inset, position, transform …): the stage is 1280×720, always;
//   - `!important` on a geometry property is removed everywhere: inside @layer an important declaration would beat the unlayered stage rules;
//   - only data: URLs; no @import, no remote @font-face; script-ish values (expression, javascript:, behavior, -moz-binding) go;
//   - the whole result is capped at 256 KB (the least-shared rules go first).
import { createHash } from 'node:crypto'
import { cssUrlsOf } from '../shared/cssUrls.ts'

export const DS_CSS_MAX_BYTES = 256 * 1024

export interface DsCardLike {
  group?: string
  html?: string
}
export interface DsStylesheet {
  css: string
  hash: string
  bytes: number
  blocks: number
}

const SLIDE_GROUPS = new Set(['slides', 'templates'])
const MAX_DEPTH = 4

// properties that place or size an element: stripped from stage-targeting rules, and never `!important` anywhere
const GEOMETRY = /^(width|height|min-width|min-height|max-width|max-height|inset(-[a-z-]+)?|top|right|bottom|left|position|transform(-[a-z]+)?|translate|scale|rotate|zoom|margin(-[a-z-]+)?)$/
// the stage-targeting subset that is stripped outright (margins stay for ordinary section rules)
const STAGE_GEOMETRY = /^(width|height|min-width|min-height|max-width|max-height|inset(-[a-z-]+)?|top|right|bottom|left|position|transform(-[a-z]+)?|translate|scale|rotate|zoom)$/
const SCRIPTISH = /expression\s*\(|javascript:|vbscript:|behaviou?r\s*:|-moz-binding|@import/i

// ---- tokenizing helpers ---------------------------------------------------------------------------------------------------------------------------------

/** Removes /* comments *\/ outside strings (an unterminated one eats the rest, like a browser). */
function stripComments(css: string): string {
  let out = ''
  let i = 0
  const n = css.length
  while (i < n) {
    const c = css[i]!
    if (c === '"' || c === "'") {
      const q = c
      out += c
      i++
      while (i < n && css[i] !== q) {
        if (css[i] === '\\' && i + 1 < n) out += css[i++]
        out += css[i++]
      }
      if (i < n) out += css[i++]
    } else if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      i = end < 0 ? n : end + 2
    } else out += css[i++]
  }
  return out
}

/** Collapses whitespace runs to one space outside strings. */
function collapse(s: string): string {
  let out = ''
  let i = 0
  const n = s.length
  while (i < n) {
    const c = s[i]!
    if (c === '"' || c === "'") {
      const q = c
      out += c
      i++
      while (i < n && s[i] !== q) {
        if (s[i] === '\\' && i + 1 < n) out += s[i++]
        out += s[i++]
      }
      if (i < n) out += s[i++]
    } else if (/\s/.test(c)) {
      while (i < n && /\s/.test(s[i]!)) i++
      out += ' '
    } else out += s[i++]
  }
  return out.trim()
}

/** Index just past the string starting at i. */
function skipString(s: string, i: number): number {
  const q = s[i]
  let j = i + 1
  while (j < s.length && s[j] !== q) j += s[j] === '\\' ? 2 : 1
  return Math.min(j + 1, s.length)
}

/** Index of the `}` matching the `{` at i (strings and parens respected), or -1. */
function matchBrace(s: string, i: number): number {
  let depth = 0
  let paren = 0
  for (let j = i; j < s.length; j++) {
    const c = s[j]!
    if (c === '"' || c === "'") j = skipString(s, j) - 1
    else if (c === '(') paren++
    else if (c === ')') paren = Math.max(0, paren - 1)
    else if (paren === 0 && c === '{') depth++
    else if (paren === 0 && c === '}') {
      depth--
      if (depth === 0) return j
    }
  }
  return -1
}

interface Item {
  prelude: string
  body: string | null
}

/** Top-level items of a comment-free CSS text: `prelude { body }` or a `prelude ;` statement. */
function parseItems(css: string): Item[] {
  const items: Item[] = []
  let i = 0
  const n = css.length
  while (i < n) {
    let j = i
    let paren = 0
    let bracket = 0
    for (; j < n; j++) {
      const c = css[j]!
      if (c === '"' || c === "'") j = skipString(css, j) - 1
      else if (c === '(') paren++
      else if (c === ')') paren = Math.max(0, paren - 1)
      else if (c === '[') bracket++
      else if (c === ']') bracket = Math.max(0, bracket - 1)
      else if (paren === 0 && bracket === 0 && (c === '{' || c === ';' || c === '}')) break
    }
    if (j >= n) break
    const c = css[j]!
    if (c === '}') {
      i = j + 1 // a stray close: skipped
      continue
    }
    const prelude = css.slice(i, j).trim()
    if (c === ';') {
      if (prelude) items.push({ prelude, body: null })
      i = j + 1
      continue
    }
    const end = matchBrace(css, j)
    if (end < 0) break // unterminated block: nothing after it is trustworthy
    items.push({ prelude, body: css.slice(j + 1, end) })
    i = end + 1
  }
  return items
}

/** Splits at top-level separators (strings, parens, brackets and braces respected). */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = []
  let depth = 0
  let last = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === '"' || c === "'") i = skipString(s, i) - 1
    else if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1)
    else if (depth === 0 && c === sep) {
      out.push(s.slice(last, i))
      last = i + 1
    }
  }
  out.push(s.slice(last))
  return out
}

interface Decl {
  prop: string
  value: string
  important: boolean
}

function parseDecls(body: string): Decl[] {
  const out: Decl[] = []
  for (const raw of splitTop(body, ';')) {
    const d = raw.trim()
    if (!d || d.includes('{')) continue // nested rules are not declarations
    const colon = splitTop(d, ':')
    if (colon.length < 2) continue
    const prop = (colon[0] as string).trim()
    if (!/^(--[\w-]+|-?[a-zA-Z][\w-]*)$/.test(prop)) continue
    let value = d.slice((colon[0] as string).length + 1).trim()
    const m = /\s*!\s*important\s*$/i.exec(value)
    if (m) value = value.slice(0, m.index).trim()
    out.push({ prop: prop.startsWith('--') ? prop : prop.toLowerCase(), value: collapse(value), important: !!m })
  }
  return out
}

const DATA_URL = /^\s*data:/i
function allowedValue(value: string): boolean {
  if (SCRIPTISH.test(value)) return false
  if (/url\s*\(/i.test(value) || /\\/.test(value) ? cssUrlsOf(`x{a:${value}}`).some((u) => !DATA_URL.test(u)) : false) return false
  // image-set("remote.png" 1x): the strings are fetches too
  if (/image-set\s*\(/i.test(value) && /["'](?!data:)[^"']*["']/i.test(value.replace(/image-set\s*\(/gi, '(').replace(/\burl\([^)]*\)/gi, ''))) {
    const strs = [...value.matchAll(/["']([^"']*)["']/g)].map((m) => m[1] as string)
    if (strs.some((s) => /\.|\/|:/.test(s) && !DATA_URL.test(s))) return false
  }
  return true
}

function declText(d: Decl, keepImportant: boolean): string {
  return `${d.prop}:${d.value}${d.important && keepImportant ? ' !important' : ''}`
}

// ---- selectors ---------------------------------------------------------------------------------------------------------------------------------------

/** The last compound selector (after the last top-level combinator). */
function lastCompound(sel: string): string {
  let depth = 0
  let cut = 0
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i]!
    if (c === '"' || c === "'") i = skipString(sel, i) - 1
    else if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1)
    else if (depth === 0 && (/\s/.test(c) || c === '>' || c === '+' || c === '~')) cut = i + 1
  }
  return sel.slice(cut)
}

const isPageSelector = (sel: string): boolean => /^(html|body|deck-stage)(?![\w-])/i.test(lastCompound(sel))
// Only the <section> is the stage. A `.slide` is often an INNER full-bleed container (position:absolute; inset:0) whose geometry is the DS's layout, so it keeps
// it; when a model's <section class="slide"> is the stage, the unlayered stage rules and the guard (shared/slideDocument.ts) win over the layer anyway.
function isStageSelector(sel: string): boolean {
  const c = lastCompound(sel)
  if (c.includes('::') || /:(before|after|first-line|first-letter)\b/i.test(c)) return false
  return /^section(?![\w-])/i.test(c)
}

// ---- units: one serialized rule with its context ----------------------------------------------------------------------------------------------------------

interface Unit {
  key: string // context + selector text: two variants of one rule share it
  text: string // the serialized rule, wrapped in its at-rule context
}

const wrap = (ctx: string[], rule: string): string => ctx.reduceRight((inner, c) => `${c}{${inner}}`, rule)

function styleRuleUnits(prelude: string, body: string, ctx: string[]): Unit[] {
  const sels = splitTop(prelude, ',').map((s) => collapse(s)).filter(Boolean)
  const decls = parseDecls(body).filter((d) => allowedValue(d.value))
  if (!sels.length || !decls.length) return []
  const kept = sels.filter((s) => !isPageSelector(s))
  const stage = kept.filter(isStageSelector)
  const rest = kept.filter((s) => !isStageSelector(s))
  const prep = (ds: Decl[], strip: boolean): string => ds.filter((d) => !(strip && STAGE_GEOMETRY.test(d.prop))).map((d) => declText(d, !GEOMETRY.test(d.prop))).filter(Boolean).join(';')
  const out: Unit[] = []
  const emit = (selectors: string[], strip: boolean): void => {
    if (!selectors.length) return
    const text = prep(decls, strip)
    if (!text) return
    const sel = selectors.join(',')
    out.push({ key: `${ctx.join('|')}||${sel}`, text: wrap(ctx, `${sel}{${text}}`) })
  }
  emit(rest, false)
  emit(stage, true)
  return out
}

function unitsOf(css: string, ctx: string[], depth: number): Unit[] {
  const out: Unit[] = []
  for (const it of parseItems(css)) {
    const prelude = collapse(it.prelude)
    if (it.body === null) continue // @import, @charset, @namespace, @layer a,b; : none of them carries a rule we keep
    if (prelude.startsWith('@')) {
      const name = (/^@(-?[\w-]+)/.exec(prelude)?.[1] || '').toLowerCase()
      if (name === 'media' || name === 'supports' || name === 'container') {
        if (depth < MAX_DEPTH && !/url\s*\(/i.test(prelude)) out.push(...unitsOf(it.body, [...ctx, prelude], depth + 1))
      } else if (name === 'layer') {
        if (depth < MAX_DEPTH) out.push(...unitsOf(it.body, ctx, depth + 1)) // flattened: our own layer wraps everything
      } else if (name === 'keyframes' || name === '-webkit-keyframes' || name === 'property') {
        const text = `${prelude}{${collapse(it.body)}}`
        if (allowedValue(text)) out.push({ key: `${ctx.join('|')}||${prelude}`, text: wrap(ctx, text) })
      }
      // @font-face (its sources are relative files: the tokens carry the fonts), @page and the rest are dropped
      continue
    }
    out.push(...styleRuleUnits(it.prelude, it.body, ctx))
  }
  return out
}

// ---- derivation ---------------------------------------------------------------------------------------------------------------------------------------

interface Block {
  marked: boolean
  css: string
}
function styleBlocks(html: string): Block[] {
  const out: Block[] = []
  for (const m of html.matchAll(/<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi)) {
    if ((m[2] || '').trim()) out.push({ marked: /\bdata-ds-href\b/i.test(m[1] || ''), css: m[2] as string })
  }
  return out
}

const isSlideCard = (c: DsCardLike): boolean => typeof c?.html === 'string' && SLIDE_GROUPS.has(String(c.group || '').trim().toLowerCase())

const fingerprint = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16)

export function deriveDsStylesheet(cards: DsCardLike[] | null | undefined): DsStylesheet {
  const slideCards = (cards || []).filter(isSlideCard)
  interface Entry {
    unit: Unit
    marked: boolean
    cards: Set<number>
    order: number
  }
  const entries = new Map<string, Entry>() // by rule text
  let order = 0
  let blocks = 0
  let styled = 0
  slideCards.forEach((card, ci) => {
    const bs = styleBlocks(card.html as string)
    if (bs.length) styled++
    for (const b of bs) {
      blocks++
      for (const unit of unitsOf(stripComments(b.css), [], 0)) {
        const e = entries.get(unit.text)
        if (e) {
          e.cards.add(ci)
          e.marked = e.marked || b.marked
        } else entries.set(unit.text, { unit, marked: b.marked, cards: new Set([ci]), order: order++ })
      }
    }
  })
  // a rule counts when its sheet was inlined from a <link>, or it is repeated across specimens (a lone specimen keeps its own)
  const need = styled >= 2 ? 2 : 1
  let kept = [...entries.values()].filter((e) => e.marked || e.cards.size >= need)
  // two variants of one selector: the most shared wins (a marked sheet beats an authored block)
  const weight = (e: Entry): number => (e.marked ? 1e6 : 0) + e.cards.size
  const best = new Map<string, Entry>()
  for (const e of kept) {
    const cur = best.get(e.unit.key)
    if (!cur || weight(e) > weight(cur)) best.set(e.unit.key, e)
  }
  // …except a rule that is a different variant ONLY because it sits in another card: same key + same text is already deduped above
  kept = kept.filter((e) => best.get(e.unit.key) === e)
  const size = (es: Entry[]): number => es.reduce((n, e) => n + Buffer.byteLength(e.unit.text), 0)
  if (size(kept) > DS_CSS_MAX_BYTES) {
    // least shared first, the latest-seen first among equals
    const byWeight = [...kept].sort((a, b) => weight(a) - weight(b) || b.order - a.order)
    const drop = new Set<Entry>()
    let total = size(kept)
    for (const e of byWeight) {
      if (total <= DS_CSS_MAX_BYTES) break
      drop.add(e)
      total -= Buffer.byteLength(e.unit.text)
    }
    kept = kept.filter((e) => !drop.has(e))
  }
  kept.sort((a, b) => a.order - b.order)
  // a closing style tag must not survive into the page that embeds this (valid CSS escapes inside strings)
  const css = kept.map((e) => e.unit.text).join('').replace(/<\/(style)/gi, '<\\/$1').replace(/<!--/g, '<\\!--')
  return { css, hash: fingerprint(css), bytes: Buffer.byteLength(css), blocks }
}

// ---- memoized attach ----------------------------------------------------------------------------------------------------------------------------------

const MEMO_MAX = 32
const memo = new Map<string, DsStylesheet>()

/** The template with `dsCss` / `dsCssHash` derived from its specimen cards (null when it has no slide CSS). Memoized per (id, relevant cards). */
export function attachDsStylesheet<T extends { id?: string | number | null; dsCards?: DsCardLike[] | null }>(t: T): T & { dsCss: string | null; dsCssHash: string | null } {
  const cards = (t.dsCards || []).filter(isSlideCard)
  const key = `${t.id ?? ''}:${fingerprint(cards.map((c) => `${c.group}\u0000${c.html}`).join('\u0001'))}`
  let ds = memo.get(key)
  if (!ds) {
    ds = deriveDsStylesheet(cards)
    memo.set(key, ds)
    if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value as string)
  }
  return { ...t, dsCss: ds.css || null, dsCssHash: ds.css ? ds.hash : null }
}
