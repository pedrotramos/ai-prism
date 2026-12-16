// The in-page half of the deterministic fit (design-deck-generation §5.1, §5.2). Like `lintSlide`, `fitSlide` is evaluated as source
// inside the rendered page (runner.ts), so it must stay ONE self-contained function: no imports, no module-level helpers. It never
// decides anything: the runner picks the scale; this function captures the slide's base values once, applies a scale from them (never
// from the previous scale), and reports what it wrote. Every rule is generic (computed style and geometry); nothing names a DS class.
//
// Flow vs chrome: the flow is every descendant of the <section> that is not inside an absolute/fixed subtree. Only the flow is
// touched; chrome keeps its bytes. Text inside an svg and anything display:none is never touched. The writes are px values for
// font-size, line-height, row/column-gap, vertical padding and vertical margin, each from the captured base, and fonts never go below
// min(own size, floor). A chart figure that spills past its cell is sized by the figure box (`data-h`, redrawn by its own renderer);
// a figure wider than its cell (its svg's intrinsic width widens the cell and pushes its siblings off the stage) is sized the same way by `data-w`, to the cell's
// content width measured with the svg out of the layout; a measurement boxes the svg to that size for its own length only (nothing in the page can redraw it),
// and the page the fit leaves has the figure's `data-h` and an untouched svg, exactly what `applyFitPatch` renders.
import type { FitPatchEntry, FitProbe } from './types.ts'

export interface FitSlideArgs {
  mode: 'capture' | 'apply' | 'reset'
  scale?: number
  /** size the chart figures that spill past their cell; `'width'` sizes only the figures wider than their cell (the probe a clean slide gets) */
  charts?: boolean | 'width'
  /** with `charts`: leave the page as the patch renders it (figure `data-h`, svg untouched). Without it the svg is boxed to the height for the length of ONE measurement only. */
  final?: boolean
  minBodyPx?: number
  minTextPx?: number
  /** the DS's own smallest text (`dsBaselineOf().floorPx`): flow text the model wrote below min(minTextPx, this) is raised to it before any scaling */
  dsFloorPx?: number
  slackPx?: number
}

export function fitSlide(doc: Document, a: FitSlideArgs): FitProbe {
  const win = doc.defaultView as Window & typeof globalThis & { __prismFit?: any }
  const root: Element = doc.querySelector('section') || doc.body
  const W = 1280
  const H = 720
  const r1 = (n: number) => Math.round(n * 10) / 10
  const px = (s: string) => { const n = parseFloat(s); return Number.isFinite(n) ? n : 0 }
  const SKIP = new Set(['STYLE', 'SCRIPT', 'TEMPLATE', 'META', 'LINK', 'NOSCRIPT', 'HEAD', 'TITLE'])
  const MIN_CHART_H = 160
  const MIN_LIFT_FROM = 9 // mirrors dsBaseline's MIN_DECLARED_PX: smaller than this is not text the model means to be read
  const liftTo = Math.min(a.minTextPx ?? 13, a.dsFloorPx ?? Infinity)

  const restore = (st: any) => {
    if (!st) return
    for (const row of st.rows) { if (row.orig === null) row.el.removeAttribute('style'); else row.el.setAttribute('style', row.orig) }
    for (const f of st.figs) {
      if (f.svgOrig === null) f.svg.removeAttribute('style'); else f.svg.setAttribute('style', f.svgOrig)
      if (f.hOrig === null) f.el.removeAttribute('data-h'); else f.el.setAttribute('data-h', f.hOrig)
      if (f.wOrig === null) f.el.removeAttribute('data-w'); else f.el.setAttribute('data-w', f.wOrig)
    }
  }

  if (a.mode === 'capture') {
    restore(win.__prismFit)
    const rows: any[] = []
    const figs: any[] = []
    const out = new Set<Element>() // chrome, hidden, svg: nothing below them is touched
    for (const el of Array.from(root.querySelectorAll('*'))) {
      const parent = el.parentElement
      if (SKIP.has(el.tagName) || (parent && out.has(parent)) || el.namespaceURI !== 'http://www.w3.org/1999/xhtml') { out.add(el); continue }
      const cs = win.getComputedStyle(el)
      if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed') { out.add(el); continue }
      const pf = el.getAttribute('data-pf')
      if (!pf || el.closest('[data-prism-chart-svg]')) continue
      let text = false
      for (const n of Array.from(el.childNodes)) {
        if (n.nodeType === 3 && (n.nodeValue || '').trim()) { text = true; break }
        if (n.nodeType === 1 && /^inline/.test(win.getComputedStyle(n as Element).display)) { text = true; break }
      }
      const ps = parent ? win.getComputedStyle(parent) : null
      const item = !!ps && /flex|grid/.test(ps.display) // auto margins resolve to px here: a margin we cannot tell from `auto` is left alone
      const lh = cs.lineHeight === 'normal' ? null : px(cs.lineHeight)
      // the floor lift (design-deck-generation §14.2 D-T2): text the model wrote under the floor (and over MIN_LIFT_FROM, below which it is an icon or a hairline) enters
      // the search already at the floor, line height in proportion, so every scale of the lattice starts from the lifted size and none goes under it
      const fs0 = px(cs.fontSize)
      // Never an ancestor of a drawing: svg text and em-sized icons inherit the wrapper's size, so lifting it would grow what is not text. That wrapper keeps its size (the lint still reports it).
      const lift = text && fs0 >= MIN_LIFT_FROM && fs0 < liftTo - 0.05 && !el.querySelector('svg, [data-prism-chart]')
      rows.push({
        el, pf, text, orig: el.getAttribute('style'), fs0,
        base: {
          fs: lift ? liftTo : fs0, lh: lift && lh !== null ? lh * (liftTo / fs0) : lh,
          rg: cs.rowGap === 'normal' ? 0 : px(cs.rowGap), cg: cs.columnGap === 'normal' ? 0 : px(cs.columnGap),
          pt: px(cs.paddingTop), pb: px(cs.paddingBottom), mt: item ? 0 : px(cs.marginTop), mb: item ? 0 : px(cs.marginBottom),
        },
      })
      if (el.hasAttribute('data-prism-chart')) {
        const svg = el.querySelector('svg')
        if (svg) figs.push({ el, pf, svg, svgOrig: svg.getAttribute('style'), hOrig: el.getAttribute('data-h'), wOrig: el.getAttribute('data-w') })
      }
    }
    win.__prismFit = { rows, figs }
    return { entries: [], slackHits: 0, charts: figs.length }
  }

  const st = win.__prismFit
  if (!st) return { entries: [], slackHits: 0, charts: 0 }
  restore(st)
  if (a.mode === 'reset') return { entries: [], slackHits: 0, charts: st.figs.length }

  const scale = Math.min(1, Math.max(0.1, Number(a.scale) || 1))
  const minBody = a.minBodyPx ?? 18
  const minText = a.minTextPx ?? 13
  const entries: FitPatchEntry[] = []
  const put = (el: HTMLElement, prop: string, v: number, entry: FitPatchEntry) => {
    const val = `${r1(v)}px`
    el.style.setProperty(prop, val)
    ;(entry.style as Record<string, string>)[prop] = val
  }
  for (const row of st.rows) {
    const b = row.base
    const entry: FitPatchEntry = { pf: row.pf, style: {} }
    const el = row.el as HTMLElement
    if (row.text && b.fs > 0) {
      const floor = Math.min(b.fs, b.fs >= minBody ? minBody : minText)
      const fs = scale < 1 ? Math.max(b.fs * scale, floor) : b.fs
      if (Math.abs(fs - row.fs0) > 0.05) {
        put(el, 'font-size', fs, entry)
        if (b.lh !== null) put(el, 'line-height', b.lh * (fs / b.fs), entry)
      }
    }
    if (scale < 1) {
      const spacing: Array<[string, number]> = [['row-gap', b.rg], ['column-gap', b.cg], ['padding-top', b.pt], ['padding-bottom', b.pb], ['margin-top', b.mt], ['margin-bottom', b.mb]]
      for (const [prop, v] of spacing) if (v > 0 && Math.abs(r1(v * scale) - r1(v)) >= 0.1) put(el, prop, v * scale, entry)
    }
    if (Object.keys(entry.style).length) entries.push(entry)
  }

  let resized = 0
  if (a.charts) {
    // width first: the cell a figure sits in, measured with every drawing out of the layout (a flex or grid cell is widened by its svg's intrinsic width), and the
    // figure sized to it when the drawing is wider. Heights are read after this, from the layout the narrower drawings leave.
    const cell = new Map<any, number>()
    const hidden = st.figs.map((f: any) => ({ svg: f.svg, attr: f.svg.getAttribute('style') }))
    for (const h of hidden) h.svg.style.setProperty('display', 'none', 'important')
    const rootBox = root.getBoundingClientRect()
    const rootCs = win.getComputedStyle(root)
    const rootInner = rootBox.width - px(rootCs.paddingLeft) - px(rootCs.paddingRight) - px(rootCs.borderLeftWidth) - px(rootCs.borderRightWidth)
    for (const f of st.figs) {
      let w = 0
      for (let p: Element | null = f.el; p && p !== root; p = p.parentElement) {
        const cs = win.getComputedStyle(p)
        const inner = p.getBoundingClientRect().width - px(cs.paddingLeft) - px(cs.paddingRight) - px(cs.borderLeftWidth) - px(cs.borderRightWidth)
        if (inner > 0) { w = inner; break }
      }
      cell.set(f, Math.floor(Math.min(w || rootInner, rootInner)))
    }
    for (const h of hidden) { if (h.attr === null) h.svg.removeAttribute('style'); else h.svg.setAttribute('style', h.attr) }
    for (const f of st.figs) {
      const sr = f.svg.getBoundingClientRect()
      const w = cell.get(f) as number
      if (sr.width <= 0 || w < MIN_CHART_H || w >= sr.width - 2) continue // fits its cell, or a cell the resolver cannot follow
      if (a.final) f.el.setAttribute('data-w', String(w))
      else f.svg.style.setProperty('width', `${w}px`)
      const own = entries.find((e) => e.pf === f.pf)
      if (own) own.attrs = { ...own.attrs, 'data-w': String(w) }
      else entries.push({ pf: f.pf, style: {}, attrs: { 'data-w': String(w) } })
      resized++
    }
    for (const f of a.charts === 'width' ? [] : st.figs) {
      const sr = f.svg.getBoundingClientRect()
      if (sr.height <= 0) continue
      // the tightest bottom edge among the figure's ancestors that the drawing spills past
      let bottom = Infinity
      for (let p: Element | null = f.el.parentElement; p && p !== root; p = p.parentElement) {
        const cs = win.getComputedStyle(p)
        const pr = p.getBoundingClientRect()
        bottom = Math.min(bottom, pr.bottom - px(cs.paddingBottom) - px(cs.borderBottomWidth))
      }
      const over = sr.bottom - bottom
      if (over <= 2) continue
      const h = Math.floor(sr.height - over)
      if (h < MIN_CHART_H || h >= sr.height - 1) continue // the resolver cannot follow a box this small
      // the drawing itself is never resized: the figure's box is (F13's `sizeOf` redraws at it). The svg is boxed only while one measurement runs.
      if (a.final) f.el.setAttribute('data-h', String(h))
      else f.svg.style.setProperty('height', `${h}px`)
      const own = entries.find((e) => e.pf === f.pf)
      if (own) own.attrs = { ...own.attrs, 'data-h': String(h) }
      else entries.push({ pf: f.pf, style: {}, attrs: { 'data-h': String(h) } })
      resized++
    }
  }

  let slackHits = 0
  const slack = Math.max(0, Number(a.slackPx) || 0)
  if (slack > 0) {
    const range = doc.createRange()
    for (const row of st.rows) {
      if (!row.text) continue
      for (const n of Array.from(row.el.childNodes) as Node[]) {
        if (n.nodeType !== 3 || !(n.nodeValue || '').trim()) continue
        range.selectNodeContents(n)
        const q = range.getBoundingClientRect()
        if (q.width > 0 && q.height > 0 && (q.right > W - slack || q.bottom > H - slack || q.left < slack || q.top < slack)) { slackHits++; break }
      }
    }
  }
  return { entries, slackHits, charts: resized }
}
