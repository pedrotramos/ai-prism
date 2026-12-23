import { test, before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import fs, { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { buildSlideDocument } from '../shared/slideDocument.ts'
import { lintInPage, score } from '../shared/slideLint/index.ts'
import { dsBaselineOf } from '../shared/slideLint/dsBaseline.ts'
import { buildDeckTokenStyle } from '../shared/deckTokenStyle.ts'
import { importDesignSystemBundle } from '../client/src/lib/dsImport.ts'
import { attachDsStylesheet } from '../server/domains/branding/dsStylesheet.ts'

// The slide checker (shared/slideLint) against hand-labeled fixtures, rendered in a
// real Chromium through Playwright. Each scripts/fixtures/slide-lint/{pos,neg}/*.html
// is one <section>; a positive carries `<!-- expect: rule … -->` (100% recall: every
// listed rule must be reported), a negative must produce zero findings. Per-fixture
// options come from `<!-- opts: {json} -->`. The slide is wrapped by the same
// buildSlideDocument('check') the render host will use (CSP, no network).
//   node --test tests/slideLint.test.mjs
const ROOT = fileURLToPath(new URL('../scripts/fixtures/slide-lint/', import.meta.url))
const RULES = ['text_overflow', 'out_of_bounds', 'text_overlap', 'misalignment', 'spacing', 'contrast', 'font_fallback', 'broken_asset', 'unknown_token', 'empty_slide', 'text_too_small']

function load(kind) {
  return readdirSync(join(ROOT, kind)).filter((f) => f.endsWith('.html')).sort().map((file) => {
    const html = readFileSync(join(ROOT, kind, file), 'utf8')
    const expect = (html.match(/<!--\s*expect:\s*([^>]*?)\s*-->/)?.[1] || '').split(/\s+/).filter(Boolean)
    const opts = JSON.parse(html.match(/<!--\s*opts:\s*(\{.*?\})\s*-->/)?.[1] || '{}')
    const needsDs = /<!--\s*ds:\s*tokens\s*-->/.test(html)
    const tpl = html.match(/<!--\s*tpl:\s*(\{.*?\})\s*-->/)?.[1]
    const advisory = (html.match(/<!--\s*advisory:\s*([^>]*?)\s*-->/)?.[1] || '').split(/\s+/).filter(Boolean)
    return { file, html, expect, needsDs, advisory, tpl: tpl ? JSON.parse(tpl) : null, opts: { dsFontFamilies: [], ...opts } }
  }).filter((f) => !f.tpl) // `tpl` fixtures (ds-native-*) run under their own DS baseline, below
}
function loadDsNative(kind) {
  return readdirSync(join(ROOT, kind)).filter((f) => f.startsWith('ds-native-')).sort().map((file) => {
    const html = readFileSync(join(ROOT, kind, file), 'utf8')
    const list = (k) => (html.match(new RegExp(`<!--\\s*${k}:\\s*([^>]*?)\\s*-->`))?.[1] || '').split(/\s+/).filter(Boolean)
    return { file, html, expect: list('expect'), advisory: list('advisory'), tpl: JSON.parse(html.match(/<!--\s*tpl:\s*(\{.*?\})\s*-->/)[1]) }
  })
}
// Two unrelated, generic token sets (no copy of any real DS): a light look and a dark one.
const DS_A = { primaryColor: '#0b5fff', secondaryColor: '#44506b', backgroundColor: '#ffffff', headingFont: 'Georgia', palette: [{ varName: '--ink', value: '#14213d' }, { varName: '--panel', value: '#eef3ff' }] }
const DS_B = { primaryColor: '#ff7a1a', secondaryColor: '#b8b8c8', backgroundColor: '#16161d', bodyFont: 'Verdana', palette: [{ varName: '--ink', value: '#f5f5f5' }, { varName: '--panel', value: '#262633' }] }
const pos = load('pos')
const neg = load('neg')

let browser
let ctx
before(async () => {
  // Playwright's own Chromium when installed (local, e2e jobs); else the Google Chrome the
  // GitHub runners ship (the unit job does not download Playwright browsers).
  try {
    browser = await chromium.launch()
  } catch {
    browser = await chromium.launch({ channel: 'chrome' })
  }
  ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: 'block' })
})
after(async () => { await browser?.close() })

async function run(fx, template = null) {
  const page = await ctx.newPage()
  try {
    await page.setContent(buildSlideDocument(fx.html, template, { version: 1, mode: 'check' }), { waitUntil: 'load' })
    return await lintInPage(page, fx.opts)
  } finally {
    await page.close()
  }
}

test('fixture inventory: at least 2 positives per rule and 6 clean negatives', () => {
  for (const r of RULES) assert.ok(pos.filter((f) => f.expect.includes(r)).length >= 2, `rule ${r} needs >= 2 positive fixtures`)
  for (const f of pos) assert.ok(f.expect.length && f.expect.every((r) => RULES.includes(r)), `${f.file} has a valid expect label`)
  assert.ok(neg.filter((f) => f.file.startsWith('clean-')).length >= 6)
  assert.ok(neg.filter((f) => f.needsDs).length >= 2, 'token-driven clean slides exist')
  // F2: text_too_small ships with >= 2 positives and >= 6 negatives (clean or near-miss)
  assert.ok(pos.filter((f) => f.expect.includes('text_too_small')).length >= 2)
  assert.ok(neg.filter((f) => /chrome|chart-text|hidden-small|pinned|at-floor|body-and-caption/.test(f.file)).length >= 6)
})

for (const fx of pos) {
  test(`positive: ${fx.file} reports ${fx.expect.join(',')}`, async () => {
    const rep = await run(fx)
    const got = new Set(rep.findings.map((f) => f.rule))
    for (const r of fx.expect) assert.ok(got.has(r), `missing ${r}; got ${JSON.stringify(rep.findings.map((f) => [f.rule, f.path]))}`)
    for (const f of rep.findings) {
      assert.ok(f.path && f.box && f.detail && (f.severity === 'error' || f.severity === 'warn'), 'finding carries kind, element and evidence')
    }
  })
}

// Clean slides render under no DS, and under two different token sets: 0 findings across both looks.
for (const fx of neg) {
  const looks = fx.needsDs ? [['A', DS_A], ['B', DS_B]] : [['none', null], ['A', DS_A], ['B', DS_B]]
  for (const [name, tpl] of looks) {
    test(`negative: ${fx.file} reports nothing (DS ${name})`, async () => {
      const rep = await run(fx, tpl)
      assert.deepEqual(rep.findings.map((f) => [f.rule, f.path, f.detail]), [])
    })
  }
}

test('a resolved DS asset placed past the stage edge is artwork, not a finding; an unresolved one is broken', async () => {
  const tpl = { iconAssets: [{ id: 'decorative-motif', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }] }
  const html = (id) => `<section style="position:relative;font:20px sans-serif"><p style="margin:80px">Body</p><img alt="" data-ds-asset-id="${id}" style="position:absolute;left:-400px;top:0;width:700px;height:720px"></section>`
  const ok = await run({ html: html('decorative-motif'), opts: { dsFontFamilies: [] } }, tpl)
  assert.deepEqual(ok.findings.filter((f) => f.rule === 'out_of_bounds'), [])
  const missing = await run({ html: html('nope'), opts: { dsFontFamilies: [] } }, tpl)
  assert.ok(missing.findings.some((f) => f.rule === 'broken_asset'))
  // a plain image (no DS marker) bleeding the same way still warns
  const plain = await run({ html: html('x').replace(/ data-ds-asset-id="x"/, ' src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="'), opts: { dsFontFamilies: [] } })
  assert.ok(plain.findings.some((f) => f.rule === 'out_of_bounds'))
})

test('severity: out_of_bounds is an error for text and a warn for an image', async () => {
  const text = await run(pos.find((f) => f.file === 'out-of-bounds-text-right.html'))
  const img = await run(pos.find((f) => f.file === 'out-of-bounds-image-half.html'))
  assert.equal(text.findings.find((f) => f.rule === 'out_of_bounds').severity, 'error')
  assert.equal(img.findings.find((f) => f.rule === 'out_of_bounds').severity, 'warn')
})

test('score weighs errors x10 and warns x1', () => {
  assert.equal(score({ findings: [] }), 0)
  assert.equal(score({ findings: [{ severity: 'error' }, { severity: 'error' }, { severity: 'warn' }] }), 21)
})

test('metrics: token vs raw colors and adherence', async () => {
  const rep = await run({ opts: { dsFontFamilies: [] }, html: '<section style="background:#fff;color:var(--brand,#111);font:20px Helvetica"><p style="margin:80px;color:#222;background:var(--surface,#fff)">Hi</p></section>' })
  assert.ok(rep.metrics.colorDecls >= 3)
  assert.equal(rep.metrics.tokenColorDecls + rep.metrics.rawColorDecls, rep.metrics.colorDecls)
  assert.ok(rep.metrics.tokenColorDecls >= 2 && rep.metrics.adherence > 0 && rep.metrics.adherence < 1)
  assert.equal(rep.v, 1)
  assert.deepEqual(rep.stage, { w: 1280, h: 720 })
})

test('work is counted, not timed: a 300-text slide stays near-linear', async () => {
  const cells = Array.from({ length: 300 }, (_, i) => `<p style="position:absolute;margin:0;left:${(i % 20) * 62}px;top:${Math.floor(i / 20) * 44}px;width:56px;font-size:12px">n${i}</p>`).join('')
  const rep = await run({ opts: { dsFontFamilies: [] }, html: `<section style="position:relative;background:#fff;color:#111;font-family:Helvetica">${cells}</section>` })
  assert.equal(rep.metrics.textElements, 300)
  assert.ok(rep.work > 0 && rep.work <= 300 * 60, `work ${rep.work} exceeds 60 per text element`)
  assert.equal(typeof rep.ms, 'number')
})

test('the lint is read-only: it does not mutate the slide', async () => {
  const fx = pos[0]
  const page = await ctx.newPage()
  try {
    await page.setContent(buildSlideDocument(fx.html, null, { version: 1, mode: 'check' }), { waitUntil: 'load' })
    const before = await page.evaluate(() => document.documentElement.outerHTML)
    await lintInPage(page, fx.opts)
    assert.equal(await page.evaluate(() => document.documentElement.outerHTML), before)
  } finally {
    await page.close()
  }
})

// ---- F2: the `only` option and `text_too_small`

test('only: a geometry-only pass reports just the listed rules, skips axe and costs less work (counted, not timed)', async () => {
  const fx = pos.find((f) => f.file === 'contrast-grey-on-white.html')
  const doc = buildSlideDocument(fx.html, null, { version: 1, mode: 'check' })
  const full = await run(fx)
  assert.ok(full.findings.some((f) => f.rule === 'contrast'), 'the full pass sees the contrast defect')
  const page = await ctx.newPage() // a fresh window: setContent on a used page keeps its globals
  try {
    await page.setContent(doc, { waitUntil: 'load' })
    const geo = await lintInPage(page, { dsFontFamilies: [], only: ['out_of_bounds'] })
    assert.equal(await page.evaluate('typeof window.axe'), 'undefined', 'axe is not injected without contrast')
    assert.deepEqual(geo.findings.filter((f) => f.rule !== 'out_of_bounds'), [])
    assert.ok(geo.work < full.work, `work ${geo.work} < ${full.work}`)
  } finally {
    await page.close()
  }
})

test('only: the listed rules still fire, the others are silent, and absent = every rule', async () => {
  const fx = pos.find((f) => f.file === 'text-overlap-stacked.html')
  const all = await run(fx)
  assert.ok(all.findings.some((f) => f.rule === 'text_overlap'))
  const only = await run({ ...fx, opts: { dsFontFamilies: [], only: ['text_overlap'] } })
  assert.deepEqual([...new Set(only.findings.map((f) => f.rule))], ['text_overlap'])
  const none = await run({ ...fx, opts: { dsFontFamilies: [], only: ['out_of_bounds'] } })
  assert.deepEqual(none.findings, [])
  const emptyOnly = await run({ ...fx, opts: { dsFontFamilies: [], only: [] } })
  assert.deepEqual(emptyOnly.findings, [])
})

test('text_too_small: names the element, is a warn, and only:[text_too_small] sees it', async () => {
  const fx = pos.find((f) => f.file === 'text-too-small-caption.html')
  const rep = await run({ ...fx, opts: { dsFontFamilies: [], only: ['text_too_small'] } })
  assert.equal(rep.findings.length, 1)
  const f = rep.findings[0]
  assert.equal(f.rule, 'text_too_small')
  assert.equal(f.severity, 'warn')
  assert.equal(f.detail.fontPx, 11)
  assert.equal(f.detail.minPx, 13)
  assert.match(f.text, /Source/)
})

test('text_too_small: text hidden by zero opacity is exempt', async () => {
  const rep = await run({
    html: '<section style="position:relative"><div style="opacity:0"><p style="font-size:8px">hidden note</p></div></section>',
    opts: { dsFontFamilies: [], only: ['text_too_small'] },
  })
  assert.deepEqual(rep.findings, [])
})

test('text_too_small: opacity 0 on the element itself, and a compounded ~0 opacity, are exempt; a faint but visible one is not', async () => {
  const mk = (inner) => ({ html: `<section style="position:relative">${inner}</section>`, opts: { dsFontFamilies: [], only: ['text_too_small'] } })
  assert.deepEqual((await run(mk('<p style="font-size:8px;opacity:0">own</p>'))).findings, [])
  assert.deepEqual((await run(mk('<div style="opacity:.1"><p style="font-size:8px;opacity:.05">compounded</p></div>'))).findings, [])
  assert.equal((await run(mk('<p style="font-size:8px;opacity:.5">faint</p>'))).findings.length, 1)
})

test('opacity threshold equality: compounded .2 × .05 is hidden from all text rules', async () => {
  const rep = await run({
    html: '<section style="position:relative;font:28px/1 Helvetica,Arial,sans-serif;width:1280px;height:720px">'
      + '<p style="position:absolute;left:80px;top:100px;margin:0">Visible title</p>'
      + '<div style="opacity:.2"><p style="font-size:8px;opacity:.05">Small boundary text</p></div>'
      + '<div style="opacity:.2"><p style="position:absolute;left:80px;top:104px;margin:0;opacity:.05">Hidden twin on top</p></div>'
      + '<div style="opacity:.2"><p style="position:absolute;left:1300px;top:300px;margin:0;opacity:.05">Hidden off the stage</p></div></section>',
    opts: { dsFontFamilies: [] },
  })
  assert.deepEqual(rep.findings.filter((f) => ['text_too_small', 'text_overlap', 'out_of_bounds'].includes(f.rule)), [])
})

test('invisible (opacity 0) text is also kept out of text_overlap and out_of_bounds', async () => {
  const html = '<section style="position:relative;font:28px/1 Helvetica,Arial,sans-serif;width:1280px;height:720px">'
    + '<p style="position:absolute;left:80px;top:100px;margin:0">Visible title</p>'
    + '<p style="position:absolute;left:80px;top:104px;margin:0;opacity:0">Hidden twin on top</p>'
    + '<div style="opacity:0"><p style="position:absolute;left:1300px;top:300px;margin:0">Hidden off the stage</p></div></section>'
  const rep = await run({ html, opts: { dsFontFamilies: [] } })
  assert.deepEqual(rep.findings.filter((f) => f.rule === 'text_overlap' || f.rule === 'out_of_bounds'), [])
})

test('text_too_small: minTextPx moves the floor (13 default)', async () => {
  const fx = neg.find((f) => f.file === 'near-miss-caption-at-floor.html')
  assert.deepEqual((await run(fx)).findings, [])
  const hi = await run({ ...fx, opts: { dsFontFamilies: [], minTextPx: 14 } })
  assert.deepEqual(hi.findings.map((x) => x.rule), ['text_too_small'])
})

// Anti-overfit: every slide specimen of two unrelated design systems gives 0 text_too_small findings.
const walk = (root) => readdirSync(root).flatMap((n) => { const full = join(root, n); return statSync(full).isDirectory() ? walk(full) : [full] })
for (const [name, rel] of [['control-ds', '../scripts/fixtures/deck-baseline/control-ds'], ['neutral', '../scripts/fixtures/ds-specimens/neutral']]) {
  test(`text_too_small: every specimen of ${name} gives 0 findings`, { timeout: 180_000 }, async () => {
    const dir = fileURLToPath(new URL(rel, import.meta.url))
    const entries = walk(dir).map((full) => ({ path: relative(dir, full).split('\\').join('/'), text: async () => readFileSync(full, 'utf8'), bytes: async () => new Uint8Array(readFileSync(full)) }))
    const tpl = await importDesignSystemBundle(entries, { onProgress: () => {}, downscaleImage: null })
    const template = attachDsStylesheet(tpl)
    const tokens = buildDeckTokenStyle(template)
    let measured = 0
    for (const card of tpl.dsCards || []) {
      const html = String(card.html || '')
      if (!['slides', 'templates'].includes(String(card.group || '').toLowerCase())) continue
      if (/<deck-stage\b/i.test(html) || (html.match(/<section\b/gi) || []).length > 1) continue
      const base = await ctx.newPage()
      try {
        await base.setContent(html.replace(/<head[^>]*>/i, (m) => `${m}<style>${tokens}</style>`), { waitUntil: 'load' })
        const section = await base.evaluate(() => {
          const secs = document.querySelectorAll('section')
          if (secs.length === 1) return secs[0].outerHTML
          if (secs.length || !document.body) return ''
          const c = document.body.cloneNode(true)
          c.querySelectorAll('script,style,link,deck-stage').forEach((n) => n.remove())
          return c.innerHTML.trim() ? `<section class="slide">${c.innerHTML}</section>` : ''
        })
        if (!section) continue
        const cand = await ctx.newPage()
        try {
          await cand.setContent(buildSlideDocument(section, template, { version: 2, mode: 'check' }), { waitUntil: 'load' })
          await cand.evaluate('document.fonts.ready')
          const rep = await lintInPage(cand, { dsFontFamilies: [], only: ['text_too_small'] })
          measured++
          assert.deepEqual(rep.findings.map((x) => [card.title, x.path, x.detail]), [], `${name}: ${card.title}`)
        } finally { await cand.close() }
      } finally { await base.close() }
    }
    assert.ok(measured >= 1, 'a specimen was measured')
  })
}

// ---- F8: text_overlap measures the line box, not the font's content area

test('overlap precision: the reproduced invisible overlaps (KPI label/number, stat list) measure 0 text_overlap', async () => {
  for (const file of ['near-miss-overlap-kpi-label-number.html', 'near-miss-overlap-stat-list.html']) {
    const rep = await run(neg.find((f) => f.file === file))
    assert.deepEqual(rep.findings.filter((f) => f.rule === 'text_overlap'), [], file)
  }
})

test('overlap precision: the chart axis ticks through the takeaway (a real defect) still fire, one per tick', async () => {
  const rep = await run(pos.find((f) => f.file === 'text-overlap-chart-axis-through-takeaway.html'))
  const hits = rep.findings.filter((f) => f.rule === 'text_overlap')
  assert.equal(hits.length, 6)
  assert.ok(hits.every((f) => /svg:nth-child\(1\)>text/.test(f.path) && f.detail.with === 'section>div:nth-child(3)'))
})

test('overlap precision: genuinely stacked lines still fire even with a tight line-height', async () => {
  const html = '<section style="position:relative;font:28px/1 Helvetica,Arial,sans-serif;width:1280px;height:720px"><p style="position:absolute;left:80px;top:100px;margin:0">First line of a title</p><p style="position:absolute;left:80px;top:112px;margin:0">Second line sits on top</p></section>'
  const rep = await run({ html, opts: { dsFontFamilies: [] } })
  assert.ok(rep.findings.some((f) => f.rule === 'text_overlap'))
})

test('overlap cutoff is the same on both axes, on glyph ink: under 1 px of ink contact is ignored (0.5), 2 px is reported', async () => {
  const page = await ctx.newPage()
  try {
    for (const axis of ['x', 'y']) {
      for (const [contact, expected] of [[0.5, false], [2, true]]) {
        await page.goto('about:blank')
        await page.setContent('<body style="margin:0"><section style="position:relative;width:1280px;height:720px"><div id="a" style="position:absolute;left:100px;top:100px;margin:0;font:20px/20px Arial,sans-serif;white-space:nowrap">MMMM</div><div id="b" style="position:absolute;left:100px;top:100px;margin:0;font:20px/20px Arial,sans-serif;white-space:nowrap">MMMM</div></section></body>')
        await page.evaluate(([ax, c]) => {
          const a = document.querySelector('#a'), b = document.querySelector('#b')
          const ctx2 = document.createElement('canvas').getContext('2d')
          ctx2.font = getComputedStyle(a).font
          const m = ctx2.measureText('MMMM')
          if (ax === 'x') b.style.left = `${100 + (m.actualBoundingBoxLeft + m.actualBoundingBoxRight) - c}px`
          else b.style.top = `${100 + (m.actualBoundingBoxAscent + m.actualBoundingBoxDescent) - c}px`
        }, [axis, contact])
        const rep = await lintInPage(page, { dsFontFamilies: [], only: ['text_overlap'] })
        assert.equal(rep.findings.length > 0, expected, `${axis} contact ${contact}: ${JSON.stringify(rep.findings.map((f) => f.box))}`)
      }
    }
  } finally {
    await page.close()
  }
})

test('ink measurement is bounded and cached: repeated text and fonts cost one measureText, the budget caps the rest', async () => {
  const para = (i) => `<p style="margin:0;font:16px/1.3 Helvetica,Arial,sans-serif">Same caption</p>`
  const unique = Array.from({ length: 450 }, (_, i) => `<p style="margin:0;font:12px/1.2 Helvetica,Arial,sans-serif">Item number ${i} distinct</p>`).join('')
  const same = await run({ html: `<section style="width:1280px;height:720px;overflow:hidden">${Array.from({ length: 450 }, para).join('')}</section>`, opts: { dsFontFamilies: [], only: ['text_overlap'] } })
  const diff = await run({ html: `<section style="width:1280px;height:720px;overflow:hidden">${unique}</section>`, opts: { dsFontFamilies: [], only: ['text_overlap'] } })
  // work = elements visited + pairs compared + measureText calls + split chars: the identical-text slide adds 1 measure, the distinct one at most the 400 budget
  // both slides compare the same pairs, so the work gap is the measurements alone: 1 (cached) vs at most the 400 budget
  assert.ok(diff.work - same.work <= 400, `distinct ${diff.work} vs same ${same.work}`)
  console.log(`# ink work gap (distinct - identical): ${diff.work - same.work}`)
  assert.ok(diff.work - same.work >= 300, 'the distinct slide really measured')
})

test('inkFallback: a slide that measures everything reports zero fallback lines; a width mismatch (rotated text) is counted as mismatch and stays conservative', async () => {
  const ok = await run({ html: '<section style="width:1280px;height:720px;font:20px Arial,sans-serif"><p style="margin:20px">Plain caption</p></section>', opts: { dsFontFamilies: [], only: ['text_overlap'] } })
  assert.deepEqual(ok.inkFallback, { budget: 0, unavailable: 0, mismatch: 0 })
  const rot = await run({ html: '<section style="width:1280px;height:720px;font:20px Arial,sans-serif"><p style="margin:20px;transform:rotate(90deg);width:300px">Rotated caption text</p></section>', opts: { dsFontFamilies: [], only: ['text_overlap'] } })
  assert.ok(rot.inkFallback.mismatch >= 1, JSON.stringify(rot.inkFallback))
})

// ---- S1: the DS baseline (design-deck-generation §14.2 D-T1): DS-native findings are advisory, the rest stays blocking

const blocking = (rep) => rep.findings.filter((f) => !f.detail.advisory)
const advisoryOf = (rep) => rep.findings.filter((f) => f.detail.advisory === 'ds_native')
async function runDs(fx, withBaseline = true) {
  const page = await ctx.newPage()
  try {
    await page.setContent(buildSlideDocument(fx.html, fx.tpl, { version: 2, mode: 'check' }), { waitUntil: 'load' })
    await page.evaluate('document.fonts.ready.then(() => true)')
    return await lintInPage(page, { dsFontFamilies: [], only: ['contrast', 'text_too_small'], ...(withBaseline ? { dsBaseline: dsBaselineOf(fx.tpl) } : {}) })
  } finally {
    await page.close()
  }
}

test('dsBaselineOf: the floor is the smallest declared px size at or above 9, capped at 13; colours are the palette plus the brand tokens, as #rrggbb', () => {
  assert.equal(dsBaselineOf({ dsCss: '.a{font-size:12px}.b{font-size:9.5px}.c{font-size:20px}' }).floorPx, 9.5)
  assert.equal(dsBaselineOf({ dsCss: '.a{font-size:8px}.b{font-size:12px}' }).floorPx, 12, 'sizes under 9 px are ignored (icons, hairlines)')
  assert.equal(dsBaselineOf({ dsCss: '.a{font-size:15px}.b{font-size:19px}' }).floorPx, 13, 'capped at the engine floor')
  assert.equal(dsBaselineOf({ dsCss: '.a{font:italic 11px/1.2 Georgia}/* font-size:9px */' }).floorPx, 11, 'the font shorthand counts, comments do not')
  assert.equal(dsBaselineOf({ dsCss: '.a{font-size:1.2rem}' }).floorPx, 13, 'relative units are not px declarations')
  assert.equal(dsBaselineOf({}).floorPx, 13)
  assert.equal(dsBaselineOf(null).floorPx, 13)
  const b = dsBaselineOf({ palette: [{ varName: '--x', value: '#ABC' }, { varName: '--y', value: 'rgb(10, 20, 30)' }, { varName: '--z', value: 'not-a-colour' }], primaryColor: '#2A5BD7', secondaryColor: null, accentColor: '#112233', backgroundColor: '#ffffff' })
  assert.deepEqual([...b.colors].sort(), ['#0a141e', '#112233', '#2a5bd7', '#aabbcc', '#ffffff'])
})

test('without a baseline nothing is advisory: today\'s findings are unchanged', async () => {
  for (const fx of [...loadDsNative('neg'), ...loadDsNative('pos')]) {
    const rep = await runDs(fx, false)
    assert.deepEqual(advisoryOf(rep), [], fx.file)
    assert.ok(rep.findings.length > 0, `${fx.file} still reports its finding`)
  }
})

for (const fx of loadDsNative('neg')) {
  test(`ds-native negative: ${fx.file} has 0 blocking findings and its ${fx.advisory.join(',')} finding is advisory`, async () => {
    const rep = await runDs(fx)
    assert.deepEqual(blocking(rep).map((f) => [f.rule, f.detail]), [])
    for (const r of fx.advisory) assert.ok(advisoryOf(rep).some((f) => f.rule === r), `advisory ${r}; got ${JSON.stringify(rep.findings.map((f) => [f.rule, f.detail]))}`)
  })
}
for (const fx of loadDsNative('pos')) {
  test(`ds-native positive: ${fx.file} stays blocking (${fx.expect.join(',')})`, async () => {
    const rep = await runDs(fx)
    for (const r of fx.expect) assert.ok(blocking(rep).some((f) => f.rule === r), `blocking ${r}; got ${JSON.stringify(rep.findings.map((f) => [f.rule, f.detail]))}`)
  })
}

test('text_too_small under a baseline: 12 px is advisory when the DS declares 12 px, blocking at 11 px, and the finding keeps its evidence', async () => {
  const tpl = { dsCss: '.k{font-size:12px}', palette: [{ varName: '--ink', value: '#1d2433' }, { varName: '--panel', value: '#f3efe6' }] }
  const html = (px) => `<section style="position:relative;background:var(--panel);color:var(--ink);font:20px Helvetica,Arial,sans-serif"><p style="margin:80px;font-size:${px}px">Kicker</p></section>`
  const at12 = await runDs({ html: html(12), tpl })
  assert.deepEqual(at12.findings.map((f) => [f.rule, f.detail.advisory, f.detail.fontPx, f.detail.minPx]), [['text_too_small', 'ds_native', 12, 13]])
  const at11 = await runDs({ html: html(11), tpl })
  assert.deepEqual(at11.findings.map((f) => [f.rule, f.detail.advisory ?? null]), [['text_too_small', null]])
})

test('anti-overfit: every specimen of control-ds and neutral gives 0 blocking findings under its own DS baseline', { timeout: 180_000 }, async () => {
  for (const rel of ['../scripts/fixtures/deck-baseline/control-ds', '../scripts/fixtures/ds-specimens/neutral']) {
    const dir = fileURLToPath(new URL(rel, import.meta.url))
    const entries = walk(dir).map((full) => ({ path: relative(dir, full).split('\\').join('/'), text: async () => readFileSync(full, 'utf8'), bytes: async () => new Uint8Array(readFileSync(full)) }))
    const tpl = await importDesignSystemBundle(entries, { onProgress: () => {}, downscaleImage: null })
    const template = attachDsStylesheet(tpl)
    const tokens = buildDeckTokenStyle(template)
    const baseline = dsBaselineOf(template)
    let measured = 0
    for (const card of tpl.dsCards || []) {
      const html = String(card.html || '')
      if (!['slides', 'templates'].includes(String(card.group || '').toLowerCase())) continue
      if (/<deck-stage\b/i.test(html) || (html.match(/<section\b/gi) || []).length > 1) continue
      // the specimen as the DS authored it (its own stylesheet, body-based or <section>): the checker reads the page, not a re-wrapped copy
      const base = await ctx.newPage()
      try {
        await base.setContent(html.replace(/<head[^>]*>/i, (m) => `${m}<style>${tokens}</style>`), { waitUntil: 'load' })
        await base.evaluate('document.fonts.ready.then(() => true)')
        const rep = await lintInPage(base, { dsFontFamilies: [], only: ['contrast', 'text_too_small'], dsBaseline: baseline })
        measured++
        assert.deepEqual(blocking(rep).map((x) => [card.title, x.rule, x.path, x.detail]), [], rel)
      } finally { await base.close() }
    }
    assert.ok(measured >= 1, `${rel}: a specimen was measured`)
  }
})

// --- merged from slideLint.qa-f8-adversarial.test.mjs (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
void describe('qa-f8-adversarial', () => {
// Playwright's own Chromium when installed, else the Google Chrome the unit job ships (as tests/slideLint.test.mjs)
const launch = async () => { try { return await chromium.launch() } catch { return chromium.launch({ channel: 'chrome' }) } }

test('visible glyph overlap survives a sub-pixel line-box contact at a tight line-height', async () => {
  const browser = await launch()
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  try {
    await page.setContent('<body style="margin:0"><section style="position:relative;width:1280px;height:720px"><div id="a" style="position:absolute;left:80px;top:100px;margin:0;color:#111;font:72px/.5 Arial,sans-serif;white-space:nowrap">OVERLAPPING GLYPHS</div><div id="b" style="position:absolute;left:80px;top:100px;margin:0;color:#111;font:72px/.5 Arial,sans-serif;white-space:nowrap">OVERLAPPING GLYPHS</div></section></body>')
    const geometry = await page.evaluate(() => {
      const a = document.querySelector('#a')
      const b = document.querySelector('#b')
      const textRect = (el) => {
        const range = document.createRange()
        range.selectNodeContents(el.firstChild)
        const rect = range.getClientRects()[0]
        return { top: rect.top, bottom: rect.bottom, height: rect.height }
      }
      const lineHeight = parseFloat(getComputedStyle(a).lineHeight)
      const first = textRect(a)
      const yStep = lineHeight - 0.9
      b.style.top = `${100 + yStep}px`
      const second = textRect(b)
      return {
        lineBoxOverlap: lineHeight - yStep,
        contentRectOverlap: Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top),
      }
    })
    assert.ok(geometry.lineBoxOverlap < 1)
    assert.ok(geometry.contentRectOverlap > 10)
    const report = await lintInPage(page, { dsFontFamilies: [], only: ['text_overlap'] })
    assert.ok(report.findings.some((finding) => finding.rule === 'text_overlap'), JSON.stringify(geometry))
  } finally {
    await browser.close()
  }
})

test('a horizontal sub-pixel contact is ignored by the generic one-pixel rule', async () => {
  const browser = await launch()
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  try {
    await page.setContent('<body style="margin:0"><section style="position:relative;width:1280px;height:720px"><div id="a" style="position:absolute;left:100px;top:100px;margin:0;color:#111;font:20px/20px Arial,sans-serif;white-space:nowrap">M</div><div id="b" style="position:absolute;left:100px;top:100px;margin:0;color:#111;font:20px/20px Arial,sans-serif;white-space:nowrap">M</div></section></body>')
    const overlap = await page.evaluate(() => {
      const a = document.querySelector('#a')
      const b = document.querySelector('#b')
      const range = document.createRange()
      range.selectNodeContents(a.firstChild)
      const first = range.getClientRects()[0]
      b.style.left = `${100 + first.width - 0.9}px`
      range.selectNodeContents(b.firstChild)
      const second = range.getClientRects()[0]
      return Math.min(first.right, second.right) - Math.max(first.left, second.left)
    })
    assert.ok(overlap < 1 && overlap > 0)
    const report = await lintInPage(page, { dsFontFamilies: [], only: ['text_overlap'] })
    assert.deepEqual(report.findings.filter((finding) => finding.rule === 'text_overlap'), [])
  } finally {
    await browser.close()
  }
})
})

// --- merged from slideLint.qa-f8-r2-adversarial.test.mjs (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
void describe('qa-f8-r2-adversarial', () => {
// Playwright's own Chromium when installed, else the Google Chrome the unit job ships (as tests/slideLint.test.mjs)
const launch = async () => { try { return await chromium.launch() } catch { return chromium.launch({ channel: 'chrome' }) } }

async function inspectPair({ family, size, text, lineHeightEm, placement }) {
  const browser = await launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    await page.setContent(`<body style="margin:0"><section style="position:relative;width:1280px;height:720px"><div id="a" style="position:absolute;left:80px;top:100px;margin:0;color:#111;font-family:'${family}',sans-serif;font-size:${size}px;line-height:${lineHeightEm};font-weight:400;white-space:nowrap">${text}</div><div id="b" style="position:absolute;left:80px;top:100px;margin:0;color:#111;font-family:'${family}',sans-serif;font-size:${size}px;line-height:${lineHeightEm};font-weight:400;white-space:nowrap">${text}</div></section></body>`)
    const geometry = await page.evaluate(({ family, size, text, placement }) => {
      const first = document.querySelector('#a')
      const second = document.querySelector('#b')
      const range = document.createRange()
      range.selectNodeContents(first.firstChild)
      const firstRect = range.getBoundingClientRect()
      const lineHeight = parseFloat(getComputedStyle(first).lineHeight)
      const clippedHeight = Math.min(firstRect.height, Math.max(lineHeight, 0.75 * size))
      const delta = placement === 'adjacent-line-boxes' ? lineHeight : clippedHeight - 0.5
      second.style.top = `${100 + delta}px`
      range.selectNodeContents(second.firstChild)
      const secondRect = range.getBoundingClientRect()

      const contexts = [document.createElement('canvas').getContext('2d'), document.createElement('canvas').getContext('2d')]
      for (const context of contexts) {
        context.canvas.width = 2000
        context.canvas.height = 1200
        context.font = `400 ${size}px "${family}", sans-serif`
        context.textBaseline = 'alphabetic'
        context.fillStyle = '#111'
      }
      contexts[0].fillText(text, 30, 350)
      contexts[1].fillText(text, 30, 350 + delta)
      const pixels = contexts.map((context) => context.getImageData(0, 0, context.canvas.width, context.canvas.height).data)
      let sharedInkPixels = 0
      for (let i = 3; i < pixels[0].length; i += 4) {
        if (pixels[0][i] > 32 && pixels[1][i] > 32) sharedInkPixels++
      }
      return {
        lineHeight,
        rangeHeight: firstRect.height,
        clippedHeight,
        clippedOverlap: Math.max(0, clippedHeight - delta),
        rangeOverlap: Math.max(0, Math.min(firstRect.bottom, secondRect.bottom) - Math.max(firstRect.top, secondRect.top)),
        sharedInkPixels,
      }
    }, { family, size, text, placement })
    const report = await lintInPage(page, { dsFontFamilies: [], only: ['text_overlap'] })
    return { geometry, overlapFindings: report.findings.filter((finding) => finding.rule === 'text_overlap') }
  } finally {
    await browser.close()
  }
}

test('sub-pixel clipped overlap still detects visible accented Latin ink', async () => {
  const result = await inspectPair({ family: 'Arial', size: 120, text: 'ÁÉÎẞÅ tall ascenders', lineHeightEm: 0.25, placement: 'sub-pixel' })
  assert.ok(result.geometry.clippedOverlap > 0 && result.geometry.clippedOverlap < 1)
  assert.ok(result.geometry.sharedInkPixels > 0, JSON.stringify(result.geometry))
  assert.ok(result.overlapFindings.length > 0, JSON.stringify(result.geometry))
})

test('sub-pixel clipped overlap still detects visible CJK ink', async () => {
  const result = await inspectPair({ family: 'Hiragino Sans GB', size: 120, text: '漢字日本語仮名', lineHeightEm: 0.25, placement: 'sub-pixel' })
  assert.ok(result.geometry.clippedOverlap > 0 && result.geometry.clippedOverlap < 1)
  assert.ok(result.geometry.sharedInkPixels > 0, JSON.stringify(result.geometry))
  assert.ok(result.overlapFindings.length > 0, JSON.stringify(result.geometry))
})

test('large display numbers at the cutoff stay clean when their rendered pixels do not overlap', async () => {
  const result = await inspectPair({ family: 'Arial', size: 260, text: '8888888888', lineHeightEm: 0.25, placement: 'sub-pixel' })
  assert.ok(result.geometry.clippedOverlap > 0 && result.geometry.clippedOverlap < 1)
  assert.equal(result.geometry.sharedInkPixels, 0, JSON.stringify(result.geometry))
  assert.deepEqual(result.overlapFindings, [])
})

test('line-box contact between sparse punctuation with disjoint pixels stays clean', async () => {
  const result = await inspectPair({ family: 'Arial', size: 48, text: '.', lineHeightEm: 0.4, placement: 'adjacent-line-boxes' })
  assert.equal(result.geometry.sharedInkPixels, 0, JSON.stringify(result.geometry))
  assert.deepEqual(result.overlapFindings, [])
})
})

// --- merged from slideLint.qa-f8-r3-budget.test.mjs (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
void describe('qa-f8-r3-budget', () => {
const launch = async () => {
  try { return await chromium.launch() } catch { return chromium.launch({ channel: 'chrome' }) }
}

test('budget exhaustion must not silently miss visible glyph collisions', async () => {
  const browser = await launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    const fillers = Array.from({ length: 400 }, (_, index) =>
      `<p style="position:absolute;left:${10000 + index * 10}px;top:0;margin:0;font:1px/1px Arial,sans-serif;white-space:nowrap">budget-filler-${index}</p>`
    ).join('')
    const text = 'ÁÉÎẞÅ tall ascenders'
    await page.setContent(`<body style="margin:0"><section style="position:relative;width:1280px;height:720px">${fillers}<div id="a" style="position:absolute;left:80px;top:100px;margin:0;font:400 120px/30px Arial,sans-serif;white-space:nowrap">${text}</div><div id="b" style="position:absolute;left:80px;top:100px;margin:0;font:400 120px/30px Arial,sans-serif;white-space:nowrap">${text}</div></section></body>`)
    const geometry = await page.evaluate(() => {
      const first = document.querySelector('#a')
      const second = document.querySelector('#b')
      const range = document.createRange()
      range.selectNodeContents(first.firstChild)
      const firstRect = range.getBoundingClientRect()
      const context = document.createElement('canvas').getContext('2d')
      context.font = getComputedStyle(first).font
      context.textBaseline = 'alphabetic'
      context.measureText(first.textContent)
      const delta = 50
      second.style.top = `${100 + delta}px`
      const contexts = [document.createElement('canvas').getContext('2d'), document.createElement('canvas').getContext('2d')]
      for (const item of contexts) {
        item.canvas.width = 1800
        item.canvas.height = 800
        item.font = getComputedStyle(first).font
        item.textBaseline = 'alphabetic'
        item.fillStyle = '#111'
      }
      contexts[0].fillText(first.textContent, 20, 300)
      contexts[1].fillText(second.textContent, 20, 300 + delta)
      const pixels = contexts.map((item) => item.getImageData(0, 0, item.canvas.width, item.canvas.height).data)
      let sharedInkPixels = 0
      for (let index = 3; index < pixels[0].length; index += 4) {
        if (pixels[0][index] > 32 && pixels[1][index] > 32) sharedInkPixels++
      }
      return { delta, rangeHeight: firstRect.height, lineHeight: parseFloat(getComputedStyle(first).lineHeight), sharedInkPixels }
    })
    const report = await lintInPage(page, { dsFontFamilies: [], only: ['text_overlap'] })
    const findings = report.findings.filter((finding) => finding.rule === 'text_overlap')
    assert.ok(geometry.sharedInkPixels > 0, JSON.stringify(geometry))
    assert.ok(findings.length > 0, JSON.stringify({ geometry, findings }))
    assert.ok(report.inkFallback.budget > 0, 'the degraded lines are counted: ' + JSON.stringify(report.inkFallback))
    await page.close()
  } finally {
    await browser.close()
  }
})

test('budget fallback is conservative: it may over-report disjoint punctuation (never miss), and says so in inkFallback', async () => {
  const browser = await launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    const fillers = Array.from({ length: 400 }, (_, index) =>
      `<p style="position:absolute;left:${10000 + index * 10}px;top:0;margin:0;font:1px/1px Arial,sans-serif;white-space:nowrap">budget-filler-${index}</p>`
    ).join('')
    await page.setContent(`<body style="margin:0"><section style="position:relative;width:1280px;height:720px">${fillers}<div id="a" style="position:absolute;left:80px;top:100px;margin:0;font:400 48px/0.4 Arial,sans-serif;white-space:nowrap">.</div><div id="b" style="position:absolute;left:80px;top:117.8px;margin:0;font:400 48px/0.4 Arial,sans-serif;white-space:nowrap">.</div></section></body>`)
    const geometry = await page.evaluate(() => {
      const first = document.querySelector('#a')
      const second = document.querySelector('#b')
      const range = document.createRange()
      range.selectNodeContents(first.firstChild)
      const firstRect = range.getBoundingClientRect()
      range.selectNodeContents(second.firstChild)
      const secondRect = range.getBoundingClientRect()
      const lineHeight = parseFloat(getComputedStyle(first).lineHeight)
      const fallbackHeight = Math.min(firstRect.height, lineHeight)
      const contexts = [document.createElement('canvas').getContext('2d'), document.createElement('canvas').getContext('2d')]
      for (const context of contexts) {
        context.canvas.width = 200
        context.canvas.height = 500
        context.font = '400 48px Arial'
        context.textBaseline = 'alphabetic'
      }
      contexts[0].fillText('.', 30, 250)
      contexts[1].fillText('.', 30, 267.8)
      const pixels = contexts.map((context) => context.getImageData(0, 0, 200, 500).data)
      let sharedInkPixels = 0
      for (let index = 3; index < pixels[0].length; index += 4) {
        if (pixels[0][index] > 32 && pixels[1][index] > 32) sharedInkPixels++
      }
      return {
        lineHeight,
        rangeHeight: firstRect.height,
        fallbackOverlap: fallbackHeight - (secondRect.top - firstRect.top),
        sharedInkPixels,
      }
    })
    const report = await lintInPage(page, { dsFontFamilies: [], only: ['text_overlap'] })
    const findings = report.findings.filter((finding) => finding.rule === 'text_overlap')
    assert.ok(geometry.fallbackOverlap > 1, JSON.stringify(geometry))
    assert.equal(geometry.sharedInkPixels, 0, JSON.stringify(geometry))
    // decision (QA r3, user): an unmeasured line keeps the pre-ink content-area geometry with no tolerance, so it over-reports here
    assert.ok(findings.length > 0, JSON.stringify({ geometry, findings }))
    assert.ok(report.inkFallback.budget > 0, JSON.stringify(report.inkFallback))
  } finally {
    await browser.close()
  }
})
})

// --- merged from slideLint.qa-r2-spoof.test.mjs (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
void describe('qa-r2-spoof', () => {
let browser
let context

before(async () => {
  try {
    browser = await chromium.launch()
  } catch {
    browser = await chromium.launch({ channel: 'chrome' })
  }
  context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
})

after(async () => {
  await context?.close()
  await browser?.close()
})

async function lint(html, template = null) {
  const page = await context.newPage()
  try {
    await page.setContent(buildSlideDocument(html, template, { version: 1, mode: 'check' }), { waitUntil: 'load' })
    return await lintInPage(page, { dsFontFamilies: [] })
  } finally {
    await page.close()
  }
}

test('an SVG cannot forge a resolved DS image marker to suppress bounds checking', async () => {
  const html = '<section style="position:relative;font:20px sans-serif"><p style="margin:80px">Body</p><svg data-ds-asset-id="decorative-motif" src="forged" style="position:absolute;left:-400px;top:0;width:700px;height:720px"><rect width="700" height="720" fill="red"/></svg></section>'
  const report = await lint(html)
  assert.ok(report.findings.some((finding) => finding.rule === 'out_of_bounds'), JSON.stringify(report.findings))
})

test('a DS marker on an offstage text block does not exempt its content', async () => {
  const html = '<section style="position:relative;font:20px sans-serif"><p data-ds-asset-id="decorative-motif" src="forged" style="position:absolute;left:-40px;top:80px;width:500px">Text stays checked</p></section>'
  const report = await lint(html)
  assert.ok(report.findings.some((finding) => finding.rule === 'out_of_bounds' && finding.severity === 'error'), JSON.stringify(report.findings))
})

test('plain full-bleed overscan and deliberately clipped text still follow literal §4.3 rules', async () => {
  const html = '<section style="position:relative;background:#fff;color:#111;font:20px sans-serif"><p style="margin:80px">Body</p><img alt="" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" style="position:absolute;left:-400px;top:0;width:1000px;height:720px"><p style="position:absolute;left:200px;top:200px;margin:0;width:240px;height:40px;overflow:hidden;white-space:nowrap">This deliberately clipped headline contains much more text than its visible box can show</p></section>'
  const report = await lint(html)
  assert.ok(report.findings.some((finding) => finding.rule === 'out_of_bounds' && finding.severity === 'warn'), JSON.stringify(report.findings))
  assert.ok(report.findings.some((finding) => finding.rule === 'text_overflow' && finding.severity === 'error'), JSON.stringify(report.findings))
})
})

void describe("neutral token pair", () => {
  let browser
  let context

  before(async () => {
    try {
      browser = await chromium.launch()
    } catch {
      browser = await chromium.launch({ channel: 'chrome' })
    }
    context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  })

  after(async () => { await browser?.close() })

  test('neutral DS token background does not authorize its undeclared white-text pair', async () => {
    const manifest = JSON.parse(fs.readFileSync(new URL('../scripts/fixtures/ds-specimens/neutral/_ds_manifest.json', import.meta.url), 'utf8'))
    const template = {
      palette: manifest.tokens.map(({ name, value }) => ({ varName: name, value })),
      dsCss: fs.readFileSync(new URL('../scripts/fixtures/ds-specimens/neutral/colors_and_type.css', import.meta.url), 'utf8'),
    }
    const html = '<section style="position:relative;background:#fff;color:#1d2433;font:20px Arial,sans-serif"><p style="margin:80px;background:#d1491c;color:#fff;padding:12px">Invented white-on-ember pair</p></section>'
    const page = await context.newPage()
    try {
      await page.setContent(buildSlideDocument(html, template, { version: 2, mode: 'check' }), { waitUntil: 'load' })
      await page.evaluate('document.fonts.ready.then(() => true)')
      const report = await lintInPage(page, { dsFontFamilies: [], only: ['contrast'], dsBaseline: dsBaselineOf(template) })
      const contrast = report.findings.find((finding) => finding.rule === 'contrast')
      assert.ok(contrast, 'axe reports contrast below 4.5:1 for normal text')
      assert.equal(contrast.detail.bg.toLowerCase(), '#d1491c', 'the DS token is the background')
      assert.ok(contrast.detail.ratio >= 3 && contrast.detail.ratio < 4.5)
      assert.notEqual(contrast.detail.advisory, 'ds_native', `ratio=${contrast.detail.ratio}, fg=${contrast.detail.fg}, bg=${contrast.detail.bg}`)
    } finally {
      await page.close()
    }
  })
})

void describe("slide lint policy regressions", () => {
  let browser
  let context

  before(async () => {
    try {
      browser = await chromium.launch()
    } catch {
      browser = await chromium.launch({ channel: 'chrome' })
    }
    context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  })

  after(async () => { await browser?.close() })

  async function lint(html, template) {
    const page = await context.newPage()
    try {
      await page.setContent(buildSlideDocument(html, template, { version: 1, mode: 'check' }), { waitUntil: 'load' })
      await page.evaluate('document.fonts.ready.then(() => true)')
      return await lintInPage(page, { dsFontFamilies: [], only: ['contrast', 'text_too_small'], dsBaseline: dsBaselineOf(template) })
    } finally {
      await page.close()
    }
  }

  test('baseline colors contain only colors explicitly declared as DS palette or brand tokens', () => {
    const baseline = dsBaselineOf({ palette: [{ varName: '--ember', value: '#d1491c' }] })
    assert.deepEqual(baseline.colors, ['#d1491c'])
  })

  test('a model-invented white-on-accent pair remains a blocking contrast finding', async () => {
    const template = { palette: [{ varName: '--ember', value: '#d1491c' }] }
    const html = '<section style="position:relative;background:#fff;color:#1d2433;font:20px Arial,sans-serif"><p style="margin:80px;background:#d1491c;color:#fff;padding:12px">Invented white-on-accent pair</p></section>'
    const report = await lint(html, template)
    const contrast = report.findings.find((finding) => finding.rule === 'contrast')
    assert.ok(contrast, 'axe reports the 3:1–4.5:1 small-text contrast violation')
    assert.ok(contrast.detail.ratio >= 3 && contrast.detail.ratio < 4.5)
    assert.notEqual(contrast.detail.advisory, 'ds_native', `ratio=${contrast.detail.ratio}, fg=${contrast.detail.fg}, bg=${contrast.detail.bg}`)
  })

  test('a decorative 9 px DS declaration does not make model-written 9 px body text advisory', async () => {
    const template = { dsCss: '.glyph{font-size:9px}.body{font-size:20px}', palette: [{ varName: '--ink', value: '#1d2433' }, { varName: '--panel', value: '#f3efe6' }] }
    const html = '<section style="position:relative;background:#f3efe6;color:#1d2433;font:20px Arial,sans-serif"><p class="body" style="margin:80px;font-size:9px">Model-written body copy</p></section>'
    const report = await lint(html, template)
    const small = report.findings.find((finding) => finding.rule === 'text_too_small')
    assert.ok(small, 'the absolute 13 px checker floor still finds the body text')
    assert.equal(small.detail.fontPx, 9)
    assert.notEqual(small.detail.advisory, 'ds_native')
  })

  // Decision 3 (kilobrain, on QA r1): the `font:` shorthand IS a declaration. A DS whose own `.foot{font:12px ...}` sets 12 px text declares 12 px, so
  // the floor follows it (12, not 13) and its 12 px footers are DS-native. §14.4's 18 blocking `text_too_small` was an estimate made from `font-size` alone;
  // the real number is 13 (ctl 13, neutral 0).
  test('the font shorthand counts as a DS size declaration (the DS declares 12 px, so the floor is 12)', () => {
    const template = { dsCss: '.foot{font:12px Verdana,sans-serif}.body{font-size:19px}' }
    assert.equal(dsBaselineOf(template).floorPx, 12)
    assert.ok(dsBaselineOf(template).sizes.includes(12))
  })

  // Decision 1: white and black join the set only when the DS CSS declares them (a colour/background value or a token value).
  test('white and black are in the set only when the DS CSS declares them', () => {
    assert.deepEqual(dsBaselineOf({ palette: [{ varName: '--a', value: '#d1491c' }] }).colors, ['#d1491c'])
    const decl = (css) => dsBaselineOf({ dsCss: css }).colors
    assert.deepEqual(decl('.x{color:#fff;background:#d1491c}'), ['#ffffff'], 'only white and black are added from the stylesheet; other colours come from the tokens')
    assert.deepEqual(decl('.x{background-color:black}'), ['#000000'])
    assert.deepEqual(decl(':root{--paper:white;--ink:rgb(0,0,0)}').sort(), ['#000000', '#ffffff'])
    assert.deepEqual(decl('.x{border:1px solid #fff}.y{content:"#000"}/* color:#000 */'), [], 'borders, strings and comments do not declare ink')
  })

  // Decision 2: advisory only at a size the DS declares (+-0.5 px), never under 10 px.
  test('text_too_small is advisory only at a size the DS declares: 13 px is not 12 px, and under 10 px is always blocking', async () => {
    const template = { dsCss: '.k{font-size:12px}.g{font-size:9.5px}.b{font-size:20px}', palette: [{ varName: '--ink', value: '#1d2433' }, { varName: '--panel', value: '#f3efe6' }] }
    const at = async (px) => (await lint(`<section style="position:relative;background:#f3efe6;color:#1d2433;font:20px Arial,sans-serif"><p style="margin:80px;font-size:${px}px">Copy</p></section>`, template)).findings.find((f) => f.rule === 'text_too_small')
    assert.equal((await at(12)).detail.advisory, 'ds_native')
    assert.equal((await at(12.4)).detail.advisory, 'ds_native', 'within 0.5 px')
    assert.equal((await at(11)).detail.advisory, undefined, 'smaller than anything declared at 12 and above')
    assert.equal((await at(9.5)).detail.advisory, undefined, 'declared, but under the 10 px absolute floor')
  })

  test('a size between two declared ones is not DS-native', async () => {
    const template = { dsCss: '.k{font-size:11px}.b{font-size:13px}' }
    const f = (await lint('<section style="position:relative;background:#fff;color:#111;font:20px Arial,sans-serif"><p style="margin:80px;font-size:12px">Copy</p></section>', template)).findings.find((x) => x.rule === 'text_too_small')
    assert.equal(f.detail.advisory, undefined)
  })

  // QA r2 B1: a CSS string literal is text, not a declaration.
  test('CSS string literals do not declare white or black (both quote styles, escaped quotes)', () => {
    const decl = (css) => dsBaselineOf({ dsCss: css }).colors
    assert.deepEqual(decl('.noise::before{content:" color: white"}'), [])
    assert.deepEqual(decl(".noise::before{content:'background:#000'}"), [])
    assert.deepEqual(decl('.n::before{content:"say \\"x\\" color:white"}'), [], 'an escaped quote does not end the string early')
    assert.deepEqual(decl(".n::before{content:'it\\'s background:black'}"), [])
    assert.deepEqual(decl('.a{background:url("data:image/svg+xml;color:white")}'), [], 'a string inside url()')
    assert.deepEqual(decl('.noise::before{content:" color: white"}.panel{background:#fff}'), ['#ffffff'], 'a real declaration next to the string still counts')
    assert.deepEqual(decl('.panel{background:#fff}'), ['#ffffff'])
    assert.deepEqual(decl(".k{font-family:'Georgia';color:#000}"), ['#000000'], 'a quoted font family does not hide the declaration after it')
    assert.deepEqual(dsBaselineOf({ dsCss: '.n::before{content:"font-size:9.5px"}.b{font-size:20px}' }).sizes, [20], 'strings do not declare sizes either')
  })

  // D-T1 caveat, accepted (design-deck-generation §14.2): "both colours are tokens" does not prove the DS pairs them; the 3:1 floor bounds the risk.
  test('pinned decision D-T1: two DS colours the DS never pairs are advisory at 3:1 or better, blocking below it', async () => {
    const template = { dsCss: '.panel{background:#fff}', palette: [{ varName: '--ember', value: '#d1491c' }, { varName: '--soft', value: '#e8b8a8' }] }
    const pair = async (fg, bg) => (await lint(`<section style="position:relative;background:#fff;color:#111;font:20px Arial,sans-serif"><p style="margin:80px;padding:12px;background:${bg};color:${fg}">Never-paired DS colours</p></section>`, template)).findings.find((f) => f.rule === 'contrast')
    const white = await pair('#ffffff', '#d1491c')
    assert.ok(white.detail.ratio >= 3 && white.detail.ratio < 4.5)
    assert.equal(white.detail.advisory, 'ds_native', 'white on ember at 4.48:1: both are DS colours, so advisory by design')
    const low = await pair('#e8b8a8', '#ffffff')
    assert.ok(low.detail.ratio < 3)
    assert.equal(low.detail.advisory, undefined, 'under 3:1 is blocking whatever the colours are')
  })
})
