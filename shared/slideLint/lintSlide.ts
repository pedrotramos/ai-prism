// The slide checker (design-slides §4.3). `lintSlide` runs INSIDE a rendered page
// (the render host evaluates its source, see runner.ts), so it must stay one
// self-contained function: no imports, no module-level helpers, nothing it
// references from outside its own body. Every rule is generic (geometry,
// computed style, axe-core): no DS class name or colour appears here.
import type { LintFinding, LintMetrics, LintOptions, LintReport, LintRule, Rect } from './types.ts'

export async function lintSlide(doc: Document, opts: LintOptions): Promise<LintReport> {
  const t0 = performance.now()
  const win = doc.defaultView as Window & typeof globalThis & { axe?: any }
  const tol = opts.tolerancePx ?? 2
  const W = 1280
  const H = 720
  const findings: LintFinding[] = []
  let work = 0
  const root: Element = doc.querySelector('section') || doc.body
  const seen = new Set<string>()
  // `only` narrows the pass (the fit loop asks for geometry alone: no axe, no colour scan)
  const on = (r: LintRule) => !opts.only || opts.only.includes(r)
  const r1 = (n: number) => Math.round(n * 10) / 10

  const rectOf = (r: { left: number; top: number; width: number; height: number }): Rect => ({ x: r1(r.left), y: r1(r.top), w: r1(r.width), h: r1(r.height) })
  const pathOf = (el: Element): string => {
    const parts: string[] = []
    for (let n: Element | null = el; n && n !== root.parentElement; n = n.parentElement) {
      if (n === root) { parts.unshift(n.tagName.toLowerCase()); break }
      const idx = n.parentElement ? Array.prototype.indexOf.call(n.parentElement.children, n) + 1 : 1
      parts.unshift(`${n.tagName.toLowerCase()}:nth-child(${idx})`)
    }
    return parts.join('>')
  }
  const textOf = (el: Element) => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
  const add = (rule: LintRule, severity: 'error' | 'warn', el: Element, box: Rect, detail: LintFinding['detail'], key = '') => {
    const path = pathOf(el)
    const k = `${rule}|${path}|${key}`
    if (seen.has(k)) return
    seen.add(k)
    const text = textOf(el)
    findings.push({ rule, severity, path, ...(text ? { text } : {}), box, detail })
  }

  // ---- element inventory (one pass)
  const all: Element[] = [root, ...Array.from(root.querySelectorAll('*'))]
  const styleOf = new Map<Element, CSSStyleDeclaration>()
  // effective opacity compounds down the tree (`all` is in document order, so a parent is seen first):
  // text under an element at opacity ~0 is not on screen, like display:none
  const effOpacity = new Map<Element, number>()
  const hidden = (cs: CSSStyleDeclaration, op: number) => cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || op <= 0.01 + 1e-9
  const visible: Element[] = []
  for (const el of all) {
    work++
    const cs = win.getComputedStyle(el)
    styleOf.set(el, cs)
    const parentOp = el === root || !el.parentElement ? 1 : effOpacity.get(el.parentElement) ?? 1
    const op = parentOp * (parseFloat(cs.opacity) >= 0 ? parseFloat(cs.opacity) : 1)
    effOpacity.set(el, op)
    const tag = el.tagName
    if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'TEMPLATE' || tag === 'META' || tag === 'LINK') continue
    if (!hidden(cs, op)) visible.push(el)
  }

  // `rect` is the font's content area per line (what text_overflow and out_of_bounds use). `orect` is what
  // text_overlap compares: the INK of each line, measured with canvas measureText on the element's own
  // computed font (actualBoundingBox ascent/descent/left/right, anchored on the line's baseline), so a
  // display number whose content area pokes into its caption does not overlap, and glyphs that really
  // collide (accents, CJK, a line-height of .5) do. When a line cannot be measured (no canvas, a transform
  // or truncation that makes the measured width disagree with the laid-out one, or the per-slide budget is
  // spent) it keeps the conservative geometry of before the ink measure: the full content-area rect, and
  // no sub-pixel tolerance for the pair. That may over-report, never miss; the count is in `inkFallback`.
  interface TextItem { el: Element; rect: Rect; orect: Rect; right: number; bottom: number; conservative: boolean }
  const texts: TextItem[] = []
  const range = doc.createRange()
  const MEASURE_BUDGET = 400 // canvas measureText calls per slide (cache misses)
  const SPLIT_BUDGET = 4000 // characters probed to split a wrapped text node into its lines
  let measures = 0
  let splitChars = 0
  const inkFallback = { budget: 0, unavailable: 0, mismatch: 0 }
  const mctx = doc.createElement('canvas').getContext('2d')
  type Ink = { asc: number; desc: number; left: number; right: number; fAsc: number; width: number }
  const inkCache = new Map<string, Ink | null>()
  /** The ink of `text` on `cs`'s font, or why it could not be measured. */
  const inkOf = (cs: CSSStyleDeclaration, text: string): Ink | 'budget' | 'unavailable' => {
    const tt = cs.textTransform
    const shown = tt === 'uppercase' ? text.toUpperCase() : tt === 'lowercase' ? text.toLowerCase() : text
    const font = cs.font || `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
    const ls = cs.letterSpacing === 'normal' ? '0px' : cs.letterSpacing
    const key = `${font}|${ls}|${shown}`
    if (inkCache.has(key)) return inkCache.get(key) ?? 'unavailable'
    let v: Ink | null = null
    if (!mctx) return 'unavailable'
    if (measures >= MEASURE_BUDGET) return 'budget' // not cached: a later hit of a cached string still measures
    {
      measures++
      work++
      try {
        mctx.font = font
        ;(mctx as any).letterSpacing = ls
        mctx.textAlign = 'left'
        mctx.textBaseline = 'alphabetic'
        const m = mctx.measureText(shown)
        if (Number.isFinite(m.actualBoundingBoxAscent) && Number.isFinite(m.fontBoundingBoxAscent)) {
          v = { asc: m.actualBoundingBoxAscent, desc: m.actualBoundingBoxDescent, left: m.actualBoundingBoxLeft, right: m.actualBoundingBoxRight, fAsc: m.fontBoundingBoxAscent, width: m.width }
        }
      } catch { v = null }
    }
    inkCache.set(key, v)
    return v ?? 'unavailable'
  }
  for (const el of visible) {
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity, any = false
    let ol = Infinity, ot = Infinity, or = -Infinity, ob = -Infinity
    let conservative = false
    const elStyle = styleOf.get(el)!
    // one laid-out line: its content-area rect q and the source text it shows
    const addLine = (q: { left: number; top: number; right: number; bottom: number; width: number; height: number }, text: string) => {
      any = true
      l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom)
      const clean = text.replace(/\s+/g, ' ').trim()
      const ink = clean ? inkOf(elStyle, clean) : 'unavailable'
      if (typeof ink !== 'string' && Math.abs(ink.width - q.width) <= Math.max(2, 0.1 * q.width)) {
        const base = q.top + ink.fAsc // the content area starts one font-ascent above the baseline
        ol = Math.min(ol, q.left - ink.left); or = Math.max(or, q.left + ink.right)
        ot = Math.min(ot, base - ink.asc); ob = Math.max(ob, base + ink.desc)
        return
      }
      // conservative: the whole content area, as before the ink measure
      if (typeof ink === 'string') inkFallback[ink]++
      else inkFallback.mismatch++
      conservative = true
      ol = Math.min(ol, q.left); or = Math.max(or, q.right)
      ot = Math.min(ot, q.top); ob = Math.max(ob, q.bottom)
    }
    for (const n of Array.from(el.childNodes)) {
      if (n.nodeType !== 3 || !(n.nodeValue || '').trim()) continue
      const src = n.nodeValue || ''
      range.selectNodeContents(n)
      const qs = Array.from(range.getClientRects()).filter((q) => q.width > 0 && q.height > 0)
      if (qs.length === 1) addLine(qs[0]!, src)
      else if (qs.length > 1 && splitChars + src.length <= SPLIT_BUDGET) {
        // a wrapped node: walk its characters to cut the text at the line breaks
        splitChars += src.length
        work += src.length
        let start = 0, cur: { l: number; t: number; r: number; b: number } | null = null
        const flush = (end: number) => {
          if (cur) addLine({ left: cur.l, top: cur.t, right: cur.r, bottom: cur.b, width: cur.r - cur.l, height: cur.b - cur.t }, src.slice(start, end))
          cur = null
        }
        for (let i = 0; i < src.length; i++) {
          range.setStart(n, i); range.setEnd(n, i + 1)
          const q = range.getClientRects()[0]
          if (!q || q.width <= 0 || q.height <= 0) continue
          if (cur && q.top > cur.t + (cur.b - cur.t) / 2 && q.bottom > cur.b + 0.5) { flush(i); start = i }
          if (!cur) cur = { l: q.left, t: q.top, r: q.right, b: q.bottom }
          else { cur.l = Math.min(cur.l, q.left); cur.t = Math.min(cur.t, q.top); cur.r = Math.max(cur.r, q.right); cur.b = Math.max(cur.b, q.bottom) }
        }
        flush(src.length)
      } else for (const q of qs) { inkFallback.budget++; conservative = true; any = true; l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom); ol = Math.min(ol, q.left); or = Math.max(or, q.right); ot = Math.min(ot, q.top); ob = Math.max(ob, q.bottom) } // too long to split
    }
    if (any) texts.push({ el, rect: { x: l, y: t, w: r - l, h: b - t }, orect: { x: ol, y: ot, w: or - ol, h: ob - ot }, right: r, bottom: b, conservative })
  }

  const clips = (cs: CSSStyleDeclaration) => cs.overflowX !== 'visible' || cs.overflowY !== 'visible'

  // ---- text_overflow
  const overflowed = new Set<Element>()
  if (on('text_overflow')) for (const el of visible) {
    if (el === root || el === doc.body || el === doc.documentElement) continue
    const cs = styleOf.get(el)!
    if (!clips(cs) || el.clientWidth <= 0 || el.clientHeight <= 0 || !(el.textContent || '').trim()) continue
    const dw = el.scrollWidth - el.clientWidth
    const dh = el.scrollHeight - el.clientHeight
    if (dw > 1 || dh > 1) {
      overflowed.add(el)
      const clamp = (cs as any).webkitLineClamp && (cs as any).webkitLineClamp !== 'none'
      add('text_overflow', 'error', el, rectOf(el.getBoundingClientRect()), {
        reason: clamp ? 'line_clamp' : cs.textOverflow === 'ellipsis' ? 'ellipsis' : 'clipped',
        scrollW: el.scrollWidth, clientW: el.clientWidth, scrollH: el.scrollHeight, clientH: el.clientHeight,
      })
    }
  }
  if (on('text_overflow')) for (const it of texts) {
    let a = it.el.parentElement
    while (a && a !== root && a !== doc.body) {
      if (overflowed.has(a)) break
      if (clips(styleOf.get(a)!)) {
        const c = a.getBoundingClientRect()
        const over = Math.max(it.rect.x + it.rect.w - c.right, c.left - it.rect.x, it.rect.y + it.rect.h - c.bottom, c.top - it.rect.y)
        if (over > tol) add('text_overflow', 'error', it.el, rectOf({ left: it.rect.x, top: it.rect.y, width: it.rect.w, height: it.rect.h }), { reason: 'outside_clip', by: r1(over) })
        break
      }
      a = a.parentElement
    }
  }

  // ---- out_of_bounds
  if (on('out_of_bounds')) for (const it of texts) {
    const { x, y, w, h } = it.rect
    const over = Math.max(-x, -y, x + w - W, y + h - H)
    if (over > tol) add('out_of_bounds', 'error', it.el, rectOf({ left: x, top: y, width: w, height: h }), { by: r1(over) })
  }
  const decorative = (img: Element) => {
    // an <img> the builder filled from the DS asset map (the `data-ds-resolved` stamp only the
    // resolver sets; the builder strips the model's own) is artwork placed on purpose: it may
    // bleed past the stage. Inline SVG and anything else never qualifies. An unresolved id is broken_asset.
    if (img.tagName === 'IMG' && img.hasAttribute('data-ds-resolved') && !img.hasAttribute('data-ds-missing') && img.getAttribute('src')) return true
    for (let n: Element | null = img; n; n = n.parentElement) {
      if (n.getAttribute('aria-hidden') === 'true') return true
      const role = n.getAttribute('role')
      if (role === 'presentation' || role === 'none') return true
      const z = parseInt(styleOf.get(n)?.zIndex || '', 10)
      if (z < 0) return true
    }
    return false
  }
  if (on('out_of_bounds')) for (const el of visible) {
    if (el.tagName !== 'IMG' && el.tagName !== 'SVG' && el.tagName.toLowerCase() !== 'svg' && el.tagName !== 'CANVAS') continue
    const q = el.getBoundingClientRect()
    if (q.width <= 0 || q.height <= 0 || decorative(el)) continue
    const iw = Math.max(0, Math.min(q.right, W) - Math.max(q.left, 0))
    const ih = Math.max(0, Math.min(q.bottom, H) - Math.max(q.top, 0))
    const outside = 1 - (iw * ih) / (q.width * q.height)
    if (outside > 0.25) add('out_of_bounds', 'warn', el, rectOf(q), { outsidePct: Math.round(outside * 100) })
  }

  // ---- text_overlap (sweep on x, so the cost follows the neighbours, not n²)
  const sorted = on('text_overlap') ? [...texts].sort((a, b) => a.orect.x - b.orect.x) : []
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]!
      if (b.orect.x >= a.orect.x + a.orect.w) break
      work++
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue
      const ix = Math.min(a.orect.x + a.orect.w, b.orect.x + b.orect.w) - Math.max(a.orect.x, b.orect.x)
      const iy = Math.min(a.orect.y + a.orect.h, b.orect.y + b.orect.h) - Math.max(a.orect.y, b.orect.y)
      // ink within 1 px (either axis) is touching, not overlapping (sub-pixel layout); an unmeasured line keeps no tolerance
      const slack = a.conservative || b.conservative ? 0 : 1
      if (ix <= slack || iy <= slack) continue
      const area = ix * iy
      const smaller = Math.min(a.orect.w * a.orect.h, b.orect.w * b.orect.h)
      if (area > 16 && area > 0.02 * smaller) {
        add('text_overlap', 'error', b.el, rectOf({ left: Math.max(a.orect.x, b.orect.x), top: Math.max(a.orect.y, b.orect.y), width: ix, height: iy }), { with: pathOf(a.el), pct: Math.round((100 * area) / smaller) }, pathOf(a.el))
      }
    }
  }

  // ---- misalignment + spacing over peers (same parent, same tag + class signature)
  const sig = (el: Element) => `${el.tagName}.${el.getAttribute('class') || ''}`
  const groups = new Map<string, Element[]>()
  if (on('misalignment') || on('spacing')) for (const el of visible) {
    const p = el.parentElement
    if (!p || el === root) continue
    const cs = styleOf.get(el)!
    if (cs.display === 'inline' || cs.display === 'contents') continue
    const q = el.getBoundingClientRect()
    if (q.width < 8 || q.height < 8) continue
    const pk = pathOf(p)
    const k = `${pk}|${sig(el)}`
    const g = groups.get(k)
    if (g) g.push(el)
    else groups.set(k, [el])
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue
    const boxes = g.map((el) => el.getBoundingClientRect())
    // each peer is compared with its next WINDOW neighbours in reading order and in column
    // order, so the cost is linear in the peers, not quadratic (a 300-cell grid is common)
    const WINDOW = 8
    const seenPair = new Set<string>()
    for (const order of [
      g.map((_, i) => i).sort((p, q) => boxes[p]!.top - boxes[q]!.top || boxes[p]!.left - boxes[q]!.left),
      g.map((_, i) => i).sort((p, q) => boxes[p]!.left - boxes[q]!.left || boxes[p]!.top - boxes[q]!.top),
    ]) {
      for (let oi = 0; oi < order.length; oi++) {
        for (let oj = oi + 1; oj < Math.min(order.length, oi + 1 + WINDOW); oj++) {
          const i = order[oi]!
          const j = order[oj]!
          const pk = i < j ? `${i}:${j}` : `${j}:${i}`
          if (seenPair.has(pk)) continue
          seenPair.add(pk)
          work++
          const a = boxes[i]!
          const b = boxes[j]!
          // stacked (y ranges apart) compares the x edges; side by side compares the y edges
          const stacked = a.bottom <= b.top + 1 || b.bottom <= a.top + 1
          const side = a.right <= b.left + 1 || b.right <= a.left + 1
          if (stacked === side) continue
          const pairs: Array<[string, number]> = stacked
            ? [['left', Math.abs(a.left - b.left)], ['right', Math.abs(a.right - b.right)], ['centerX', Math.abs(a.left + a.width / 2 - b.left - b.width / 2)]]
            : [['top', Math.abs(a.top - b.top)], ['bottom', Math.abs(a.bottom - b.bottom)], ['centerY', Math.abs(a.top + a.height / 2 - b.top - b.height / 2)]]
          if (pairs.some(([, d]) => d <= 1.5)) continue // aligned on some edge: intentional
          const near = pairs.filter(([, d]) => d > 1.5 && d <= 8).sort((p, q) => p[1] - q[1])[0]
          if (near && on('misalignment')) add('misalignment', 'warn', g[j]!, rectOf(b), { edge: near[0], delta: r1(near[1]), peer: pathOf(g[i]!) }, pathOf(g[i]!))
        }
      }
    }
    if (g.length >= 3 && on('spacing')) {
      const col = boxes.every((q) => q.left < boxes[0]!.right && q.right > boxes[0]!.left)
      const row = boxes.every((q) => q.top < boxes[0]!.bottom && q.bottom > boxes[0]!.top)
      if (col !== row) {
        const idx = g.map((_, i) => i).sort((p, q) => (col ? boxes[p]!.top - boxes[q]!.top : boxes[p]!.left - boxes[q]!.left))
        const gaps: number[] = []
        let chained = true
        for (let i = 1; i < idx.length; i++) {
          const prev = boxes[idx[i - 1]!]!
          const cur = boxes[idx[i]!]!
          const gap = col ? cur.top - prev.bottom : cur.left - prev.right
          if (gap < 0) { chained = false; break }
          gaps.push(gap)
        }
        if (chained && gaps.length >= 2) {
          const lo = Math.min(...gaps)
          const hi = Math.max(...gaps)
          const mean = gaps.reduce((s, n) => s + n, 0) / gaps.length
          if (hi - lo > 4 && mean > 0 && (hi - lo) / mean < 0.25) {
            const first = g[idx[0]!]!
            add('spacing', 'warn', first.parentElement || first, rectOf(first.parentElement!.getBoundingClientRect()), { axis: col ? 'column' : 'row', min: r1(lo), max: r1(hi), gaps: gaps.map(r1).join(',') })
          }
        }
      }
    }
  }

  // ---- contrast (axe-core, injected by the runner; no axe means no verdict)
  let contrastIncomplete = 0
  if (on('contrast') && win.axe) {
    const res = await win.axe.run(doc, { runOnly: { type: 'rule', values: ['color-contrast'] }, resultTypes: ['violations', 'incomplete'] })
    for (const v of res.violations || []) {
      for (const n of v.nodes || []) {
        const el = doc.querySelector(n.target?.[0])
        if (!el) continue
        const data = n.any?.[0]?.data || {}
        const ratio = Number(data.contrastRatio) || 0
        const fg = String(data.fgColor || '')
        const bg = String(data.bgColor || '')
        // DS-native (design-deck-generation §14.2 D-T1): both colours are the design system's own tokens (opaque #rrggbb: a blended colour is not a token) and the text is still legible (3:1, the large-text AA level).
        // D-T1 accepts that "both colours are tokens" does not prove the DS pairs them (white on a DS accent at 4.48:1 is advisory though the DS may never set that pair): the 3:1 floor bounds the risk.
        // Do not tighten this to "the DS uses this exact pair" without revising D-T1; tests/qa-s1-policy-regressions.test.mjs pins it.
        const dsColors = opts.dsBaseline?.colors
        const native = !!dsColors && ratio >= 3 && dsColors.includes(fg.toLowerCase()) && dsColors.includes(bg.toLowerCase())
        add('contrast', 'error', el, rectOf(el.getBoundingClientRect()), {
          ratio, expected: String(data.expectedContrastRatio || ''), fg, bg, ...(native ? { advisory: 'ds_native' } : {}),
        })
      }
    }
    for (const v of res.incomplete || []) contrastIncomplete += (v.nodes || []).length
  }

  // ---- font_fallback
  const dsFonts = new Set((opts.dsFontFamilies || []).map((f) => f.toLowerCase()))
  const generic = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded', 'emoji', 'math', 'fangsong', '-apple-system', 'blinkmacsystemfont'])
  let foreignFonts = 0
  if (dsFonts.size && on('font_fallback')) {
    const ctx = doc.createElement('canvas').getContext('2d')
    const probe = 'mmmmmmmmmmlli'
    const width = (font: string) => { ctx!.font = `72px ${font}`; return ctx!.measureText(probe).width }
    const baseW = ['monospace', 'serif', 'sans-serif'].map(width)
    const loaded = new Set<string>()
    const declared = new Set<string>()
    doc.fonts.forEach((f) => { const n = f.family.replace(/["']/g, '').toLowerCase(); declared.add(n); if (f.status === 'loaded') loaded.add(n) })
    const cache = new Map<string, boolean>()
    const available = (fam: string) => {
      const k = fam.toLowerCase()
      if (generic.has(k)) return true
      let v = cache.get(k)
      if (v === undefined) {
        if (declared.has(k)) v = loaded.has(k)
        else v = ['monospace', 'serif', 'sans-serif'].some((base, i) => width(`"${fam}",${base}`) !== baseW[i])
        cache.set(k, v)
      }
      return v
    }
    for (const it of texts) {
      const fams = styleOf.get(it.el)!.fontFamily.split(',').map((s) => s.trim().replace(/^["']|["']$/g, ''))
      const rendered = fams.find((f) => available(f)) || ''
      if (!dsFonts.has(rendered.toLowerCase())) {
        foreignFonts++
        add('font_fallback', 'warn', it.el, rectOf({ left: it.rect.x, top: it.rect.y, width: it.rect.w, height: it.rect.h }), { rendered, declared: fams.join(', ') })
      }
    }
  }

  // ---- broken_asset
  if (on('broken_asset')) for (const el of all) {
    if (el.tagName !== 'IMG') continue
    const img = el as HTMLImageElement
    const missing = img.hasAttribute('data-ds-missing') || (img.hasAttribute('data-ds-asset-id') && !img.getAttribute('src'))
    if (missing) add('broken_asset', 'error', el, rectOf(el.getBoundingClientRect()), { reason: 'unresolved_asset', id: img.getAttribute('data-ds-asset-id') || '' })
    else if (img.complete && img.naturalWidth === 0) add('broken_asset', 'error', el, rectOf(el.getBoundingClientRect()), { reason: 'decode_failed' })
  }

  // ---- slide-local CSS: unknown tokens + colour metrics
  const colorProp = /(^|-)color$|^background(-image)?$|^fill$|^stroke$|^box-shadow$|^border(-[a-z]+)*$|^outline$/
  const rawColor = /#[0-9a-f]{3,8}\b|\b(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\(|\b(white|black)\b/i
  let colorDecls = 0, tokenColorDecls = 0, rawColorDecls = 0
  const rootStyle = win.getComputedStyle(doc.documentElement)
  const tokenUse = /var\(\s*(--[\w-]+)\s*([,)])/g
  // declarations split at top-level `;` (parens and quotes respected: data URIs carry ';')
  const declsOf = (css: string): Array<[string, string]> => {
    const out: Array<[string, string]> = []
    let depth = 0, quote = '', cur = ''
    const flush = () => {
      const i = cur.indexOf(':')
      if (i > 0) out.push([cur.slice(0, i).trim().toLowerCase(), cur.slice(i + 1).trim()])
      cur = ''
    }
    for (const ch of css) {
      if (quote) { if (ch === quote) quote = ''; cur += ch; continue }
      if (ch === '"' || ch === "'") quote = ch
      else if (ch === '(') depth++
      else if (ch === ')') depth--
      else if (ch === ';' && depth === 0) { flush(); continue }
      cur += ch
    }
    flush()
    return out
  }
  const scan = (el: Element | null, css: string) => {
    for (const [prop, val] of declsOf(css)) {
      work++
      if (colorProp.test(prop)) {
        if (/var\(/.test(val)) { colorDecls++; tokenColorDecls++ }
        else if (rawColor.test(val)) { colorDecls++; rawColorDecls++ }
      }
      if (!/var\(/.test(val)) continue
      tokenUse.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = tokenUse.exec(val))) {
        if (m[2] === ',') continue // an author-supplied fallback handles the miss
        const defined = (el ? win.getComputedStyle(el) : rootStyle).getPropertyValue(m[1]!).trim()
        if (!defined && el) add('unknown_token', 'warn', el, rectOf(el.getBoundingClientRect()), { token: m[1]!, property: prop }, `${m[1]}|${prop}`)
      }
    }
  }
  const scanCss = on('unknown_token')
  if (scanCss) for (const el of all) {
    const css = el.getAttribute('style')
    if (css) scan(el, css)
  }
  if (scanCss) for (const sheet of Array.from(doc.styleSheets)) {
    const owner = sheet.ownerNode as Element | null
    if (!owner || !root.contains(owner)) continue // the stage and token sheets live in <head>
    const walk = (rules: CSSRuleList) => {
      for (const rule of Array.from(rules)) {
        const r = rule as CSSStyleRule & { cssRules?: CSSRuleList }
        if (r.selectorText) {
          let target: Element | null = null
          try { target = doc.querySelector(r.selectorText) } catch { target = null }
          const body = r.cssText.slice(r.cssText.indexOf('{') + 1, r.cssText.lastIndexOf('}'))
          scan(target, body) // no matching element: colour metrics only
        } else if (r.cssRules) walk(r.cssRules)
      }
    }
    try { walk(sheet.cssRules) } catch { /* cross-origin sheets cannot be read */ }
  }

  // ---- text_too_small: flow text under the floor. Chrome (an absolute/fixed subtree: the DS frame, footer,
  // page number, motif) and chart text (inside an svg) are the design system's, never flagged.
  if (on('text_too_small')) {
    const floor = opts.minTextPx ?? 13
    const isChrome = (el: Element) => {
      for (let n: Element | null = el; n && n !== root; n = n.parentElement) {
        const pos = styleOf.get(n)?.position
        if (pos === 'absolute' || pos === 'fixed') return true
        if (n.tagName.toLowerCase() === 'svg') return true
      }
      return false
    }
    for (const it of texts) {
      work++
      const px = parseFloat(styleOf.get(it.el)!.fontSize)
      if (!(px < floor - 0.05) || it.el === root || isChrome(it.el)) continue
      // DS-native: the design system itself declares text of exactly this size (±0.5 px). Under 10 px is always blocking, whatever the DS declares
      const native = !!opts.dsBaseline && px >= 10 && opts.dsBaseline.sizes.some((s) => Math.abs(s - px) <= 0.5)
      add('text_too_small', 'warn', it.el, rectOf({ left: it.rect.x, top: it.rect.y, width: it.rect.w, height: it.rect.h }), { fontPx: r1(px), minPx: floor, ...(native ? { advisory: 'ds_native' } : {}) })
    }
  }

  // ---- empty_slide
  const hasText = texts.length > 0
  const hasImage = visible.some((el) => {
    const t = el.tagName.toLowerCase()
    if (t === 'svg' || t === 'canvas' || t === 'video' || t === 'picture') return true
    return t === 'img' && (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0 && !el.hasAttribute('data-ds-missing')
  })
  if (on('empty_slide') && !hasText && !hasImage) add('empty_slide', 'error', root, rectOf(root.getBoundingClientRect()), { elements: visible.length })

  const metrics: LintMetrics = {
    textElements: texts.length, colorDecls, tokenColorDecls, rawColorDecls, foreignFonts,
    adherence: colorDecls ? tokenColorDecls / colorDecls : 1,
  }
  return { v: 1, stage: { w: 1280, h: 720 }, findings, metrics, contrastIncomplete, ms: r1(performance.now() - t0), work, inkFallback }
}
