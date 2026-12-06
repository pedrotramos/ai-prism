// Pure-HTML deck engine — design-system ASSET resolution.
//
// The model composes flowing HTML/CSS against the DS's color/font tokens (see
// buildDeckTokenStyle). Colors and fonts resolve via CSS custom properties, but
// raster/vector ASSETS — the brand's real product icons, decorative
// illustrations/motifs, and the logo lockup — can't ride a CSS var. So the
// model references them SYMBOLICALLY: `<img data-ds-asset-id="illustration_ds_3">`
// (or `data-ds-logo`). The stored slide HTML keeps only the id, so it stays
// small and re-themeable (swap the DS → the same slide picks up the new brand's
// assets). At paint time we resolve each id to the DS's real inlined data URI.
//
// This closes the gap that made the model INVENT motifs/icons: previously the
// HTML engine had no channel to the DS's real assets, so the model drew its own
// SVGs. Now it names a real asset id and we substitute the real art. The same
// resolver runs in every render surface — preview frame, live editor, and the
// off-screen export frame — so what the user sees is what exports to .pptx
// (domToSlideOps already turns a resolved `<img data:…>` into a native picture).

// Build id → dataUrl map from a template's iconAssets (+ the logo lockups).
// Any asset kind is resolvable (icon / illustration / image / background /
// lockup); the model is steered per-kind in the prompt, but resolution is
// permissive so a valid id never renders blank.
import { pickLogoMark, legacyLogosFromMarks } from './logoMarks.ts'
import type { LogoMark } from './logoMarks.ts'

/** The slice of a DS template the asset resolver reads. */
interface DeckAssetTemplate {
  iconAssets?: { id?: string | number; dataUrl?: unknown }[] | null
  logoDataUrl?: string | null
  logoLightDataUrl?: string | null
  logoMarks?: LogoMark[] | null
  backgroundColor?: string | null
  primaryColor?: string | null
  secondaryColor?: string | null
  accentColor?: string | null
  palette?: { varName?: string; value?: unknown }[] | null
}

// Side entries of the asset map (`<prefix><variant>:<id>` -> data URL) so `data-ds-logo` can choose among the marked
// logos by variant without changing the id -> url shape of the map.
const LOGO_VARIANT_KEY = '__logo_variant__:'
// Side entry: the template background, the fallback surface the logo variant is picked against.
const LOGO_BG_KEY = '__logo_bg__'
// Side entries: the DS color tokens (`--primary`, palette vars, ...) a slide background may reference.
const TOKEN_KEY = '__token__:'
// A color value -> '#RRGGBB': hex (3/6 digits), rgb(), or var(--token[, fallback]) resolved through the template tokens
// (the same map buildDeckTokenStyle declares). Anything else (named colors, calc, ...) -> null.
function colorToHex(value: string, tokens: Map<string, string>, depth = 0): string | null {
  const v = value.trim()
  if (depth > 4) return null
  let m = /^#([0-9a-f]{6}|[0-9a-f]{3})\b/i.exec(v)
  if (m) {
    const h = m[1]!
    return `#${h.length === 3 ? h.replace(/./g, (c) => c + c) : h}`
  }
  m = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/i.exec(v)
  if (m) return `#${[m[1], m[2], m[3]].map((n) => Math.min(255, Number(n)).toString(16).padStart(2, '0')).join('')}`
  m = /^var\(\s*(--[\w-]+)\s*(?:,(.*))?\)/i.exec(v)
  if (m) {
    const tokenValue = tokens.get(m[1]!)
    return (tokenValue && colorToHex(tokenValue, tokens, depth + 1)) || (m[2] ? colorToHex(m[2], tokens, depth + 1) : null)
  }
  return null
}

// A slide's own background: the first `background[-color]` of its root element's inline style. Literal colors, template
// tokens (var(--primary)) and gradients (first stop) resolve; anything else is "unknown" and the caller falls back.
function slideBackgroundHex(html: string, tokens: Map<string, string>): string | null {
  const root = /<(?:section|body|div)\b[^>]*\bstyle=(["'])((?:(?!\1)[^])*)\1/i.exec(html)
  const decl = root && /background(?:-color|-image)?\s*:\s*([^;]+)/i.exec(root[2]!)
  if (!decl) return null
  let value = decl[1]!.trim()
  const grad = /^(?:repeating-)?(?:linear|radial|conic)-gradient\((.*)\)\s*$/is.exec(value)
  if (grad) {
    // first color stop: skip a leading direction ("to right", "135deg", "circle at ...")
    const stops = grad[1]!.match(/#[0-9a-f]{3,6}\b|rgba?\([^)]*\)|var\([^)]*\)/gi)
    value = stops?.[0] || ''
  }
  return value ? colorToHex(value, tokens) : null
}

export function buildDeckAssetMap(template: DeckAssetTemplate | null | undefined): Map<string, string> {
  const map = new Map<string, string>()
  if (!template) return map
  for (const a of template.iconAssets || []) {
    if (a?.id && typeof a.dataUrl === 'string' && a.dataUrl) map.set(String(a.id), a.dataUrl)
  }
  // Logos the admin marked among the uploaded assets (variant per logo); `data-ds-logo` picks one by slide background.
  // Without marks (never curated) the importer's guess keeps the legacy ids `logo` / `logo-light`.
  if (Array.isArray(template.logoMarks)) {
    for (const m of template.logoMarks) {
      if (!m?.id || !m.dataUrl) continue
      map.set(m.id, m.dataUrl)
      map.set(`${LOGO_VARIANT_KEY}${m.variant}:${m.id}`, m.dataUrl)
    }
    if (template.backgroundColor) map.set(LOGO_BG_KEY, template.backgroundColor)
    // same declaration order as buildDeckTokenStyle: palette tokens first, then the raw brand colors
    for (const t of template.palette || []) if (t?.varName && typeof t.value === 'string') map.set(TOKEN_KEY + t.varName, t.value)
    const raw: [string, string | null | undefined][] = [['--primary', template.primaryColor], ['--secondary', template.secondaryColor], ['--accent', template.accentColor], ['--background', template.backgroundColor]]
    for (const [k, v] of raw) if (v) map.set(TOKEN_KEY + k, v)
    // slides stored before the marks reference the legacy ids: keep them resolving, now to the marked art
    const legacy = legacyLogosFromMarks(template.logoMarks)
    if (legacy.logoDataUrl) map.set('logo', legacy.logoDataUrl)
    if (legacy.logoLightDataUrl) map.set('logo-light', legacy.logoLightDataUrl)
    return map
  }
  if (template.logoDataUrl) map.set('logo', template.logoDataUrl)
  if (template.logoLightDataUrl) map.set('logo-light', template.logoLightDataUrl)
  return map
}

// Replace `data-ds-asset-id="ID"` / `data-ds-logo` on <img> tags with a real
// `src="<dataUrl>"`. Operates on the raw HTML string before it's written into a
// srcDoc — no DOM needed, so it works identically in every caller. An id with no
// matching asset (model hallucinated one, or the DS lacks it) has its src left
// empty and gets `data-ds-missing` stamped so a broken-image box never shows:
// CSS in the frame hides those. Idempotent and safe on HTML with no placeholders.
//
// `keepMarker` (editor only): keep the `data-ds-asset-id`/`data-ds-logo`
// attribute alongside the resolved src, so the editable DOM can be serialized
// back to the SYMBOLIC id (see stripResolvedDeckAssets) instead of baking the
// data URI into stored HTML. Preview/export drop the marker (throwaway render).
// `bgHex`: the slide background to pick the logo variant against when the HTML declares none (the template background).
export function resolveDeckAssets(html: string | null | undefined, assetMap: Map<string, string> | null | undefined, { keepMarker = false, bgHex = null }: { keepMarker?: boolean; bgHex?: string | null } = {}): string {
  if (typeof html !== 'string' || !html) return html || ''
  const noAssets = !assetMap || assetMap.size === 0
  // resolve data-ds-asset-id="ID"
  let out = html.replace(/<img\b([^>]*?)\bdata-ds-asset-id=(["'])((?:(?!\2)[^>])*)\2([^>]*?)>/gi, (_m: string, pre: string, _q: string, id: string, post: string) => {
    const marker = keepMarker ? ` data-ds-asset-id="${id.replace(/"/g, '&quot;')}"` : ''
    const url = noAssets ? undefined : assetMap.get(String(id).trim())
    return buildResolvedImg(pre + post, url, marker)
  })
  // resolve the logo shorthand data-ds-logo (no value)
  out = out.replace(/<img\b([^>]*?)\bdata-ds-logo(?:=(?:"[^"]*"|'[^']*'))?([^>]*?)>/gi, (_m: string, pre: string, post: string) => {
    const marker = keepMarker ? ' data-ds-logo' : ''
    const url = noAssets ? undefined : pickLogoUrl(assetMap, slideBackgroundHex(html, tokenMap(assetMap)) || bgHex || assetMap.get(LOGO_BG_KEY) || null)
    return buildResolvedImg(pre + post, url, marker)
  })
  return out
}

function tokenMap(assetMap: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>()
  for (const [k, v] of assetMap) if (k.startsWith(TOKEN_KEY)) out.set(k.slice(TOKEN_KEY.length), v)
  return out
}

// The marked logo variant that contrasts with the background; else the legacy ids.
function pickLogoUrl(assetMap: Map<string, string>, bgHex: string | null): string | undefined {
  const marks: LogoMark[] = []
  for (const [key, dataUrl] of assetMap) {
    if (!key.startsWith(LOGO_VARIANT_KEY)) continue
    const rest = key.slice(LOGO_VARIANT_KEY.length)
    const i = rest.indexOf(':')
    marks.push({ id: rest.slice(i + 1), variant: rest.slice(0, i) as LogoMark['variant'], label: '', dataUrl })
  }
  return marks.length ? pickLogoMark(marks, bgHex)?.dataUrl : assetMap.get('logo') || assetMap.get('logo-light')
}

// Rebuild an <img> tag with the resolved src (dropping any model-written src so
// a placeholder src can't win), or mark it missing when the id didn't resolve.
function buildResolvedImg(attrs: string, url: string | undefined, marker = ''): string {
  const cleaned = attrs.replace(/\bsrc=(?:"[^"]*"|'[^']*')/i, '').replace(/\bdata-ds-missing(?:=(?:"[^"]*"|'[^']*'))?/i, '').trim()
  if (url) return `<img ${cleaned}${marker} src="${url}">`
  return `<img ${cleaned}${marker} data-ds-missing="1" src="">`
}

// Inverse of resolveDeckAssets({keepMarker:true}): strip the baked-in `src` (and
// the `data-ds-missing` flag) off any <img> that still carries a `data-ds-asset-id`
// / `data-ds-logo` marker, so serialized editor HTML stores the symbolic id, not
// a multi-hundred-KB data URI. Runs inside the editor iframe on a cloned node.
export function stripResolvedDeckAssets(root: ParentNode | null | undefined): void {
  if (!root || !root.querySelectorAll) return
  root.querySelectorAll('img[data-ds-asset-id],img[data-ds-logo]').forEach((img: Element) => {
    img.removeAttribute('src')
    img.removeAttribute('data-ds-missing')
  })
}

// CSS injected into every deck frame so an unresolved asset placeholder collapses
// silently (no broken-image glyph) instead of showing a browser error box.
export const DECK_ASSET_FALLBACK_CSS = 'img[data-ds-missing]{display:none!important}'

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Chart placeholders (design-charts §R.5, CH5). The model writes `<figure class="prism-chart" data-prism-chart='{spec v2}' data-size="full|half|third">`; the
// stored slide keeps ONLY that attribute (server/deckCharts.ts canonicalizes it on save). At paint time `resolveDeckCharts` draws the spec with the TEMPLATE's
// theme and puts the SVG inside the figure, marked `data-prism-chart-svg` so the editor can take it out again (`stripResolvedDeckCharts`) and the stored HTML
// never carries a drawing. Pure and string-based like the asset resolver: no DOM, so it runs in the preview, the editor, the export frame and in Node.
// The renderer is INJECTED: the client loads ECharts lazily, so this module never imports it.
// ---------------------------------------------------------------------------------------------------------------------------------------------
import { validateChartSpec } from './chartSpecValidate.ts'
import { fatalTableHtml } from './chartTable.ts'
import type { ChartSpec } from './chartSpec.ts'
import type { ChartTheme } from './chart/theme.ts'
import type { ChartStrings } from './chart/describe.ts'
import type { CompileContext } from './chart/compileECharts.ts'
import { describeChart } from './chart/describe.ts'

/** The size of a figure on the 1280x720 slide, by its `data-size` (judgment: the design note's table). */
export const DECK_CHART_SIZES = { full: { w: 1120, h: 520 }, half: { w: 540, h: 420 }, third: { w: 350, h: 300 } } as const
type DeckChartSize = keyof typeof DECK_CHART_SIZES

export const CHART_ATTR = 'data-prism-chart'
export const CHART_SVG_ATTR = 'data-prism-chart-svg'
const CHART_TAGS = new Set(['figure', 'div'])
const RAW_TEXT = new Set(['style', 'script', 'textarea', 'title'])

interface Tok {
  name: string
  closing: boolean
  selfClose: boolean
  start: number
  end: number
  attrs: string
}

/** The tags of `html` in order. Comments and the content of raw-text elements are skipped; a quoted `>` does not end a tag. Linear. */
function scanTags(html: string): Tok[] {
  const out: Tok[] = []
  const n = html.length
  let i = 0
  while (i < n) {
    i = html.indexOf('<', i)
    if (i < 0) break
    if (html.startsWith('<!--', i)) {
      const j = html.indexOf('-->', i + 4)
      i = j < 0 ? n : j + 3
      continue
    }
    const closing = html[i + 1] === '/'
    const nameStart = i + (closing ? 2 : 1)
    const m = /^[A-Za-z][\w:-]*/.exec(html.slice(nameStart, nameStart + 64))
    if (!m) {
      i++
      continue
    }
    let j = nameStart + m[0].length
    let quote = ''
    for (; j < n; j++) {
      const c = html[j]
      if (quote) {
        if (c === quote) quote = ''
      } else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
    }
    if (j >= n) break // an unterminated tag: nothing after it is a tag we can trust
    const name = m[0].toLowerCase()
    let attrs = html.slice(nameStart + m[0].length, j)
    const selfClose = attrs.endsWith('/')
    if (selfClose) attrs = attrs.slice(0, -1)
    out.push({ name, closing, selfClose, start: i, end: j + 1, attrs })
    i = j + 1
    if (!closing && !selfClose && RAW_TEXT.has(name)) {
      const k = html.toLowerCase().indexOf(`</${name}`, i)
      i = k < 0 ? n : k
    }
  }
  return out
}

const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
const ENTITY: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ' }
const decodeEntities = (s: string): string =>
  s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,6}));/gi, (m, hx, dec, nm) => {
    if (nm) return ENTITY[String(nm).toLowerCase()] ?? m
    const cp = hx ? parseInt(hx, 16) : parseInt(dec, 10)
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m
  })

function attrValue(attrs: string, name: string): string | null {
  ATTR_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ATTR_RE.exec(attrs))) {
    if ((m[1] as string).toLowerCase() === name) return decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return null
}

/** A spec as the text of a SINGLE-quoted attribute: JSON with `&` and `'` escaped (the least inflation: JSON is full of double quotes). */
export function encodeChartAttr(spec: unknown): string {
  return JSON.stringify(spec).replace(/&/g, '&amp;').replace(/'/g, '&#39;')
}

export interface ChartFigure {
  tag: string
  /** `html.slice(start, end)` is the whole element, open tag to close tag */
  start: number
  end: number
  /** the open tag, and the content between it and the close tag */
  openEnd: number
  closeStart: number
  /** the decoded attribute text (JSON, unparsed), null when the attribute has no value */
  spec: string | null
}

/** The chart placeholders of a slide, outermost only, in document order. Placeholders inside a comment or a <style> are not placeholders. */
export function findChartFigures(html: string | null | undefined): ChartFigure[] {
  if (typeof html !== 'string' || !html.includes(CHART_ATTR)) return []
  const toks = scanTags(html)
  const out: ChartFigure[] = []
  let covered = 0
  for (let t = 0; t < toks.length; t++) {
    const k = toks[t] as Tok
    if (k.closing || k.start < covered || !CHART_TAGS.has(k.name)) continue
    const spec = attrValue(k.attrs, CHART_ATTR)
    if (spec === null && !new RegExp(`(?:^|\\s)${CHART_ATTR}(?:\\s|=|$)`, 'i').test(k.attrs)) continue
    let depth = 1
    let close: Tok | null = null
    if (!k.selfClose) {
      for (let u = t + 1; u < toks.length; u++) {
        const c = toks[u] as Tok
        if (c.name !== k.name) continue
        depth += c.closing ? -1 : c.selfClose ? 0 : 1
        if (depth === 0) {
          close = c
          break
        }
      }
    }
    // an element that never closes is not trusted as a figure: it would swallow the rest of the slide
    if (!k.selfClose && !close) continue
    const end = close ? close.end : k.end
    out.push({ tag: k.name, start: k.start, end, openEnd: k.end, closeStart: close ? close.start : k.end, spec })
    covered = end
  }
  return out
}

/** The open tag of a figure with its `data-prism-chart` attribute set to the canonical single-quoted form of `spec`. */
export function withChartAttr(openTag: string, spec: unknown): string {
  const value = `${CHART_ATTR}='${encodeChartAttr(spec)}'`
  const re = new RegExp(`${CHART_ATTR}(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>\`]+))?`, 'i')
  return re.test(openTag) ? openTag.replace(re, () => value) : openTag.replace(/\/?>$/, (e) => ` ${value}${e}`)
}

/** `inner` without the drawings a renderer put there (every `svg[data-prism-chart-svg]`, nested svg included). */
export function withoutChartSvg(inner: string): string {
  if (!inner.includes(CHART_SVG_ATTR)) return inner
  const toks = scanTags(inner)
  let out = ''
  let cursor = 0
  for (let t = 0; t < toks.length; t++) {
    const k = toks[t] as Tok
    if (k.closing || k.name !== 'svg' || k.start < cursor || attrValue(k.attrs, CHART_SVG_ATTR) === null) continue
    let depth = 1
    let end = k.end
    if (!k.selfClose) {
      end = -1
      for (let u = t + 1; u < toks.length; u++) {
        const c = toks[u] as Tok
        if (c.name !== 'svg') continue
        depth += c.closing ? -1 : c.selfClose ? 0 : 1
        if (depth === 0) {
          end = c.end
          break
        }
      }
      if (end < 0) continue
    }
    out += inner.slice(cursor, k.start)
    cursor = end
  }
  return out + inner.slice(cursor)
}

/** The stored form of a slide: every drawing a renderer injected into a chart figure is taken out, the attribute stays. */
export function stripResolvedDeckCharts(html: string | null | undefined): string {
  if (typeof html !== 'string' || !html.includes(CHART_SVG_ATTR)) return html || ''
  let out = ''
  let cursor = 0
  for (const f of findChartFigures(html)) {
    out += html.slice(cursor, f.openEnd) + withoutChartSvg(html.slice(f.openEnd, f.closeStart))
    cursor = f.closeStart
  }
  return out + html.slice(cursor)
}

export interface ResolveChartsOptions {
  /** draws a validated spec; throws or returns '' when it cannot (the figure becomes a table) */
  render: (spec: ChartSpec, ctx: CompileContext) => string
  strings: ChartStrings
  /** the slide's language: a spec's own `format.locale` wins */
  locale?: string
}

const sizeOf = (open: string): { w: number; h: number } => {
  const m = /data-size\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(open)
  const k = (m?.[1] ?? m?.[2] ?? m?.[3] ?? 'full').toLowerCase()
  return DECK_CHART_SIZES[(k in DECK_CHART_SIZES ? k : 'full') as DeckChartSize]
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

/** Marks the drawing, sizes it as the figure (centered, no pointer: a click selects the figure in the editor) and labels it for a screen reader. */
function markSvg(svg: string, label: string, index: number): string {
  // ECharts numbers its instances with a process-wide counter (`zr5-c0`): the same spec would draw different bytes every time. The ids stay unique within the
  // slide (the figure's position) and the output is deterministic, so resolving twice gives the same string.
  return svg.replace(/\bzr\d+-cls-\d+/g, 'zr-cls').replace(/\bzr\d+-/g, `zrf${index}-`).replace(/^<svg\b/, `<svg ${CHART_SVG_ATTR} role="img" aria-label="${esc(label)}" style="display:block;margin:0 auto;pointer-events:none"`)
}

/**
 * Draws every chart placeholder of `html` with `theme`. A spec that does not validate, a map the renderer cannot draw or a renderer that throws becomes a table of
 * the figure's data. Anything else in the slide, hand-drawn SVG included, is returned byte for byte. Idempotent: an earlier drawing is replaced, not doubled.
 */
export function resolveDeckCharts(html: string | null | undefined, theme: ChartTheme, opts: ResolveChartsOptions): string {
  if (typeof html !== 'string' || !html.includes(CHART_ATTR)) return html || ''
  let out = ''
  let cursor = 0
  const figures = findChartFigures(html)
  for (const [index, f] of figures.entries()) {
    const open = html.slice(f.start, f.openEnd)
    const inner = withoutChartSvg(html.slice(f.openEnd, f.closeStart))
    let parsed: unknown = null
    try {
      parsed = f.spec ? JSON.parse(f.spec) : null
    } catch {
      parsed = null
    }
    const locale = (parsed && typeof parsed === 'object' && typeof (parsed as { format?: { locale?: unknown } }).format?.locale === 'string' ? (parsed as { format: { locale: string } }).format.locale : opts.locale) || 'en'
    const v = validateChartSpec(parsed, { locale })
    let svg = ''
    if (v.spec && !v.fatal) {
      const { w, h } = sizeOf(open)
      try {
        svg = opts.render(v.spec, { theme, width: w, height: h, locale, mode: 'static', reducedMotion: true, strings: opts.strings })
      } catch {
        svg = ''
      }
      if (svg) svg = markSvg(svg, describeChart(v.spec, locale, opts.strings), index)
    }
    out += html.slice(cursor, f.start)
    // the drawing is the LAST child: the paths of everything else in the figure (the editor addresses nodes by child index) are the stored ones
    if (svg) out += open + inner + svg + html.slice(f.closeStart, f.end)
    else {
      const data = parsed && typeof parsed === 'object' ? (parsed as { data?: unknown }).data : null
      const title = parsed && typeof parsed === 'object' ? (parsed as { format?: { title?: unknown } }).format?.title : undefined
      out += fatalTableHtml(data, typeof title === 'string' ? title : undefined) ?? ''
    }
    cursor = f.end
  }
  return out + html.slice(cursor)
}
