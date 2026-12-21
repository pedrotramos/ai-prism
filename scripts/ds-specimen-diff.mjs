#!/usr/bin/env node
// Specimen self-render diff (design-slides §8 T4). For every slide specimen of a design system bundle:
//   A. the specimen rendered standalone, the way the DS's own page paints it (its HTML + the DS tokens);
//   B. its <section>, as the model would emit it (a specimen authored on <body> is wrapped in a <section class="slide">: the page IS the slide), rendered through the slide document with ONLY the DS tokens and the derived DS stylesheet (v2),
//      or tokens only (v1).
// The two screenshots are compared pixel by pixel in the browser; a specimen is "within" when ≤ 2% of its pixels differ visibly.
//
//   node scripts/ds-specimen-diff.mjs <bundle dir> [--v1] [--out <dir>]    prints one line per specimen and the pass rate
//
// Generic: it reads any bundle (manifest + cards) through the same importer the app uses. Nothing here names a design system.
import { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DIFF_LIMIT = 0.02
const CHANNEL_TOLERANCE = 24 // 0..255: below it two renderings of the same colour count as equal (anti-aliasing, font hinting)

function walk(root) {
  const out = []
  for (const name of readdirSync(root)) {
    if (name === 'node_modules' || name === '.git') continue
    const full = join(root, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

async function importBundle(dir) {
  const { importDesignSystemBundle } = await import('../client/src/lib/dsImport.ts')
  const entries = walk(dir).map((full) => ({
    path: relative(dir, full).split('\\').join('/'),
    text: async () => readFileSync(full, 'utf8'),
    bytes: async () => new Uint8Array(readFileSync(full)),
  }))
  return importDesignSystemBundle(entries, { onProgress: () => {}, downscaleImage: null })
}

/** The fraction of pixels whose colour differs by more than the tolerance, computed in the page (canvas) so no image library is needed. */
async function diffRatio(page, a, b) {
  return page.evaluate(
    async ([x, y, tol]) => {
      const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src })
      const [ia, ib] = await Promise.all([load(x), load(y)])
      const draw = (img) => { const c = document.createElement('canvas'); c.width = 1280; c.height = 720; const g = c.getContext('2d'); g.drawImage(img, 0, 0); return g.getImageData(0, 0, 1280, 720).data }
      const da = draw(ia)
      const db = draw(ib)
      let n = 0
      for (let i = 0; i < da.length; i += 4) {
        if (Math.abs(da[i] - db[i]) > tol || Math.abs(da[i + 1] - db[i + 1]) > tol || Math.abs(da[i + 2] - db[i + 2]) > tol) n++
      }
      return n / (1280 * 720)
    },
    [a, b, CHANNEL_TOLERANCE],
  )
}

/**
 * `groups` is the card groups measured (default: the DS's Slides specimens; a Templates entry is a whole deck whose own body surface can be a variant of another specimen's,
 * which one shared stylesheet cannot say: pass ['slides', 'templates'] to see it).
 * @param {{ dir: string, browser: import('@playwright/test').Browser, version: 1 | 2, out?: string, groups?: string[] }} o
 * @returns {Promise<{ total: number, within: number, rate: number, dsCssBytes: number, items: Array<{ title: string, diff: number }> }>}
 */
export async function selfRenderDiff({ dir, browser, version, out, groups = ['slides'] }) {
  const { buildSlideDocument } = await import('../shared/slideDocument.ts')
  const { buildDeckTokenStyle } = await import('../shared/deckTokenStyle.ts')
  const { attachDsStylesheet } = await import('../server/domains/branding/dsStylesheet.ts')
  const { specimenSurface, applySpecimenSurface } = await import('../server/deckHtmlPolicy.ts')
  const { deckTokenNames } = await import('../shared/deckTokenStyle.ts')
  const tpl = await importBundle(dir)
  const template = attachDsStylesheet(tpl)
  const tokens = buildDeckTokenStyle(template)
  const items = []
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
  if (out) mkdirSync(out, { recursive: true })
  try {
    for (const card of tpl.dsCards || []) {
      if (!groups.includes(String(card.group || '').toLowerCase())) continue
      const html = String(card.html || '')
      // one slide per specimen: an index of slides or a multi-slide deck is not a specimen of one slide
      if (/<deck-stage\b/i.test(html) || (html.match(/<section\b/gi) || []).length > 1) continue
      const base = await ctx.newPage()
      const cand = await ctx.newPage()
      try {
        await base.setContent(html.replace(/<head[^>]*>/i, (m) => `${m}<style>${tokens}</style>`), { waitUntil: 'load' })
        await base.evaluate(() => document.fonts.ready)
        const section = await base.evaluate(() => {
          const secs = document.querySelectorAll('section')
          if (secs.length === 1) return secs[0].outerHTML
          if (secs.length || !document.body) return ''
          // authored on <body>: what a model would emit for it is the body's content in a section (scripts and styles are the page's, not the slide's)
          const c = document.body.cloneNode(true)
          c.querySelectorAll('script,style,link,deck-stage').forEach((n) => n.remove())
          return c.innerHTML.trim() ? `<section class="slide">${c.innerHTML}</section>` : ''
        })
        if (!section) continue
        // generation carries the picked specimen's own page surface on its section (a body variant the shared stylesheet cannot tell apart); measure that
        const slide = version === 2 ? applySpecimenSurface(section, specimenSurface(html, deckTokenNames(template)), deckTokenNames(template)) : section
        await cand.setContent(buildSlideDocument(slide, template, { version, mode: 'view' }), { waitUntil: 'load' })
        await cand.evaluate(() => document.fonts.ready)
        const [a, b] = await Promise.all([base.screenshot({ type: 'png' }), cand.screenshot({ type: 'png' })])
        const diff = await diffRatio(base, 'data:image/png;base64,' + a.toString('base64'), 'data:image/png;base64,' + b.toString('base64'))
        items.push({ title: card.title, group: card.group, diff })
        if (out) {
          const slug = String(card.title).replace(/[^\w-]+/g, '-')
          writeFileSync(join(out, `${slug}.specimen.png`), a)
          writeFileSync(join(out, `${slug}.v${version}.png`), b)
        }
      } finally {
        await base.close()
        await cand.close()
      }
    }
  } finally {
    await ctx.close()
  }
  // a gate that measured nothing proves nothing: a design system with no single-slide specimen fails instead of passing 0/0
  if (!items.length) throw new Error(`no slide specimen to measure in ${dir} (a Slides/Templates card with one <section>, or authored on <body>)`)
  const within = items.filter((i) => i.diff <= DIFF_LIMIT).length
  return { total: items.length, within, rate: items.length ? within / items.length : 0, dsCssBytes: template.dsCss ? Buffer.byteLength(template.dsCss) : 0, items }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { chromium } = await import('@playwright/test')
  const dir = process.argv[2]
  if (!dir) throw new Error('usage: ds-specimen-diff.mjs <bundle dir> [--v1] [--out dir] [--groups slides,templates]')
  const version = process.argv.includes('--v1') ? 1 : 2
  const gi = process.argv.indexOf('--groups')
  const groups = gi > 0 ? String(process.argv[gi + 1]).toLowerCase().split(',') : undefined
  const oi = process.argv.indexOf('--out')
  let browser
  try { browser = await chromium.launch() } catch { browser = await chromium.launch({ channel: 'chrome' }) }
  try {
    const r = await selfRenderDiff({ dir, browser, version, groups, out: oi > 0 ? process.argv[oi + 1] : undefined })
    for (const i of r.items) console.log(`${(i.diff * 100).toFixed(2).padStart(6)}%  ${i.diff <= DIFF_LIMIT ? 'ok ' : 'OVER'}  ${i.title}`)
    console.log(`v${version}: ${r.within}/${r.total} within ${DIFF_LIMIT * 100}% (${(r.rate * 100).toFixed(0)}%), dsCss ${r.dsCssBytes} bytes`)
  } finally {
    await browser.close()
  }
}
