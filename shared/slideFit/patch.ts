// The fit's string side (design-deck-generation §5.2, §5.7): stamp every element of a slide with `data-pf`, and turn the fit's
// result back into the ORIGINAL html with a few inline px values merged in. Pure string transforms: only the open tags the fit
// touches change, every other byte of the slide is kept (the DS chrome, the chart svgs, the text). Tags are located with
// htmlparser2 (comments, raw-text elements and quoted `>` are its problem), then edited as text.
import { Parser } from 'htmlparser2'
import type { FitPatchEntry, FitResult } from './types.ts'

/** The only properties the patch may write, and the only shape of value: a px number the engine computed. */
const STYLE_PROPS = new Set(['font-size', 'line-height', 'row-gap', 'column-gap', 'padding-top', 'padding-bottom', 'margin-top', 'margin-bottom'])
const PX = /^-?\d{1,4}(?:\.\d{1,2})?px$/
const ATTR_H = /^\d{1,4}$/
const SCALE_ATTR = /^(?:0\.\d{1,3}|1)$/
const PF = /^\d{1,6}$/

interface OpenTag { start: number; end: number }
/** Every open tag of `html`: `[start, end)` of the `<name …>` text. */
function openTags(html: string): OpenTag[] {
  const out: OpenTag[] = []
  const p: Parser = new Parser({ onopentag() { out.push({ start: p.startIndex, end: p.endIndex + 1 }) } }, { recognizeSelfClosing: true })
  p.write(html)
  p.end()
  return out
}

interface Attr { name: string; start: number; end: number; vStart: number; vEnd: number; quote: string }
interface Parsed { nameEnd: number; attrs: Attr[]; tail: number }
const WS = /\s/
/** The attributes of one open tag text, with their spans (so any of them can be replaced or removed byte-exactly). `tail` is where `>` or `/>` begins. */
function parseTag(t: string): Parsed {
  let i = 1
  while (i < t.length && !WS.test(t[i]!) && t[i] !== '>' && !(t[i] === '/' && t[i + 1] === '>')) i++
  const nameEnd = i
  const attrs: Attr[] = []
  for (;;) {
    const ws = i
    while (i < t.length && WS.test(t[i]!)) i++
    if (i >= t.length || t[i] === '>' || (t[i] === '/' && t[i + 1] === '>')) return { nameEnd, attrs, tail: i }
    if (t[i] === '/') { i++; continue }
    const s = i
    while (i < t.length && !WS.test(t[i]!) && t[i] !== '=' && t[i] !== '>' && !(t[i] === '/' && t[i + 1] === '>')) i++
    const name = t.slice(s, i).toLowerCase()
    let j = i
    while (j < t.length && WS.test(t[j]!)) j++
    let vStart = -1, vEnd = -1, quote = ''
    if (t[j] === '=') {
      j++
      while (j < t.length && WS.test(t[j]!)) j++
      if (t[j] === '"' || t[j] === "'") {
        quote = t[j]!
        const close = t.indexOf(quote, j + 1)
        vStart = j + 1
        vEnd = close < 0 ? t.length : close
        i = close < 0 ? t.length : close + 1
      } else {
        vStart = j
        while (j < t.length && !WS.test(t[j]!) && t[j] !== '>') j++
        vEnd = j
        i = j
      }
    }
    attrs.push({ name, start: ws, end: i, vStart, vEnd, quote })
  }
}

const valueOf = (t: string, a: Attr): string => (a.vStart < 0 ? '' : t.slice(a.vStart, a.vEnd))

/** Adds `data-pf="n"` (n = 1, 2, … in document order) to every element. A `data-pf` the input already carries is dropped first: the ids are ours alone. */
export function stampForFit(sectionHtml: string): string {
  const html = String(sectionHtml ?? '')
  let out = ''
  let cur = 0
  let n = 0
  for (const { start, end } of openTags(html)) {
    const t = html.slice(start, end)
    const ps = parseTag(t)
    let body = t
    for (const a of ps.attrs.filter((x) => x.name === 'data-pf').reverse()) body = body.slice(0, a.start) + body.slice(a.end)
    // the name ends before every attribute, so removing attributes never moves it
    body = body.slice(0, ps.nameEnd) + ` data-pf="${++n}"` + body.slice(ps.nameEnd)
    out += html.slice(cur, start) + body
    cur = end
  }
  return out + html.slice(cur)
}

/** Splits a style attribute at top-level `;` (parens and quotes respected), keeping each declaration verbatim. */
function declsOf(css: string): string[] {
  const out: string[] = []
  let depth = 0, quote = '', cur = ''
  for (const ch of css) {
    if (quote) { if (ch === quote) quote = ''; cur += ch; continue }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (ch === ';' && depth === 0) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

const propOf = (d: string): string => d.slice(0, d.indexOf(':')).trim().toLowerCase()

/** `css` with `values` merged in: a property already declared is replaced where it first stands, the others are appended. */
function mergeStyle(css: string, values: Array<[string, string]>): string {
  let decls = declsOf(css)
  for (const [prop, val] of values) {
    const first = decls.findIndex((d) => propOf(d) === prop)
    if (first < 0) { decls.push(`${prop}:${val}`); continue }
    decls[first] = `${prop}:${val}`
    decls = decls.filter((d, i) => i === first || propOf(d) !== prop)
  }
  return decls.join(';')
}

const cleanEntry = (e: FitPatchEntry): { style: Array<[string, string]>; h: string | null; w: string | null } | null => {
  if (!e || typeof e.pf !== 'string' || !PF.test(e.pf)) return null
  const style: Array<[string, string]> = []
  for (const [k, v] of Object.entries(e.style || {})) if (STYLE_PROPS.has(k) && typeof v === 'string' && PX.test(v)) style.push([k, v])
  const hRaw = e.attrs?.['data-h']
  const h = typeof hRaw === 'string' && ATTR_H.test(hRaw) ? hRaw : null
  const wRaw = e.attrs?.['data-w']
  const w = typeof wRaw === 'string' && ATTR_H.test(wRaw) ? wRaw : null
  return style.length || h || w ? { style, h, w } : null
}

/**
 * The original slide with the fit's values merged into the `style` attributes of the stamped elements, `data-prism-fit="<scale>"` on the
 * first `<section>` and every `data-pf` removed. Whatever is not a whitelisted px value (or a digit-only `data-h` / `data-w`) is dropped, so no
 * model or user string can reach the CSS; a stamp the html lacks drops its entry. Idempotent for one patch.
 */
export function applyFitPatch(stampedHtml: string, r: FitResult): string {
  const html = String(stampedHtml ?? '')
  const byPf = new Map<string, { style: Array<[string, string]>; h: string | null; w: string | null }>()
  for (const e of r.patch || []) {
    const c = cleanEntry(e)
    if (c) byPf.set(e.pf, c)
  }
  const mark = byPf.size > 0 && SCALE_ATTR.test(String(r.scale)) ? String(r.scale) : null
  let out = ''
  let cur = 0
  let sectionDone = false
  for (const { start, end } of openTags(html)) {
    const t = html.slice(start, end)
    const ps = parseTag(t)
    const stamp = ps.attrs.find((a) => a.name === 'data-pf')
    const entry = stamp ? byPf.get(valueOf(t, stamp)) : undefined
    const isSection = !sectionDone && /^<section(?=[\s/>])/i.test(t)
    if (isSection) sectionDone = true
    if (!stamp && !entry && !(isSection && mark)) continue
    // edits as [start, end, text] over the tag text, applied right to left
    const edits: Array<[number, number, string]> = []
    for (const a of ps.attrs.filter((x) => x.name === 'data-pf')) edits.push([a.start, a.end, ''])
    const insertAt = ps.tail
    let add = ''
    if (entry && entry.style.length) {
      const st = ps.attrs.find((a) => a.name === 'style')
      if (st) {
        const q = st.quote || '"'
        edits.push([st.start, st.end, ` style=${q}${mergeStyle(valueOf(t, st), entry.style)}${q}`])
      } else add += ` style="${mergeStyle('', entry.style)}"`
    }
    if (entry?.h) {
      const ex = ps.attrs.find((a) => a.name === 'data-h')
      if (ex) edits.push([ex.start, ex.end, ` data-h="${entry.h}"`])
      else add += ` data-h="${entry.h}"`
    }
    if (entry?.w) {
      const ex = ps.attrs.find((a) => a.name === 'data-w')
      if (ex) edits.push([ex.start, ex.end, ` data-w="${entry.w}"`])
      else add += ` data-w="${entry.w}"`
    }
    if (isSection && mark) {
      const ex = ps.attrs.find((a) => a.name === 'data-prism-fit')
      if (ex) edits.push([ex.start, ex.end, ` data-prism-fit="${mark}"`])
      else add += ` data-prism-fit="${mark}"`
    }
    if (add) edits.push([insertAt, insertAt, add])
    let body = t
    for (const [s, e, text] of edits.sort((a, b) => b[0] - a[0] || b[1] - a[1])) body = body.slice(0, s) + text + body.slice(e)
    out += html.slice(cur, start) + body
    cur = end
  }
  return out + html.slice(cur)
}
