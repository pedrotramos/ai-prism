// The DS stylesheet channel (design-slides §4.6): the design system's OWN slide CSS (.card, .eyebrow, ul.bullets li::before …), made safe to load under every
// slide, so the model uses the DS's classes instead of re-declaring them from a truncated specimen. Pure and generic: nothing here names a brand; everything is
// derived from the style blocks of the DS's Slides / Templates specimen cards.
//
//   deriveDsStylesheet(cards)  → { css, hash, bytes, blocks }   cards = { group, html } (full cards, or just their <style> blocks)
//   attachDsStylesheet(tpl)    → tpl + { dsCss, dsCssHash }      memoized per (template id, relevant cards)
//
// What survives (and why):
//   - rules of the cards' <style data-ds-href> blocks (the stylesheets dsImport inlined from <link>): all of them, they are the DS's shared sheet;
//   - rules of authored <style> blocks too (a DS imported before the marker pasted its base into every slide, and each slide adds the classes of its own
//     component: a timeline's line and dots, a cover's mark). Two variants of one selector (`.title` 56px here, 44px there): the variant most specimens
//     agree on wins, a marked sheet beats an authored block;
//   - page-level rules are not the stage's: `deck-stage` and qualified html/body rules (body.dark, html[lang]) are dropped; a bare `html`/`body` rule is the SLIDE of a
//     body-authored design system (the specimen is the page), so its surface (padding, colour, font, background, display…) becomes the section's, minus the
//     page geometry (size, margin, position, overflow, transform). It is emitted before every other rule, so the DS's own `section` rules still win over it;
//   - a rule aimed at the `section` loses its geometry (width, height, inset, position, transform …) and its animation/transition: the stage is 1280×720, always;
//   - `!important` on a geometry property is removed everywhere: inside @layer an important declaration would beat the unlayered stage rules;
//   - only data: URLs; no @import, no remote @font-face; script-ish values (expression, javascript:, behavior, -moz-binding) go;
//   - the whole result is capped at 256 KB (the least-shared rules go first).
import { createHash } from 'node:crypto'
import { cssUrlsOf } from '../../../shared/cssUrls.ts'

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
// what a bare html/body rule must not hand to the section: page geometry and scrolling
const PAGE_ONLY = /^(margin(-[a-z-]+)?|overflow(-[a-z]+)?|float|clear)$/
// animation and transition on the stage would move it after the first paint (an animated value beats a normal declaration)
const MOTION = /^(animation|transition)(-[a-z-]+)?$/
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
// a bare `html` / `body` (alone, or `html body`): the slide surface of a body-authored design system
const isBareBody = (sel: string): boolean => /^(html|body)(\s+body)?$/i.test(sel.trim())
// Only the <section> is the stage. A `.slide` is often an INNER full-bleed container (position:absolute; inset:0) whose geometry is the DS's layout, so it keeps
// it; when a model's <section class="slide"> is the stage, the unlayered stage rules and the guard (shared/slideDocument.ts) win over the layer anyway.
function isStageSelector(sel: string): boolean {
  const c = lastCompound(sel)
  if (c.includes('::') || /:(before|after|first-line|first-letter)\b/i.test(c)) return false
  return /^section(?![\w-])/i.test(c)
}

// ---- units: one serialized rule with its context ----------------------------------------------------------------------------------------------------------

interface Unit {
  key: string // context + selector: every block that declares this selector contributes to ONE rule
  ctx: string[]
  selector?: string // a style rule: its declarations are merged per property across blocks
  decls?: Array<{ prop: string; text: string }> // `prop:value[ !important]`
  text?: string // anything else kept whole (@keyframes, @property), wrapped in its context
  first?: boolean // a body rule converted to the section's: emitted before every other rule
}

const wrap = (ctx: string[], rule: string): string => ctx.reduceRight((inner, c) => `${c}{${inner}}`, rule)

function styleRuleUnits(prelude: string, body: string, ctx: string[]): Unit[] {
  const sels = splitTop(prelude, ',').map((s) => collapse(s)).filter(Boolean)
  const decls = parseDecls(body).filter((d) => allowedValue(d.value))
  if (!sels.length || !decls.length) return []
  const bare = sels.filter(isBareBody)
  const kept = sels.filter((s) => !isPageSelector(s))
  const stage = kept.filter(isStageSelector)
  const rest = kept.filter((s) => !isStageSelector(s))
  const prep = (ds: Decl[], strip: (d: Decl) => boolean): Array<{ prop: string; text: string }> =>
    ds.filter((d) => !strip(d)).map((d) => ({ prop: d.prop, text: declText(d, !GEOMETRY.test(d.prop)) }))
  const out: Unit[] = []
  // One slot PER SELECTOR: `.a,.shared{…}` in one specimen and `.shared{…}` in another are two variants of `.shared`, and exactly one of them may reach the page
  // (a list kept whole would cascade with the other and mix their declarations on the element).
  const emit = (selectors: string[], strip: (d: Decl) => boolean): void => {
    const list = prep(decls, strip)
    if (!list.length) return
    for (const sel of selectors) out.push({ key: `${ctx.join('|')}||${sel}`, ctx, selector: sel, decls: list })
  }
  emit(rest, () => false)
  emit(stage, (d) => STAGE_GEOMETRY.test(d.prop) || MOTION.test(d.prop))
  if (bare.length) {
    const list = prep(decls, (d) => STAGE_GEOMETRY.test(d.prop) || PAGE_ONLY.test(d.prop) || MOTION.test(d.prop))
    if (list.length) out.push({ key: `${ctx.join('|')}||body>section`, ctx, selector: 'section', decls: list, first: true })
  }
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
        if (allowedValue(text)) out.push({ key: `${ctx.join('|')}||${prelude}`, ctx, text })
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

// One selector is one slot. Inside ONE card the cascade applies as the browser does it (the shared sheet's `body{font}` plus the card's own `body{padding}` are one
// rule, a later declaration of a property wins). Across cards what a selector means can differ (a cover's `.kicker` has a margin the content slide's has not): each
// card's EFFECTIVE rule is a variant, and one variant wins as a whole, never a mix of two specimens.
interface Variant {
  text: string // the serialized declarations (or the whole at-rule)
  cards: Set<number>
  slides: Set<number> // the cards of the Slides group among them: the DS's own slide specimens
  marked: boolean // part of it comes from the DS's shared stylesheet
  seq: number // first seen
}
// The shared stylesheet beats an authored block; then the Slides specimens; then how many specimens agree. A tie goes to the first seen.
const variantWeight = (v: Variant): number => (v.marked ? 1e9 : 0) + v.slides.size * 1e4 + v.cards.size
const better = (a: Variant, b: Variant): boolean => variantWeight(a) > variantWeight(b) || (variantWeight(a) === variantWeight(b) && a.seq < b.seq)

interface Slot {
  unit: Unit
  order: number
  variants: Map<string, Variant>
}

export function deriveDsStylesheet(cards: DsCardLike[] | null | undefined): DsStylesheet {
  const slideCards = (cards || []).filter(isSlideCard)
  const slots = new Map<string, Slot>()
  let seq = 0
  let blocks = 0
  slideCards.forEach((card, ci) => {
    const isSlides = String(card.group || '').trim().toLowerCase() === 'slides'
    // this card's effective rule per slot: property -> declaration (cascade order), or the whole at-rule
    const eff = new Map<string, { unit: Unit; decls: Map<string, string>; raw: string | null; marked: boolean }>()
    for (const b of styleBlocks(card.html as string)) {
      blocks++
      for (const unit of unitsOf(stripComments(b.css), [], 0)) {
        let e = eff.get(unit.key)
        if (!e) eff.set(unit.key, (e = { unit, decls: new Map(), raw: null, marked: false }))
        e.marked = e.marked || b.marked
        if (unit.decls) for (const d of unit.decls) { e.decls.delete(d.prop); e.decls.set(d.prop, d.text) }
        else e.raw = unit.text as string
      }
    }
    for (const [key, e] of eff) {
      const text = e.raw ?? [...e.decls.values()].join(';')
      if (!text) continue
      let slot = slots.get(key)
      if (!slot) slots.set(key, (slot = { unit: e.unit, order: slots.size, variants: new Map() }))
      const v = slot.variants.get(text)
      if (v) {
        v.cards.add(ci)
        if (isSlides) v.slides.add(ci)
        v.marked = v.marked || e.marked
      } else slot.variants.set(text, { text, cards: new Set([ci]), slides: new Set(isSlides ? [ci] : []), marked: e.marked, seq: seq++ })
    }
  })
  interface Entry {
    ctx: string[]
    selector?: string
    body: string // the declarations, or the whole at-rule when there is no selector
    weight: number
    order: number
    first: boolean
  }
  const textOf = (e: Entry): string => wrap(e.ctx, e.selector ? `${e.selector}{${e.body}}` : e.body)
  let entries: Entry[] = []
  for (const slot of slots.values()) {
    let win: Variant | undefined
    for (const v of slot.variants.values()) if (!win || better(v, win)) win = v
    if (!win) continue
    const u = slot.unit
    // ordered by where the WINNING variant was first written (its specimen's source order), so equal-specificity selectors keep their authored order
    entries.push({ ctx: u.ctx, selector: u.selector, body: win.text, weight: variantWeight(win), order: win.seq, first: !!u.first })
  }
  const size = (es: Entry[]): number => es.reduce((n, e) => n + Buffer.byteLength(textOf(e)), 0)
  if (size(entries) > DS_CSS_MAX_BYTES) {
    // least shared first, the latest-seen first among equals
    const byWeight = [...entries].sort((a, b) => a.weight - b.weight || b.order - a.order)
    const drop = new Set<Entry>()
    let total = size(entries)
    for (const e of byWeight) {
      if (total <= DS_CSS_MAX_BYTES) break
      drop.add(e)
      total -= Buffer.byteLength(textOf(e))
    }
    entries = entries.filter((e) => !drop.has(e))
  }
  entries.sort((a, b) => Number(b.first) - Number(a.first) || a.order - b.order)
  // a closing style tag must not survive into the page that embeds this (valid CSS escapes inside strings)
  // neighbours with the same context and declarations are written as one list again (smaller; the cascade is unchanged)
  const merged: Entry[] = []
  for (const e of entries) {
    const last = merged[merged.length - 1]
    if (last && e.selector && last.selector && last.body === e.body && last.ctx.join('|') === e.ctx.join('|') && last.first === e.first) last.selector += `,${e.selector}`
    else merged.push({ ...e })
  }
  const css = merged.map(textOf).join('').replace(/<\/(style)/gi, '<\\/$1').replace(/<!--/g, '<\\!--')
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

/**
 * A list row (templateSummary) with the stylesheet's hash only: the CSS stays on the selected template and `GET /:id`. The hash lets a client see that two rows
 * share (or no longer share) the same slide CSS without carrying 20-250 KB per row. `source` holds the slide-style blocks (`dsStyleCards`) or the full cards.
 */
export function withDsCssHash<S extends object>(
  summary: S,
  source: { id?: string | number | null; dsCards?: DsCardLike[] | null; dsStyleCards?: DsCardLike[] | null },
): Omit<S, 'dsStyleCards'> & { dsCssHash: string | null } {
  const { dsStyleCards: _drop, ...rest } = summary as S & { dsStyleCards?: unknown }
  const { dsCssHash } = attachDsStylesheet({ id: source.id, dsCards: source.dsStyleCards ?? source.dsCards })
  return { ...rest, dsCssHash }
}
