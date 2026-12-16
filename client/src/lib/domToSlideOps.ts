// DOM → slide paint-ops extractor for the pure-HTML deck export (task #29).
// The Claude Design .pptx export is DOM→native shapes, element by element (we
// dissected their file: every div/h2/td becomes a positioned <p:sp>, text a
// real <a:t>, backgrounds rect/roundRect solidFill — no rasterization). The
// rendered geometry only exists in the browser, so we walk each slide's live
// iframe here and emit a flat list of ops the server turns into pptxgenjs
// shapes. See project_pure_html_deck_engine.
//
// Coordinates are in px on the fixed 1280×720 stage; the server scales to the
// 10×5.625in canvas. Everything stays editable in PowerPoint.

import { buildSlideDocument, buildDeckTokenStyle } from '../../../shared/slideDocument.ts'
import type { SlideDocTemplate, SlideDocVersion } from '../../../shared/slideDocument.ts'

const STAGE_W = 1280
const STAGE_H = 720
// px (on the 1280-wide stage) → points on the 10in-wide pptx canvas:
// 10in × 72pt/in ÷ 1280px = 0.5625. Using the screen 0.75 (=72/96) made every
// font 1.33× too big → text overflowed its measured box and collided. This is
// the correct stage-relative factor.
const PX_TO_PT = (10 * 72) / STAGE_W

// The iframe's window: `Window` plus the globals (XMLSerializer, ...) the extractor uses.
export type Win = Window & typeof globalThis
interface Box { x: number; y: number; w: number; h: number }
interface ParsedColor { hex: string; a: number; rgb: number[] }
interface RunStyle { font: string; size: number; color: string; bold: boolean; italic: boolean; transform?: string; tracking: number }
interface Run extends RunStyle { text: string }
// A CSS list marker (ul/ol item) as a native PowerPoint bullet: the marker is not DOM text, so it rides on the item's text op.
// `indent` is the stage-px hanging gutter; `start` is that item's own counter value (each item is its own text box).
interface Bullet { kind: 'char' | 'num'; char?: string; style?: string; start?: number; color: string; indent: number; level: number }
type Op =
  | (Box & { type: 'rect'; fill: string | null; radius: number; line: { color: string | null; width: number } | null })
  | (Box & { type: 'image'; dataUrl: string; fit?: 'cover' | 'contain'; transparency?: number })
  | (Box & { type: 'text'; runs: Run[]; align: 'center' | 'right' | 'left'; valign: 'middle' | 'top'; lineHeight: number; bullet?: Bullet })
interface SlideOps { w: number; h: number; ops: Op[] }

// parse "rgb(a)(…)" → { hex, a, rgb:[r,g,b] }; null for transparent/none.
function parseColor(c: string | null | undefined): ParsedColor | null {
  if (!c) return null
  const m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(c)
  if (!m) return null
  const a = m[4] != null ? parseFloat(m[4]) : 1
  if (a === 0) return null
  const rgb = [m[1]!, m[2]!, m[3]!].map((v) => Math.round(parseFloat(v)))
  const hex = rgb.map((v) => v.toString(16).padStart(2, '0')).join('')
  return { hex: hex.toUpperCase(), a, rgb }
}

const hexToRgb = (h: string | null | undefined): number[] => {
  const s = (h || '').replace('#', '')
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)]
}
const rgbToHex = (rgb: number[]): string => rgb.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('').toUpperCase()

// Composite a parsed color over an opaque backdrop hex → concrete opaque hex.
// A translucent card (e.g. rgba(255,255,255,0.06) on navy) reads as a specific
// solid color on screen; the .pptx has no per-shape alpha compositing we can
// rely on, so we bake that exact blend. This is why a white-6% card was coming
// out solid white (alpha dropped) instead of the subtle dark panel it is.
function flattenColor(parsed: ParsedColor | null, backdropHex: string | null | undefined): string | null {
  if (!parsed) return null
  if (parsed.a >= 0.999) return parsed.hex
  const bg = hexToRgb(backdropHex || 'FFFFFF')
  const out = parsed.rgb.map((c, i) => c * parsed.a + bg[i]! * (1 - parsed.a))
  return rgbToHex(out)
}

// Bake a CSS `opacity` (0..1) into an already-resolved opaque hex by compositing
// it over the backdrop — same philosophy as flattenColor for translucent fills.
// The .pptx has no reliable per-shape text alpha, so a 40%-opacity heading is
// exported as the concrete faded color it reads as on screen. alpha≥~1 is a
// no-op; the caller only invokes this when the effective opacity is < 1.
function fadeHex(hex: string, alpha: number, backdropHex: string | null | undefined): string
function fadeHex(hex: string | null, alpha: number, backdropHex: string | null | undefined): string | null
function fadeHex(hex: string | null, alpha: number, backdropHex: string | null | undefined): string | null {
  if (!hex || alpha >= 0.999) return hex
  const bg = hexToRgb(backdropHex || 'FFFFFF')
  const fg = hexToRgb(hex)
  return rgbToHex(fg.map((c, i) => c * alpha + bg[i]! * (1 - alpha)))
}

// The first concrete family in a CSS font-family list, stripped of quotes and
// generic fallbacks — the brand face to embed for high-fidelity export.
function primaryFamily(family: string | null | undefined): string {
  const first = String(family || '')
    .split(',')[0]!
    .trim()
    .replace(/^['"]|['"]$/g, '')
  const generic = /^(sans-serif|serif|monospace|system-ui|ui-sans-serif|ui-serif|ui-monospace|-apple-system)$/i
  return first && !generic.test(first) ? first : ''
}

// Map a CSS family to the face written into the .pptx. Two modes:
//  • 'universal' (default): a web-safe face (Arial/Georgia/Courier New) so the
//    file opens identically on any machine — matches Claude Design's default.
//  • 'brand': the design system's real family name, so the deck renders in the
//    brand font when that font travels with the file (embedded) or is installed.
export function resolveFont(family: string | null | undefined, mode: string): string {
  if (mode === 'brand') {
    const brand = primaryFamily(family)
    if (brand) return brand
  }
  const stack = (family || '').toLowerCase()
  // The class comes from the FIRST family: the token style writes every face as `'X',system-ui,…,sans-serif`, so the generic at the tail says nothing
  // about X. The stack's own generic is used only when the first family is unknown.
  const first = stack.split(',')[0]!.trim().replace(/^['"]|['"]$/g, '')
  const MONO = /mono|courier|consolas|menlo/
  const SANS = /sans|arial|helvetica|verdana|tahoma|trebuchet|calibri|segoe|roboto|inter\b|system-ui|-apple-system/
  const SERIF = /serif|georgia|times|garamond|palatino|cambria|baskerville|bodoni|didot|playfair|merriweather|lora\b|charter|minion|caslon/
  const klass = (f: string): 'mono' | 'sans' | 'serif' | null => (MONO.test(f) ? 'mono' : SANS.test(f) ? 'sans' : SERIF.test(f) ? 'serif' : null)
  const k = klass(first) ?? (/(^|,)\s*(ui-)?monospace\s*(,|$)/.test(stack) ? 'mono' : /(^|,)\s*(ui-)?serif\s*(,|$)/.test(stack) ? 'serif' : null)
  if (k === 'mono') return 'Courier New'
  if (k === 'serif') return 'Georgia'
  return 'Arial'
}

// A CSS border as .pptx shapes. Sides are read one by one: a uniform 4-side border is the rect's outline (`line`); anything else (a top rule, a left
// accent bar, mixed widths or colours) is one thin filled rect per painted side, so a one-sided border never turns into a full box.
type BorderSide = 'Top' | 'Right' | 'Bottom' | 'Left'
interface SideStyle { width: number; color: ParsedColor | null }
function bordersOf(cs: CSSStyleDeclaration): Record<BorderSide, SideStyle> {
  const read = (side: BorderSide): SideStyle => {
    const get = (k: string): string => String((cs as unknown as Record<string, string>)[`border${side}${k}`] ?? '')
    const style = get('Style')
    const width = style === 'none' || style === 'hidden' ? 0 : parseFloat(get('Width')) || 0
    return { width, color: width > 0 ? parseColor(get('Color')) : null }
  }
  return { Top: read('Top'), Right: read('Right'), Bottom: read('Bottom'), Left: read('Left') }
}
const SIDES: BorderSide[] = ['Top', 'Right', 'Bottom', 'Left']
function uniformBorder(b: Record<BorderSide, SideStyle>): SideStyle | null {
  const t = b.Top
  if (!t.color || t.width <= 0) return null
  return SIDES.every((s) => b[s].width === t.width && b[s].color?.hex === t.color!.hex && b[s].color?.a === t.color!.a) ? t : null
}
function sideRects(b: Record<BorderSide, SideStyle>, box: Box, sx: number, sy: number, paint: (c: ParsedColor) => string | null): Array<Box & { fill: string }> {
  const out: Array<Box & { fill: string }> = []
  for (const s of SIDES) {
    const { width, color } = b[s]
    const fill = color ? paint(color) : null
    if (!fill) continue
    const horizontal = s === 'Top' || s === 'Bottom'
    const t = Math.max(1, Math.round(width * (horizontal ? sy : sx)))
    if (s === 'Top') out.push({ x: box.x, y: box.y, w: box.w, h: t, fill })
    else if (s === 'Bottom') out.push({ x: box.x, y: box.y + box.h - t, w: box.w, h: t, fill })
    else if (s === 'Left') out.push({ x: box.x, y: box.y, w: t, h: box.h, fill })
    else out.push({ x: box.x + box.w - t, y: box.y, w: t, h: box.h, fill })
  }
  return out
}

const weightToBold = (w: string): boolean => {
  const n = parseInt(w, 10)
  return Number.isFinite(n) ? n >= 600 : w === 'bold' || w === 'bolder'
}

// Is this element a leaf text container? — it has non-whitespace text and no
// BLOCK-level element children (only text nodes / inline formatting like span,
// b, i, a). Those get one text op with inline runs; block containers instead
// contribute their background as a rect and recurse.
function isTextLeaf(el: Element, win: Win): boolean {
  let hasText = false
  for (const node of el.childNodes) {
    if (node.nodeType === 3 && node.textContent!.trim()) hasText = true
    else if (node.nodeType === 1) {
      const d = win.getComputedStyle(node as Element).display
      if (d && !/inline/.test(d)) return false // a block child → not a leaf
    }
  }
  return hasText
}

// Apply CSS text-transform to the raw text so an uppercased eyebrow exports
// uppercased (we read textContent, which is the SOURCE case).
function applyTransform(text: string, transform: string | undefined): string {
  if (transform === 'uppercase') return text.toUpperCase()
  if (transform === 'lowercase') return text.toLowerCase()
  if (transform === 'capitalize') return text.replace(/\b\p{L}/gu, (c) => c.toUpperCase())
  return text
}

// Build inline runs (text + per-run color/weight/italic) from a text-leaf's
// descendants, so a heading with a colored <span> keeps that color in the pptx.
function buildRuns(el: Element, win: Win, fontMode: string): Run[] {
  const runs: Run[] = []
  const styleOf = (cs: CSSStyleDeclaration): RunStyle => ({
    font: resolveFont(cs.fontFamily, fontMode),
    size: Math.round(parseFloat(cs.fontSize) * PX_TO_PT * 10) / 10, // px→pt (stage-relative)
    color: parseColor(cs.color)?.hex || '000000',
    bold: weightToBold(cs.fontWeight),
    italic: cs.fontStyle === 'italic',
    transform: cs.textTransform, // uppercase/lowercase/capitalize/none
    // letter-spacing px → points (pptxgenjs charSpacing is in points)
    tracking: cs.letterSpacing && cs.letterSpacing !== 'normal' ? Math.round(parseFloat(cs.letterSpacing) * PX_TO_PT * 10) / 10 : 0,
  })
  const walk = (node: Node, inherited: RunStyle): void => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        const text = applyTransform(child.textContent!, inherited.transform)
        if (text) runs.push({ text, ...inherited })
      } else if (child.nodeType === 1) {
        if ((child as Element).tagName === 'BR') {
          // a <br> is a hard line break — carry it as a newline run so
          // "Time Jurídico<br>Preparado por" doesn't collapse onto one line
          runs.push({ text: '\n', ...inherited })
          continue
        }
        const cs = win.getComputedStyle(child as Element)
        walk(child, { ...inherited, ...styleOf(cs) })
      }
    }
  }
  const base = win.getComputedStyle(el)
  walk(el, styleOf(base))
  // merge adjacent runs with identical styling (fewer <a:r> in the pptx)
  const merged: Run[] = []
  for (const r of runs) {
    const last = merged[merged.length - 1]
    if (last && last.font === r.font && last.size === r.size && last.color === r.color && last.bold === r.bold && last.italic === r.italic && last.tracking === r.tracking) {
      last.text += r.text
    } else merged.push({ ...r })
  }
  return merged.filter((r) => r.text.length)
}

// list-style-type → the PowerPoint bullet: a character for the symbol styles, an auto-number scheme for the counter styles.
// Unknown or custom counter names read as the default disc; a quoted string marker uses its first character.
const NUM_STYLES: Record<string, string> = {
  decimal: 'arabicPeriod', 'decimal-leading-zero': 'arabicPeriod',
  'lower-alpha': 'alphaLcPeriod', 'lower-latin': 'alphaLcPeriod', 'upper-alpha': 'alphaUcPeriod', 'upper-latin': 'alphaUcPeriod',
  'lower-roman': 'romanLcPeriod', 'upper-roman': 'romanUcPeriod',
}
const CHAR_STYLES: Record<string, string> = { disc: '•', circle: '◦', square: '▪' }

// The item's own counter value: the list's `start` (or its item count when `reversed`), stepped per item, reset by a `value` attribute.
function listOrdinal(el: Element, win: Win): number {
  const parent = el.parentElement
  if (!parent) return 1
  const items = [...parent.children].filter((c) => win.getComputedStyle(c).display === 'list-item')
  const reversed = parent.hasAttribute('reversed')
  const startAttr = parseInt(parent.getAttribute('start') || '', 10)
  let n = Number.isFinite(startAttr) ? startAttr : reversed ? items.length : 1
  for (const it of items) {
    const v = parseInt(it.getAttribute('value') || '', 10)
    if (Number.isFinite(v)) n = v
    if (it === el) break
    n += reversed ? -1 : 1
  }
  return n
}

// Bullet info for a list item (display:list-item), or undefined for anything else / list-style none. Reads only computed style,
// so any DS's list styling carries over; the marker colour is the ::marker's, else the item's own colour.
function listBullet(el: Element, cs: CSSStyleDeclaration, win: Win, sx: number, opacity: number, backdrop: string): Bullet | undefined {
  if (cs.display !== 'list-item') return undefined
  const type = (cs.listStyleType || '').trim()
  if (!type || type === 'none') return undefined
  const fontPx = parseFloat(cs.fontSize) || 16
  const marker = parseColor(win.getComputedStyle(el, '::marker').color) || parseColor(cs.color)
  let level = -1
  for (let p: Element | null = el.parentElement; p; p = p.parentElement) if (/^(UL|OL|MENU)$/i.test(p.tagName)) level++
  const base = {
    color: fadeHex(marker?.hex || '000000', opacity, backdrop),
    indent: Math.max(Math.round(fontPx * 1.3 * sx), 6),
    level: Math.max(level, 0),
  }
  const num = NUM_STYLES[type]
  if (num) return { kind: 'num', style: num, start: listOrdinal(el, win), ...base }
  const quoted = /^["'](.)/u.exec(type)
  return { kind: 'char', char: CHAR_STYLES[type] || quoted?.[1] || CHAR_STYLES.disc!, ...base }
}

// An outside marker sits in the gutter left of the item box: grow the text box over it so the text stays where the browser puts it.
function withBulletGutter(box: { x: number; w: number }, bullet: Bullet | undefined, inside: boolean): { x: number; w: number; bullet?: Bullet } {
  if (!bullet) return box
  if (inside) return { ...box, bullet }
  const gutter = Math.min(bullet.indent, Math.max(box.x, 0))
  return { x: box.x - gutter, w: box.w + gutter, bullet: { ...bullet, indent: gutter || bullet.indent } }
}

// Serialize an inline <svg> with its COMPUTED colors baked in, so token-based
// fills (var(--accent) etc.) survive as concrete rgb when the SVG is lifted out
// of the document (where :root vars no longer resolve → would render black).
export function serializeSvgWithComputedColors(svg: SVGSVGElement, win: Win, w: number, h: number): string {
  const clone = svg.cloneNode(true) as SVGSVGElement
  // walk original + clone in lockstep; copy computed paint props onto the clone
  const origNodes = [svg, ...svg.querySelectorAll('*')]
  const cloneNodes = [clone, ...clone.querySelectorAll('*')]
  const PAINT = ['fill', 'stroke', 'stopColor', 'stop-color', 'color', 'strokeWidth', 'opacity', 'fillOpacity', 'strokeOpacity']
  for (let i = 0; i < origNodes.length; i++) {
    const cs = win.getComputedStyle(origNodes[i]!)
    const c = cloneNodes[i]!
    if (!c.setAttribute) continue
    // resolve fill/stroke to concrete values (computed style already resolves var())
    const fill = cs.fill
    if (fill && fill !== 'none') c.setAttribute('fill', fill)
    const stroke = cs.stroke
    if (stroke && stroke !== 'none') c.setAttribute('stroke', stroke)
    const sw = cs.strokeWidth
    if (sw && sw !== '0px') c.setAttribute('stroke-width', String(parseFloat(sw)))
    const stop = cs.stopColor
    if (stop && stop !== 'rgb(0, 0, 0)') c.setAttribute('stop-color', stop)
    // strip inline style so the baked attributes win (style referenced var())
    if (c.hasAttribute('style')) c.removeAttribute('style')
  }
  clone.setAttribute('width', String(w))
  clone.setAttribute('height', String(h))
  const xml = new win.XMLSerializer().serializeToString(clone)
  return 'data:image/svg+xml;base64,' + win.btoa(unescape(encodeURIComponent(xml)))
}


// ---- chart figures → one PNG image op (design-charts §R.13, CH6) -------------------------------------------------------------------------------------------------
// A `figure[data-prism-chart]` holds the SVG the preview shows. extractSlideOps stays synchronous: it emits the image op and registers a PendingChart; the browser
// rasterization (chartRaster.ts, loaded on demand so the first bundle does not carry it) fills the op's `dataUrl` in extractOpsFromSlides.

/** Called for every element: for a `[data-prism-chart]` figure it pushes the image op that stands for it (its PNG comes later) and returns true; false walks the element as usual. */
export type ChartCollector = (el: Element, box: (el: Element) => Box, opacity: number, backdrop: string, ops: Op[]) => boolean

/** The resolver deckChartsRuntime builds: the html -> html function, plus the lazy rasterization half (collector + settle) so this file never imports it. */
export type ChartResolver = ((html: string) => string) & {
  session?: (win: Win, tokenStyle: string) => ChartCollector & { settle: () => Promise<void> }
}

/** One chart figure waiting for its PNG: the op already sits in the slide's ops. */
export interface PendingChart {
  op: Extract<Op, { type: 'image' }>
  svg: SVGSVGElement
  box: { w: number; h: number }
  background: string
  /** today's SVG image (colors baked), used when the PNG cannot be made */
  fallback: () => string
}

// ---- ::before / ::after ----------------------------------------------------------------------------------------------------------------------------------
// A DS draws bullets, rules, dots and arrows with pseudo-elements, which are not DOM nodes (no box, no text node). The extractor reads their COMPUTED style:
//  - a positioned (absolute/fixed) pseudo with a painted box → a rect op, placed from its left/top/right/bottom/width/height inside its containing block;
//  - a positioned text pseudo (an arrow) → a text op; on a list item with no marker of its own, a positioned text pseudo in the left gutter → the item's native
//    bullet (the hanging indent comes from the item's padding), never a second text op;
//  - a static text pseudo → a run before/after the element's own text;
//  - a static block pseudo (a rule above a heading) → a rect at the content-box edge, and the element's text moves below it.
// Computed style only, so any DS's pseudo-element vocabulary carries over; nothing here names a class.
interface Pseudo { cs: CSSStyleDeclaration; text: string; positioned: boolean }

const px = (v: string | null | undefined): number | null => {
  const n = parseFloat(v || '')
  return Number.isFinite(n) ? n : null
}

function pseudoOf(el: Element, which: '::before' | '::after', win: Win): Pseudo | null {
  const cs = win.getComputedStyle(el, which)
  const raw = (cs.content || '').trim()
  if (!raw || raw === 'none' || raw === 'normal') return null
  if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return null
  const m = /^(["'])([\s\S]*)\1$/.exec(raw)
  // a quoted string is the marker text; counter()/attr()/url() carry no text we can know, so they are a box only
  const text = m ? m[2]!.replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h: string) => String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff))).replace(/\\(.)/g, '$1') : ''
  return { cs, text, positioned: cs.position === 'absolute' || cs.position === 'fixed' }
}

/** A list item with no marker of its own whose ::before is a positioned text marker in the left gutter: that marker is the item's bullet. */
function pseudoBullet(el: Element, cs: CSSStyleDeclaration, win: Win, sx: number, opacity: number, backdrop: string): Bullet | undefined {
  if (el.tagName !== 'LI' && cs.display !== 'list-item') return undefined
  const type = (cs.listStyleType || '').trim()
  if (type && type !== 'none') return undefined // the browser's own marker is the bullet (listBullet)
  const p = pseudoOf(el, '::before', win)
  if (!p || !p.positioned || !p.text.trim()) return undefined
  const left = px(p.cs.left)
  if (left != null && left > (px(cs.paddingLeft) || 0)) return undefined // not in the gutter
  const gutter = px(cs.paddingLeft) || 0
  const fontPx = px(p.cs.fontSize) || px(cs.fontSize) || 16
  return {
    kind: 'char',
    char: [...p.text.trim()][0]!,
    color: fadeHex(parseColor(p.cs.color)?.hex || parseColor(cs.color)?.hex || '000000', opacity, backdrop),
    indent: Math.max(Math.round((gutter > 0 ? gutter : fontPx * 1.3) * sx), 6),
    level: 0,
  }
}

// The slide's page background is usually painted by body/html (the slide document's `background:var(--background)`), while the <section> itself is transparent.
// Composite the root's own background over its ancestors', outermost first: an opaque section wins, a transparent one lets body/html show, and a page with
// nothing painted stays white (the default). No color is invented.
function resolveSlideBackground(slideRoot: Element, win: Win): string {
  const chain: Element[] = []
  for (let n: Element | null = slideRoot; n; n = n.parentElement) chain.push(n)
  let bg = 'FFFFFF'
  for (let i = chain.length - 1; i >= 0; i--) bg = flattenColor(parseColor(win.getComputedStyle(chain[i]!).backgroundColor), bg) || bg
  return bg
}

// Walk one slide's root element, producing ops in paint order (DOM order ≈
// z-order for static flow; absolutely-positioned nodes still come out in tree
// order, which matches how they were authored).
export function extractSlideOps(slideRoot: Element, win: Win, { fontMode = 'universal', onChart }: { fontMode?: string; onChart?: ChartCollector } = {}): Op[] {
  const ops: Op[] = []
  // table cells whose background was already painted by the row-level rect
  // (see the TR branch) — their own per-cell bg rect is then skipped.
  const paintedRowCells = new Set<Element>()
  const rootRect = slideRoot.getBoundingClientRect()
  const sx = STAGE_W / rootRect.width
  const sy = STAGE_H / rootRect.height
  const box = (el: Element): Box => {
    const r = el.getBoundingClientRect()
    return {
      x: Math.round((r.left - rootRect.left) * sx),
      y: Math.round((r.top - rootRect.top) * sy),
      w: Math.round(r.width * sx),
      h: Math.round(r.height * sy),
    }
  }

  // the nearest positioned ancestor (or the element itself) a positioned pseudo is laid out against; the slide root at the top
  const containing = (el: Element): Element => {
    let a: Element | null = win.getComputedStyle(el).position !== 'static' ? el : el.parentElement
    while (a && a !== slideRoot && win.getComputedStyle(a).position === 'static') a = a.parentElement
    return a || slideRoot
  }
  // a pseudo's box in stage px: left/top/right/bottom/width/height are resolved px on a positioned box; an `auto` side is derived from the opposite one or
  // from the containing block's edge; a translate-only transform is applied. Null when it cannot be sized.
  const pseudoRect = (el: Element, p: Pseudo, textBox?: { w: number; h: number }): Box | null => {
    const cb = containing(el)
    const r = cb.getBoundingClientRect()
    const ccs = win.getComputedStyle(cb)
    const bl = px(ccs.borderLeftWidth) || 0
    const bt = px(ccs.borderTopWidth) || 0
    const cbX = r.left + bl
    const cbY = r.top + bt
    const cbW = r.width - bl - (px(ccs.borderRightWidth) || 0)
    const cbH = r.height - bt - (px(ccs.borderBottomWidth) || 0)
    const left = px(p.cs.left)
    const right = px(p.cs.right)
    const top = px(p.cs.top)
    const bottom = px(p.cs.bottom)
    let w = px(p.cs.width) ?? (left != null && right != null ? cbW - left - right : textBox?.w ?? null)
    let h = px(p.cs.height) ?? (top != null && bottom != null ? cbH - top - bottom : textBox?.h ?? null)
    if (w == null || h == null || w <= 0 || h <= 0) return null
    let x = left != null ? cbX + left : right != null ? cbX + cbW - right - w : cbX
    let y = top != null ? cbY + top : bottom != null ? cbY + cbH - bottom - h : cbY
    const m = /^matrix\(([^)]+)\)$/.exec(p.cs.transform || '')
    if (m) {
      const v = m[1]!.split(',').map((n) => parseFloat(n))
      if (v.length === 6 && v[0] === 1 && v[1] === 0 && v[2] === 0 && v[3] === 1) {
        x += v[4]!
        y += v[5]!
      }
    }
    w = Math.round(w * sx)
    h = Math.round(h * sy)
    return { x: Math.round((x - rootRect.left) * sx), y: Math.round((y - rootRect.top) * sy), w, h }
  }
  // a static block pseudo (display:block/flex, in flow): its box sits at the content-box edge of its element
  const staticRect = (el: Element, p: Pseudo, which: '::before' | '::after', cs: CSSStyleDeclaration, b: Box): Box | null => {
    const w = px(p.cs.width)
    const h = px(p.cs.height)
    if (w == null || h == null || w <= 0 || h <= 0) return null
    const x = b.x + Math.round(((px(cs.paddingLeft) || 0) + (px(cs.borderLeftWidth) || 0) + (px(p.cs.marginLeft) || 0)) * sx)
    const y =
      which === '::before'
        ? b.y + Math.round(((px(cs.paddingTop) || 0) + (px(cs.borderTopWidth) || 0) + (px(p.cs.marginTop) || 0)) * sy)
        : b.y + b.h - Math.round(((px(cs.paddingBottom) || 0) + (px(cs.borderBottomWidth) || 0) + (px(p.cs.marginBottom) || 0) + h) * sy)
    return { x, y, w: Math.round(w * sx), h: Math.round(h * sy) }
  }
  const isBlockish = (p: Pseudo): boolean => !p.positioned && /^(block|flex|grid|list-item|table)$/.test(p.cs.display)
  // how far an in-flow block ::before pushes the element's own text down (stage px)
  const beforeShift = (el: Element): number => {
    const p = pseudoOf(el, '::before', win)
    if (!p || !isBlockish(p)) return 0
    return Math.round(((px(p.cs.height) || 0) + (px(p.cs.marginTop) || 0) + (px(p.cs.marginBottom) || 0)) * sy)
  }
  // The pseudo's own paint: its box (background / border) as a rect and, for a positioned text pseudo that is not the item's bullet, its text.
  const paintPseudo = (el: Element, which: '::before' | '::after', cs: CSSStyleDeclaration, b: Box, opacity: number, backdrop: string): void => {
    const p = pseudoOf(el, which, win)
    if (!p) return
    if (which === '::before' && pseudoBullet(el, cs, win, sx, opacity, backdrop)) return // carried as the item's native bullet
    const pOpacity = opacity * (parseFloat(p.cs.opacity) || 1)
    const fontPx = px(p.cs.fontSize) || 16
    const hasText = !!p.text.trim()
    const box = p.positioned
      ? pseudoRect(el, p, hasText ? { w: Math.ceil([...p.text].reduce((n, ch) => n + fontPx * (/[\u2000-\u2BFF]/.test(ch) ? 1.1 : 0.62), 0)), h: Math.ceil(fontPx * 1.25) } : undefined)
      : isBlockish(p)
        ? staticRect(el, p, which, cs, b)
        : null
    if (!box) return
    const bgParsed = parseColor(p.cs.backgroundColor)
    const bg = bgParsed ? fadeHex(flattenColor(bgParsed, backdrop)!, pOpacity, backdrop) : null
    const borders = bordersOf(p.cs)
    const uniform = uniformBorder(borders)
    const paintOf = (c: ParsedColor): string => fadeHex(flattenColor(c, backdrop)!, pOpacity, backdrop)
    const anyBorder = SIDES.some((s) => borders[s].color)
    if (bg || anyBorder) {
      if (bg || uniform) ops.push({
        type: 'rect',
        ...box,
        fill: bg,
        radius: Math.round((px(p.cs.borderTopLeftRadius) || 0) * sx),
        line: uniform ? { color: paintOf(uniform.color!), width: Math.max(0.5, uniform.width * sx) } : null,
      })
      if (!uniform) for (const r of sideRects(borders, box, sx, sy, paintOf)) ops.push({ type: 'rect', ...r, radius: 0, line: null })
    }
    if (hasText && p.positioned) {
      const color = fadeHex(flattenColor(parseColor(p.cs.color), backdrop) || '000000', pOpacity, backdrop)
      ops.push({
        type: 'text',
        ...box,
        runs: [{
          text: applyTransform(p.text, p.cs.textTransform),
          font: resolveFont(p.cs.fontFamily, fontMode),
          size: Math.round(fontPx * PX_TO_PT * 10) / 10,
          color,
          bold: weightToBold(p.cs.fontWeight),
          italic: p.cs.fontStyle === 'italic',
          tracking: 0,
        }],
        align: 'center',
        valign: 'middle',
        lineHeight: 1.15,
      })
    }
  }
  // a static text pseudo reads inline with its element's text: a run before / after it
  const pseudoRun = (el: Element, which: '::before' | '::after', backdrop: string, opacity: number): Run | null => {
    const p = pseudoOf(el, which, win)
    if (!p || p.positioned || isBlockish(p) || !p.text) return null
    return {
      text: applyTransform(p.text, p.cs.textTransform),
      font: resolveFont(p.cs.fontFamily, fontMode),
      size: Math.round((px(p.cs.fontSize) || 16) * PX_TO_PT * 10) / 10,
      color: fadeHex(parseColor(p.cs.color)?.hex || '000000', opacity, backdrop),
      bold: weightToBold(p.cs.fontWeight),
      italic: p.cs.fontStyle === 'italic',
      tracking: p.cs.letterSpacing && p.cs.letterSpacing !== 'normal' ? Math.round((px(p.cs.letterSpacing) || 0) * PX_TO_PT * 10) / 10 : 0,
    }
  }

  // A list item whose own text lives in an inline child (<li><strong>Title</strong><ul>…): its marker goes to the first text op below it.
  let pendingMarker: { bullet: Bullet; inside: boolean } | undefined
  const visit = (el: Element, backdrop: string, inheritedOpacity = 1): void => {
    visitEl(el, backdrop, inheritedOpacity)
    // ::after paints over the element's text and children (it is the last thing in its box)
    const cs = win.getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return
    const b = box(el)
    if (b.w <= 0 || b.h <= 0 || el.tagName === 'IMG' || el.tagName === 'svg') return
    const o = inheritedOpacity * (Number.isFinite(parseFloat(cs.opacity)) ? parseFloat(cs.opacity) : 1)
    const bgA = parseColor(cs.backgroundColor)
    const own = bgA && bgA.a >= 0.999 && o >= 0.999 ? flattenColor(bgA, backdrop) : null
    paintPseudo(el, '::after', cs, b, o, own || backdrop)
  }
  const visitEl = (el: Element, backdrop: string, inheritedOpacity = 1): void => {
    const cs = win.getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return
    const b = box(el)
    if (b.w <= 0 || b.h <= 0) return
    // CSS `opacity` compounds down the tree (a 50% parent halves its children).
    // We carry the cumulative factor and BAKE it into exported colors, since the
    // .pptx can't reliably render per-shape alpha (mirrors the fill-flatten path).
    const elOpacity = (() => {
      const o = parseFloat(cs.opacity)
      return Number.isFinite(o) ? o : 1
    })()
    const opacity = inheritedOpacity * elOpacity

    // Table ROW with same-fill cells → emit ONE rect spanning the row, so a
    // rounded header reads as a single rounded block (pptxgenjs roundRect can't
    // do per-corner radius, and per-<th> rects would round every cell's 4
    // corners). We paint the row bg here, then let the cells' TEXT render (their
    // own bg is skipped via `paintedRowCells`). Radius comes from the corner
    // cells' own border-radius — the DS decides it, we don't.
    if (el.tagName === 'TR') {
      const cells = [...el.children].filter((c) => c.tagName === 'TH' || c.tagName === 'TD')
      const fills = cells.map((c) => parseColor(win.getComputedStyle(c).backgroundColor)?.hex || null)
      const uniqueFill = fills.find(Boolean)
      const allSame = uniqueFill && fills.every((f) => f === uniqueFill)
      if (allSame && cells.length) {
        // max corner radius among the cells (the DS rounds the outer cells)
        const radii = cells.map((c) => parseFloat(win.getComputedStyle(c).borderTopLeftRadius) || parseFloat(win.getComputedStyle(c).borderTopRightRadius) || 0)
        const radius = Math.max(...radii, 0)
        const rowFill = fadeHex(flattenColor(parseColor(win.getComputedStyle(cells[0]!).backgroundColor), backdrop), opacity, backdrop)
        ops.push({ type: 'rect', ...b, fill: rowFill, radius: Math.round(radius * sx), line: null })
        for (const c of cells) paintedRowCells.add(c) // their own bg already painted
        for (const child of el.children) visit(child, rowFill || backdrop, opacity)
        return
      }
    }

    // 1) background / border → rect (roundRect when border-radius). Translucent
    // fills are FLATTENED against the current backdrop so a white-6% card reads
    // as the subtle dark panel it is on screen — not solid white.
    const bgParsed = paintedRowCells.has(el) ? null : parseColor(cs.backgroundColor)
    const bgFlat = bgParsed ? flattenColor(bgParsed, backdrop) : null
    // bake the element's cumulative CSS opacity into the fill/border color too
    const bg = bgFlat ? fadeHex(bgFlat, opacity, backdrop) : null
    const borders = bordersOf(cs)
    const uniform = uniformBorder(borders)
    const paintOf = (c: ParsedColor): string => fadeHex(flattenColor(c, backdrop)!, opacity, backdrop)
    const anyBorder = SIDES.some((s) => borders[s].color)
    if (bg || anyBorder) {
      const radius = parseFloat(cs.borderTopLeftRadius) || 0
      if (bg || uniform) ops.push({
        type: 'rect',
        ...b,
        fill: bg || null,
        radius: Math.round(radius * sx),
        line: uniform ? { color: paintOf(uniform.color!), width: Math.max(0.5, uniform.width * sx) } : null,
      })
      if (!uniform) for (const r of sideRects(borders, b, sx, sy, paintOf)) ops.push({ type: 'rect', ...r, radius: 0, line: null })
    }
    // an opaque bg becomes the backdrop for descendants (translucent children
    // composite over IT, not the slide bg). Use the FADED bg so a child's text
    // composites over what the panel actually looks like.
    const childBackdrop = bg && bgParsed!.a >= 0.999 && opacity >= 0.999 ? bg : backdrop
    // ::before sits on the element's own background, under its text and children
    if (el.tagName !== 'IMG' && el.tagName !== 'svg') paintPseudo(el, '::before', cs, b, opacity, childBackdrop)

    // a chart figure → ONE image op, its PNG made later by settleChartOps (see the CH6 block above). Without `onChart` the figure falls through to the generic svg path.
    if (onChart?.(el, box, opacity, childBackdrop, ops)) return

    // 2) <img> → image (only real embedded data; DS asset URLs resolve at
    // render — captured as their src when it's a data URI)
    if (el.tagName === 'IMG') {
      const img = el as HTMLImageElement
      const src = img.currentSrc || img.src || ''
      // Match the preview's object-fit so the .pptx doesn't stretch the image.
      // For `contain` we compute the LETTERBOXED rect here (from the image's
      // natural aspect + the element box) and emit those exact coords — a plain
      // draw the server can't get wrong. pptxgenjs's own `sizing:contain` proved
      // unreliable (stretched anyway), so we don't lean on it. `cover` still uses
      // server-side sizing (it must crop); `fill`/`none` keep the stretch-to-box.
      const objFit = cs.objectFit
      const nw = img.naturalWidth || 0
      const nh = img.naturalHeight || 0
      let rect: Box = b
      let fit: 'cover' | undefined
      if (objFit === 'contain' && nw > 0 && nh > 0 && b.w > 0 && b.h > 0) {
        const na = nw / nh
        const ba = b.w / b.h
        const dw = na > ba ? b.w : Math.round(b.h * na)
        const dh = na > ba ? Math.round(b.w / na) : b.h
        rect = { x: b.x + Math.round((b.w - dw) / 2), y: b.y + Math.round((b.h - dh) / 2), w: dw, h: dh }
      } else if (objFit === 'cover') {
        fit = 'cover'
      }
      // images keep real alpha in the .pptx (pptxgenjs `transparency` is a 0..100
      // percentage), so a faded logo/photo exports faded rather than baked
      if (src.startsWith('data:image')) ops.push({ type: 'image', ...rect, dataUrl: src, ...(fit ? { fit } : {}), ...(opacity < 0.999 ? { transparency: Math.round((1 - opacity) * 100) } : {}) })
      return
    }
    // inline SVG (charts/icons) → serialize to a data URI, drawn as one image.
    // CRITICAL: the SVG uses var(--accent)/var(--primary) tokens that resolve
    // via the document ':root'. Serialized standalone, those vars are undefined
    // and the shapes render BLACK. So we bake each element's COMPUTED fill/
    // stroke (concrete rgb) onto a clone before serializing. Also stamp explicit
    // width/height so the standalone SVG has intrinsic size.
    if (el.tagName === 'svg') {
      try {
        const dataUrl = serializeSvgWithComputedColors(el as SVGSVGElement, win, b.w, b.h)
        if (dataUrl) ops.push({ type: 'image', ...b, dataUrl, ...(opacity < 0.999 ? { transparency: Math.round((1 - opacity) * 100) } : {}) })
      } catch {
        /* unserializable — skip */
      }
      return
    }

    // 3) text leaf → text op; else recurse into children
    if (isTextLeaf(el, win)) {
      const runs = buildRuns(el, win, fontMode)
      const preRun = pseudoRun(el, '::before', backdrop, opacity)
      const postRun = pseudoRun(el, '::after', backdrop, opacity)
      if (preRun && runs.length) runs.unshift(preRun)
      if (postRun && runs.length) runs.push(postRun)
      const shift = beforeShift(el)
      // bake cumulative opacity into each run's color (text has no reliable
      // per-run alpha in the .pptx) so a faded caption exports faded
      if (opacity < 0.999) for (const r of runs) r.color = fadeHex(r.color, opacity, backdrop)
      if (runs.length) {
        // inset the text box by the element's padding, so a table cell's text
        // sits with the same breathing room it has on screen (14–16px pads).
        const pl = (parseFloat(cs.paddingLeft) || 0) * sx
        const pr = (parseFloat(cs.paddingRight) || 0) * sx
        const pt = (parseFloat(cs.paddingTop) || 0) * sy
        const pb = (parseFloat(cs.paddingBottom) || 0) * sy
        // vertical centering matches CSS line-box centering in cells/kickers
        const valign = /middle|center/.test(cs.display) || cs.display === 'flex' || cs.alignItems === 'center' ? 'middle' : 'top'
        const own = listBullet(el, cs, win, sx, opacity, backdrop) || pseudoBullet(el, cs, win, sx, opacity, backdrop)
        const carried = !own && cs.display !== 'list-item' ? pendingMarker : undefined
        if (cs.display === 'list-item') pendingMarker = undefined // an item that has its own text (or its own marker) ends the carry
        if (carried) pendingMarker = undefined
        // an inline element carrying its item's marker is measured tight to the browser's text: pad it like the mixed path (PowerPoint's Arial is a touch wider) up to the item's right edge
        const tight = Math.max(Math.round(b.w - pl - pr), 8)
        const itemRight = carried && el.parentElement ? Math.round((el.parentElement.getBoundingClientRect().right - rootRect.left) * sx) : 0
        const leafX = Math.round(b.x + pl)
        const g = withBulletGutter(
          { x: leafX, w: carried ? Math.max(Math.min(Math.round(tight * 1.12 + 6), itemRight - leafX), tight) : tight },
          own || carried?.bullet,
          (own ? cs.listStylePosition : carried?.inside ? 'inside' : '') === 'inside',
        )
        ops.push({
          type: 'text',
          x: g.x,
          y: Math.round(b.y + pt) + shift,
          w: g.w,
          h: Math.max(Math.round(b.h - pt - pb) - shift, 8),
          ...(g.bullet ? { bullet: g.bullet } : {}),
          runs,
          align: cs.textAlign === 'center' ? 'center' : cs.textAlign === 'right' || cs.textAlign === 'end' ? 'right' : 'left',
          valign,
          lineHeight: cs.lineHeight && cs.lineHeight !== 'normal' ? parseFloat(cs.lineHeight) / parseFloat(cs.fontSize) : 1.15,
        })
      }
      return
    }
    // Mixed container (not a text leaf): recurse into element children AND emit
    // any DIRECT non-empty text nodes as their own text ops. Without this, a
    // flex row like `<div><svg/> texto</div>` drops "texto" (the icon makes the
    // div a non-leaf, and el.children skips text nodes). We measure the exact
    // text box with a Range so it's positioned right next to the icon.
    // a list item that also holds a nested list keeps its marker on its own first text
    let itemBullet = listBullet(el, cs, win, sx, opacity, backdrop) || pseudoBullet(el, cs, win, sx, opacity, backdrop)
    for (const node of el.childNodes) {
      if (node.nodeType !== 3) continue
      if (!node.textContent!.trim()) continue
      try {
        const range = win.document.createRange()
        range.selectNode(node)
        const r = range.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) continue
        // Style comes from the CONTAINER's own computed style — the text node
        // inherits it. (Do NOT reuse buildRuns(el)'s first run: that walks the
        // whole element and its first run may be a sibling icon's color, which
        // made the banner text render orange.)
        const style = {
          font: resolveFont(cs.fontFamily, fontMode),
          size: Math.round(parseFloat(cs.fontSize) * PX_TO_PT * 10) / 10,
          color: fadeHex(parseColor(cs.color)?.hex || '000000', opacity, backdrop),
          bold: weightToBold(cs.fontWeight),
          italic: cs.fontStyle === 'italic',
          tracking: cs.letterSpacing && cs.letterSpacing !== 'normal' ? Math.round(parseFloat(cs.letterSpacing) * PX_TO_PT * 10) / 10 : 0,
        }
        // The Range hugs the text tightly at the DM-Sans measurement; Arial in
        // the .pptx is a touch wider and would wrap. Pad the width (and clamp to
        // the parent's inner width so it never overflows the slide) to keep it
        // on one line, matching the on-screen single-line banner.
        const parentR = el.getBoundingClientRect()
        const maxRight = (parentR.right - rootRect.left) * sx
        const x = Math.round((r.left - rootRect.left) * sx)
        const w = Math.max(Math.min(Math.round(r.width * sx * 1.12 + 6), Math.round(maxRight - x)), 8)
        const g = withBulletGutter({ x, w }, itemBullet, cs.listStylePosition === 'inside')
        itemBullet = undefined
        ops.push({
          type: 'text',
          x: g.x,
          y: Math.round((r.top - rootRect.top) * sy),
          w: g.w,
          h: Math.max(Math.round(r.height * sy), 8),
          ...(g.bullet ? { bullet: g.bullet } : {}),
          runs: [{ ...style, text: applyTransform(node.textContent!.replace(/\s+/g, ' '), cs.textTransform) }],
          align: cs.textAlign === 'center' ? 'center' : cs.textAlign === 'right' || cs.textAlign === 'end' ? 'right' : 'left',
          valign: 'middle',
          lineHeight: 1.15,
        })
      } catch {
        /* range unsupported — skip */
      }
    }
    if (itemBullet) pendingMarker = { bullet: itemBullet, inside: cs.listStylePosition === 'inside' }
    for (const child of el.children) visit(child, childBackdrop, opacity)
    if (itemBullet) pendingMarker = undefined // never leaks past its own item
  }

  // start from the slide root's children (the root itself is the full-bleed bg,
  // handled as its own rect if colored). The root bg is the initial backdrop
  // that translucent descendants composite over.
  const rootBg = resolveSlideBackground(slideRoot, win)
  ops.push({ type: 'rect', x: 0, y: 0, w: STAGE_W, h: STAGE_H, fill: rootBg, radius: 0, line: null })
  for (const child of slideRoot.children) visit(child, rootBg)
  return ops
}

// Extract ops for every slide iframe in order. `frames` = array of iframe
// elements (the Studio's rail/stage frames render the exact slides).
export function extractDeckOps(frames: Iterable<HTMLIFrameElement>): SlideOps[] {
  const slides: SlideOps[] = []
  for (const frame of frames) {
    try {
      const doc = frame.contentDocument
      const win = frame.contentWindow
      if (!doc || !win) continue
      const root = doc.querySelector('section') || doc.body
      slides.push({ w: STAGE_W, h: STAGE_H, ops: extractSlideOps(root, win as Win) })
    } catch {
      slides.push({ w: STAGE_W, h: STAGE_H, ops: [] }) // cross-origin/blank — skip
    }
  }
  return slides
}

// Renders each slide full-size (1280×720) in a hidden iframe, waits for load +
// webfonts, and extracts native paint-ops. Returns [{w,h,ops}] for the server.
// `template` is the deck's DS template: buildSlideDocument writes its tokens and
// resolves its assets (a referenced icon/illustration/logo exports as a native
// picture; an unresolved id collapses via DECK_ASSET_FALLBACK_CSS instead of 404ing),
// so brand vars and art resolve exactly as on screen.
export async function extractOpsFromSlides(
  slidesHtml: string[] | null | undefined,
  template: SlideDocTemplate | null | undefined,
  { fontMode = 'universal', chartResolver = null, docVersion = 1 }: { fontMode?: string; chartResolver?: ChartResolver | null; docVersion?: SlideDocVersion } = {},
): Promise<SlideOps[]> {
  const tokenStyle = buildDeckTokenStyle(template) // the chart session themes its figures with the same tokens
  const out: SlideOps[] = []
  for (const html of slidesHtml || []) {
    // chart placeholders are drawn first (makeDeckChartResolver, the template's theme): the export frame then holds the same SVG the preview shows
    const charted = chartResolver ? chartResolver(html) : html
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-same-origin')
    frame.style.cssText = `position:fixed;left:-99999px;top:0;width:${STAGE_W}px;height:${STAGE_H}px;border:0;visibility:hidden;`
    document.body.appendChild(frame)
    try {
      await new Promise((resolve) => {
        frame.onload = resolve
        frame.srcdoc = buildSlideDocument(charted, template, { version: docVersion, mode: 'export' })
      })
      const doc = frame.contentDocument!
      const win = frame.contentWindow as Win
      // let webfonts settle so geometry matches the on-screen render
      try {
        if (doc.fonts?.ready) await doc.fonts.ready
      } catch {
        /* fonts API unavailable — proceed */
      }
      // wait for images to decode so naturalWidth/Height is known — the image op
      // needs the natural aspect to compute the object-fit:contain letterbox
      // (otherwise it falls back to stretching the image to the element box).
      try {
        const imgs = [...doc.images].filter((im) => !im.complete)
        if (imgs.length) {
          await Promise.race([
            Promise.all(imgs.map((im) => new Promise((r) => { im.addEventListener('load', r, { once: true }); im.addEventListener('error', r, { once: true }) }))),
            new Promise((r) => setTimeout(r, 3000)), // never hang the export on a broken asset
          ])
        }
      } catch {
        /* proceed on any decode error */
      }
      await new Promise((r) => win.requestAnimationFrame(() => win.requestAnimationFrame(r)))
      const root = doc.querySelector('section') || doc.body
      const onChart = chartResolver?.session?.(win, tokenStyle)
      const ops = extractSlideOps(root, win, { fontMode, onChart })
      await onChart?.settle()
      out.push({ w: STAGE_W, h: STAGE_H, ops })
    } catch {
      out.push({ w: STAGE_W, h: STAGE_H, ops: [] })
    } finally {
      frame.remove()
    }
  }
  return out
}
