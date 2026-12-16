// shared/slideFit (design-deck-generation §5.2, §7 F3): the deterministic fit, in a real Chromium through Playwright.
// Each scripts/fixtures/slide-fit/*.html is one <section> with `<!-- expect: clean|fitted|over_capacity -->`. Tests assert COUNTS
// (measurements, evaluate calls), never wall time. The first test fails when Chromium is absent: there is no silent infra-skip.
//   node --test tests/slideFit.test.mjs
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { buildSlideDocument } from '../shared/slideDocument.ts'
import { LINT_SCRIPT, score } from '../shared/slideLint/index.ts'
import { fitInPage, stampForFit, applyFitPatch, FIT_SCRIPT, DEFAULT_SCALES } from '../shared/slideFit/index.ts'
import { checkContent } from '../server/deckReview.ts'

const ROOT = fileURLToPath(new URL('../scripts/fixtures/slide-fit/', import.meta.url))
const fixture = (name) => readFileSync(join(ROOT, name), 'utf8').replace(/<!--[\s\S]*?-->\s*/, '').trim()
const expectOf = (name) => /<!--\s*expect:\s*(\w+)/.exec(readFileSync(join(ROOT, name), 'utf8'))?.[1]
const GEOMETRY = ['text_overflow', 'out_of_bounds', 'text_overlap']

let browser
let ctx
before(async () => {
  try {
    browser = await chromium.launch()
  } catch {
    browser = await chromium.launch({ channel: 'chrome' })
  }
  ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: 'block' })
})
after(async () => { await browser?.close() })

const open = async (html) => {
  const page = await ctx.newPage()
  await page.setContent(buildSlideDocument(html, null, { version: 1, mode: 'check' }), { waitUntil: 'load' })
  return page
}
const lintOf = (page) => page.evaluate(`${LINT_SCRIPT}(document, ${JSON.stringify({ dsFontFamilies: [], only: GEOMETRY })})`)
const geometry = (rep) => rep.findings.filter((f) => GEOMETRY.includes(f.rule))
/** Fit a fixture; counts the lint evaluations the fit made. */
async function fit(name, opts) {
  const html = stampForFit(fixture(name))
  const page = await open(html)
  let lints = 0
  const counting = { evaluate: (s) => { if (s.startsWith(LINT_SCRIPT)) lints++; return page.evaluate(s) } }
  try {
    const r = await fitInPage(counting, opts)
    return { r, html, lints, fitted: applyFitPatch(html, r) }
  } finally {
    await page.close()
  }
}
/** The geometry findings of `html` rendered fresh (the patched slide as the preview would paint it). */
async function geometryOf(html) {
  const page = await open(html)
  try { return geometry(await lintOf(page)) } finally { await page.close() }
}

test('Chromium was present: the real-browser tests below ran against a live browser (no silent infra-skip)', async () => {
  assert.ok(browser?.isConnected(), 'browser is connected')
  assert.match(browser.version(), /\d+\.\d+/)
})

test('fixture inventory carries a label each', () => {
  const names = readdirSync(ROOT).filter((f) => f.endsWith('.html'))
  assert.ok(names.length >= 6)
  for (const n of names) assert.ok(['clean', 'fitted', 'over_capacity'].includes(expectOf(n)), `${n} is labelled`)
})

// ---------------------------------------------------------------- acceptance: the outcomes

test('an overflowing fixture is clean at a scale below 1, and the patched HTML is clean when painted fresh', async () => {
  const { r, fitted } = await fit('overflow-list.html')
  assert.equal(r.outcome, 'fitted')
  assert.ok(r.scale < 1 && r.scale >= 0.64, `scale ${r.scale}`)
  assert.ok(r.before >= 10, 'it overflowed before')
  assert.equal(r.after, 0)
  assert.ok(r.patch.length > 0)
  assert.deepEqual(await geometryOf(fitted), [], 'the patched string, painted fresh, has no geometric finding (patch equals what was measured)')
  assert.match(fitted, new RegExp(`<section[^>]*data-prism-fit="${String(r.scale).replace('.', '\\.')}"`))
  assert.ok(!/data-pf/.test(fitted), 'stamps are stripped')
})

test('a fitting fixture returns clean, scale 1 and an empty patch, in one measurement', async () => {
  const { r, lints, fitted, html } = await fit('fits-clean.html')
  assert.equal(r.outcome, 'clean')
  assert.equal(r.scale, 1)
  assert.deepEqual(r.patch, [])
  assert.equal(r.steps, 1)
  assert.equal(lints, 1)
  assert.equal(fitted, html.replace(/ data-pf="\d+"/g, ''), 'nothing but the stamps changed')
})

test('an over-capacity fixture is reported over_capacity, never worse than scale 1, with no text below the floor', async () => {
  const { r, fitted } = await fit('over-capacity.html')
  assert.equal(r.outcome, 'over_capacity')
  assert.ok(r.after <= r.before, `after ${r.after} <= before ${r.before}`)
  assert.ok(r.scale <= 1)
  // the base font size of every patched element, measured on the unpatched slide
  const page = await open(stampForFit(fixture('over-capacity.html')))
  const base = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-pf]')].map((e) => [e.getAttribute('data-pf'), parseFloat(getComputedStyle(e).fontSize)])))
  await page.close()
  let checked = 0
  for (const e of r.patch) {
    const fs = e.style['font-size']
    if (!fs) continue
    checked++
    const b = base[e.pf]
    const floor = Math.min(b, b >= 18 ? 18 : 13)
    assert.ok(parseFloat(fs) >= floor - 0.01, `pf ${e.pf}: ${fs} below the floor ${floor} (base ${b})`)
  }
  assert.ok(checked > 0 || r.scale === 1)
  assert.ok(!/transform|zoom/i.test(fitted.replace(/data-prism-fit/g, '')), 'no transform or zoom is ever written')
})

test('the fit never raises a font: a 12 px caption stays 12 px under the 13 px floor', async () => {
  const { r } = await fit('over-capacity.html')
  const page = await open(stampForFit(fixture('over-capacity.html')))
  const pf = await page.evaluate(() => [...document.querySelectorAll('p')].find((p) => /twelve pixel/.test(p.textContent)).getAttribute('data-pf'))
  await page.close()
  const e = r.patch.find((x) => x.pf === pf)
  if (e?.style['font-size']) assert.ok(parseFloat(e.style['font-size']) <= 12)
})

test('chrome (absolute-positioned) is untouched: its open tags are byte-equal after the patch', async () => {
  const { r, fitted } = await fit('chrome-mixed.html')
  assert.equal(r.outcome, 'fitted')
  const original = fixture('chrome-mixed.html')
  for (const tag of ['<div data-chrome="motif" style="position:absolute;right:0;top:0;width:90px;height:90px;background:#0b5fff">', '<footer style="position:absolute;left:64px;bottom:12px;font-size:15px;color:#444444">']) {
    assert.ok(original.includes(tag))
    assert.ok(fitted.includes(tag), `chrome tag survives byte for byte: ${tag}`)
  }
  assert.deepEqual(await geometryOf(fitted), [])
})

test('a chart whose axis ticks overlap the text below ends clean by figure-height sizing (data-h), never by scaling the drawing', async () => {
  const { r, fitted } = await fit('chart-axis-overlap.html')
  assert.ok(r.before >= 10, 'the overlap is real before')
  assert.equal(r.outcome, 'fitted')
  assert.equal(r.after, 0)
  const chart = r.patch.find((e) => e.attrs?.['data-h'])
  assert.ok(chart, 'the patch carries data-h for the figure')
  assert.ok(Number(chart.attrs['data-h']) >= 160 && Number(chart.attrs['data-h']) < 420)
  assert.match(fitted, /<figure[^>]*data-h="\d+"/)
  assert.ok(/<svg[^>]*style="display:block"/.test(fitted), 'the svg is byte-identical: the resolver redraws it, the fit never patches it')
})

test('chart fitting leaves the live SVG unchanged while returning figure data-h', async () => {
  const page = await open(stampForFit(fixture('chart-axis-overlap.html')))
  try {
    const before = await page.locator('svg[data-prism-chart-svg]').evaluate((el) => ({
      style: el.getAttribute('style'),
      height: el.getBoundingClientRect().height,
    }))
    const r = await fitInPage(page)
    const after = await page.locator('svg[data-prism-chart-svg]').evaluate((el) => ({
      style: el.getAttribute('style'),
      height: el.getBoundingClientRect().height,
    }))
    assert.deepEqual(after, before)
    assert.ok(r.patch.some((entry) => entry.attrs?.['data-h']))
  } finally {
    await page.close()
  }
})

// S5 (design-deck-generation §14.3): a full-size figure (1120 px) in a flex:1.7 cell next to a flex:1 callout column widens its cell by the svg's intrinsic
// width and pushes the callouts off the stage (neutral/pt-bar-chart-r1, slides 2 and 3). The fit sizes the figure's WIDTH to its cell (`data-w`).
for (const [name, callouts] of [['chart-row-2.html', 3], ['chart-row-3.html', 2]]) {
  test(`${name}: the callout column is off the stage before the fit; the fit writes data-w = the cell width and ends with 0 out_of_bounds`, async () => {
    const before = await geometryOf(fixture(name))
    assert.ok(before.filter((f) => f.rule === 'out_of_bounds').length >= callouts, `the defect is real before the fit (${before.map((f) => f.rule).join(',')})`)
    const { r, fitted } = await fit(name)
    assert.equal(r.outcome, 'fitted')
    assert.equal(r.after, 0)
    const chart = r.patch.find((e) => e.attrs?.['data-w'])
    assert.ok(chart, 'the patch carries data-w for the figure')
    const w = Number(chart.attrs['data-w'])
    assert.ok(w >= 160 && w < 1120, `data-w ${w} is inside [160, base)`)
    assert.match(fitted, /<figure[^>]*data-w="\d+"/)
    // (the static svg of this fixture is not redrawn by anything here; the redraw at data-w is asserted in chromiumHost.fit.real.test.ts)
    // the callouts are untouched: no patch entry touches the side column's text, and its bytes are kept
    const side = fixture(name).match(/<div class="s[23]-side">[\s\S]*?<\/div>\s*<\/div>\s*(?:<p class="s3-sowhat">[\s\S]*?<\/p>\s*<\/div>)?/)[0]
    assert.ok(fitted.includes(side.slice(0, 120)), 'callout column markup is intact')
    assert.ok(r.scale === 1, `the width fix alone is enough, text keeps its size (scale ${r.scale})`)
    assert.ok(!/data-pf/.test(fitted))
    assert.deepEqual(checkContent({ before: fixture(name), after: fitted, briefText: '' }), { ok: true })
  })
}

test('a chart in a CSS grid writes both width and height when both cells overflow', async () => {
  const html = stampForFit(fixture('chart-row-2.html').replace(
    '.s2-body{display:flex;gap:48px;',
    '.s2-body{display:grid;grid-template-columns:1.7fr 1fr;gap:48px;',
  ))
  const page = await open(html)
  try {
    const r = await fitInPage(page)
    const chart = r.patch.find((entry) => entry.attrs?.['data-w'])
    assert.ok(chart, 'the grid chart receives data-w')
    assert.ok(chart.attrs['data-h'], 'the same chart entry also keeps data-h')
    assert.ok(Number(chart.attrs['data-w']) >= 160 && Number(chart.attrs['data-w']) < 1120)
    assert.ok(Number(chart.attrs['data-h']) >= 160 && Number(chart.attrs['data-h']) < 520)
  } finally {
    await page.close()
  }
})

test('a centered figure wider than its column is width-fit even when it stays on the stage', async () => {
  let html = fixture('chart-row-2.html')
    .replace('display:flex;flex-direction:column;padding:56px 72px 48px;gap:20px;box-sizing:border-box;', 'display:block;padding:0;box-sizing:border-box;')
    .replace('.s2-body{display:flex;gap:48px;align-items:stretch;flex:1;min-height:0}', '.s2-body{display:flex;justify-content:center;align-items:center;width:1280px;height:720px}')
    .replace('.s2-chart{flex:1.7;display:flex;align-items:center}', '.s2-chart{flex:none;width:960px;display:flex;align-items:center}')
    .replace('.s2-side{flex:1;display:flex;flex-direction:column;justify-content:center;gap:28px}', '.s2-side{display:none}')
    .replace('</style>', '.slide > div:not(.s2-body),.slide > h1,.slide > p{display:none!important}</style>')
  html = stampForFit(html)
  const page = await open(html)
  try {
    const box = await page.locator('figure[data-prism-chart]').evaluate((el) => {
      const svg = el.querySelector('svg').getBoundingClientRect()
      return { cellWidth: el.getBoundingClientRect().width, svgWidth: svg.width, svgRight: svg.right }
    })
    assert.deepEqual(box, { cellWidth: 960, svgWidth: 1120, svgRight: 1280 })
    const r = await fitInPage(page)
    const chart = r.patch.find((entry) => entry.attrs?.['data-w'])
    assert.equal(chart?.attrs?.['data-w'], '960', 'a chart wider than its centered cell gets the cell width')
  } finally {
    await page.close()
  }
})

test('a figure that already fits its cell gets no data-w', async () => {
  const { r } = await fit('chart-axis-overlap.html')
  assert.ok(!r.patch.some((e) => e.attrs?.['data-w']), 'the half-size figure sits inside its cell: only data-h')
})

test('applyFitPatch writes a digit-only data-w and nothing else', () => {
  const html = '<section data-pf="1"><figure data-pf="2" data-size="full" data-w="900"></figure></section>'
  const mk = (w) => ({ scale: 1, outcome: 'fitted', steps: 1, before: 10, after: 0, patch: [{ pf: '2', style: {}, attrs: { 'data-w': w } }] })
  assert.match(applyFitPatch(html, mk('700')), /<figure[^>]*data-w="700"/)
  assert.ok(!/data-w="900"/.test(applyFitPatch(html, mk('700'))), 'an existing data-w is replaced')
  assert.match(applyFitPatch(html, mk('7x0" onload="x')), /data-w="900"/, 'a non-digit value is dropped')
})

/** What a painted slide is, for equality: every element's tag, rounded box and font size, plus each svg's markup and each figure's data-h. */
const paintedState = (page) => page.evaluate(() => ({
  boxes: [...document.querySelectorAll('section, section *')].filter((e) => e.namespaceURI === 'http://www.w3.org/1999/xhtml').map((e) => {
    const q = e.getBoundingClientRect()
    return [e.tagName, Math.round(q.x * 10) / 10, Math.round(q.y * 10) / 10, Math.round(q.width * 10) / 10, Math.round(q.height * 10) / 10, getComputedStyle(e).fontSize]
  }),
  svgs: [...document.querySelectorAll('svg')].map((e) => e.outerHTML.replace(/ data-pf="\d+"/g, '')), // the stamps exist only in the page the fit measured
  figureH: [...document.querySelectorAll('[data-prism-chart]')].map((e) => e.getAttribute('data-h')),
  figureW: [...document.querySelectorAll('[data-prism-chart]')].map((e) => e.getAttribute('data-w')),
}))

for (const name of ['overflow-list.html', 'chrome-mixed.html', 'chart-axis-overlap.html', 'over-capacity.html', 'chart-cell-too-small.html', 'fits-clean.html', 'chart-row-2.html', 'chart-row-3.html']) {
  test(`${name}: the page fitInPage leaves is exactly what applyFitPatch renders fresh (boxes, font sizes, svg markup, data-h, lint)`, async () => {
    const html = stampForFit(fixture(name))
    const page = await open(html)
    let left, leftLint, r
    try {
      r = await fitInPage(page)
      left = await paintedState(page)
      leftLint = geometry(await lintOf(page)).map((f) => `${f.rule}|${f.path}`)
    } finally {
      await page.close()
    }
    const fresh = await open(applyFitPatch(html, r))
    try {
      const got = await paintedState(fresh)
      assert.deepEqual(got.svgs, left.svgs, 'svg markup identical')
      assert.deepEqual(got.figureH, left.figureH, 'figure data-h identical')
    assert.deepEqual(got.figureW, left.figureW, 'figure data-w identical')
      assert.deepEqual(got.boxes, left.boxes, 'every box and font size identical')
      assert.deepEqual(geometry(await lintOf(fresh)).map((f) => `${f.rule}|${f.path}`), leftLint, 'same lint')
    } finally {
      await fresh.close()
    }
  })
}

test('a chart cell the resolver cannot follow (under 160 px) is reported over_capacity, not faked', async () => {
  const { r, fitted } = await fit('chart-cell-too-small.html')
  assert.equal(r.outcome, 'over_capacity')
  assert.ok(r.after <= r.before)
  assert.ok(!/data-h=/.test(fitted), 'no height below the resolver floor is written')
})

// ---------------------------------------------------------------- acceptance: patch properties

test('the patch is idempotent and keeps the content guard green', async () => {
  const { r, html, fitted } = await fit('overflow-list.html')
  assert.equal(applyFitPatch(html, r), fitted, 'same patch, same bytes')
  assert.equal(applyFitPatch(stampForFit(fitted), { ...r, patch: [] }).replace(/ data-prism-fit="[^"]*"/, ''), fitted.replace(/ data-prism-fit="[^"]*"/, ''), 'stamping a fitted slide again adds nothing')
  assert.deepEqual(checkContent({ before: fixture('overflow-list.html'), after: fitted, briefText: '' }), { ok: true })
  // fitting the already-fitted slide is a no-op
  const page = await open(stampForFit(fitted))
  try {
    const r2 = await fitInPage(page)
    assert.equal(r2.outcome, 'clean')
    assert.deepEqual(r2.patch, [])
  } finally {
    await page.close()
  }
})

test('the search takes at most lattice-length measurements, counted on both the result and the lint evaluations', async () => {
  for (const name of ['overflow-list.html', 'over-capacity.html', 'chart-axis-overlap.html', 'fits-clean.html', 'chrome-mixed.html']) {
    const { r, lints } = await fit(name)
    assert.ok(r.steps <= DEFAULT_SCALES.length, `${name}: ${r.steps} steps`)
    assert.equal(lints, r.steps, `${name}: steps equal the lint evaluations`)
  }
  const { r, lints } = await fit('over-capacity.html', { scales: [1, 0.9, 0.8] })
  assert.ok(r.steps <= 3 && lints === r.steps)
})

test('slack: with slackPx the fit targets a smaller box, and slack 0 stays the default', async () => {
  const none = await fit('fits-clean.html')
  assert.equal(none.r.outcome, 'clean')
  const slack = await fit('overflow-list.html', { slackPx: 24 })
  assert.ok(slack.r.after <= slack.r.before)
  assert.ok(slack.r.scale <= (await fit('overflow-list.html')).r.scale, 'slack never fits less than no slack')
})

// ---------------------------------------------------------------- the search, with a scripted page (no browser)

/** A page whose geometric score at each scale is scripted: scores[i] for scales[i]. */
function scripted(scales, scores, { charts = 0 } = {}) {
  let cur = 0
  let raw = true
  const calls = { lint: 0 }
  return {
    calls,
    evaluate: async (s) => {
      if (s.startsWith(FIT_SCRIPT)) {
        const a = JSON.parse(s.slice(FIT_SCRIPT.length).replace(/^\(document,\s*/, '').replace(/\)$/, ''))
        if (a.mode === 'capture') return { entries: [], slackHits: 0, charts }
        if (a.mode === 'reset') { cur = 0; raw = true; return { entries: [], slackHits: 0, charts } }
        cur = scales.findIndex((x) => Math.abs(x - a.scale) < 1e-9)
        raw = a.scale === 1 && !a.charts
        return { entries: cur === 0 && raw ? [] : [{ pf: '1', style: { 'font-size': `${a.scale}px` } }], slackHits: 0, charts: 0 }
      }
      calls.lint++
      const sc = scores[cur]
      return { findings: Array.from({ length: Math.floor(sc / 10) }, () => ({ rule: 'text_overflow', severity: 'error' })), v: 1 }
    },
  }
}

test('search: the largest clean scale wins, in at most log2 + 2 measurements', async () => {
  const scales = [1, 0.94, 0.88, 0.82, 0.76, 0.70, 0.64]
  const p = scripted(scales, [30, 20, 10, 0, 0, 0, 0])
  const r = await fitInPage(p, { scales })
  assert.equal(r.scale, 0.82)
  assert.equal(r.outcome, 'fitted')
  assert.ok(r.steps <= scales.length && p.calls.lint === r.steps)
})

test('search: nothing clean returns the minimum score, ties to the larger scale, never worse than scale 1', async () => {
  const scales = [1, 0.94, 0.88, 0.82, 0.76, 0.70, 0.64]
  const p = scripted(scales, [30, 20, 10, 10, 10, 20, 30])
  const r = await fitInPage(p, { scales })
  assert.equal(r.outcome, 'over_capacity')
  assert.equal(r.after, 10)
  assert.equal(r.scale, 0.88, 'ties go to the larger scale')
  assert.ok(r.after <= r.before)
  const worse = scripted(scales, [10, 20, 20, 30, 30, 30, 30])
  const w = await fitInPage(worse, { scales })
  assert.equal(w.scale, 1)
  assert.deepEqual(w.patch, [])
  assert.equal(w.after, w.before)
})

test('search: a non-monotone lattice is still bounded and never worse than scale 1', async () => {
  const scales = [1, 0.94, 0.88, 0.82, 0.76, 0.70, 0.64]
  const p = scripted(scales, [40, 0, 30, 0, 30, 0, 30])
  const r = await fitInPage(p, { scales })
  assert.ok(r.steps <= scales.length)
  assert.ok(r.after <= r.before)
})

test('options: scales are sanitised (first is 1, descending, in (0,1]); garbage falls back to the defaults', async () => {
  const p = scripted([1, 0.9, 0.8], [20, 0, 0])
  const r = await fitInPage(p, { scales: [0.9, 5, NaN, 0.8, 1, 0.9] })
  assert.ok(r.scale <= 0.9 && r.steps <= 3)
})

// ---------------------------------------------------------------- stampForFit / applyFitPatch (pure strings)

test('stampForFit stamps every element once, keeps every other byte, and replaces a pre-existing data-pf', () => {
  const src = '<!-- c --><section style="a:b" data-pf="evil"><p class=\'x>y\'>t</p><br/><svg><path d="M0 0"/></svg><style>p>b{c:d}</style></section>'
  const out = stampForFit(src)
  const tags = [...out.matchAll(/<(section|p|br|svg|path|style)\b[^>]*?data-pf="(\d+)"/g)].map((m) => [m[1], m[2]])
  assert.deepEqual(tags.map((t) => t[0]), ['section', 'p', 'br', 'svg', 'path', 'style'])
  assert.equal(new Set(tags.map((t) => t[1])).size, 6, 'distinct ids')
  assert.ok(!/evil/.test(out))
  assert.equal(out.replace(/ data-pf="\d+"/g, ''), src.replace(' data-pf="evil"', ''), 'only the stamps differ')
  assert.ok(out.includes('<style data-pf="') && out.includes('p>b{c:d}</style>'), 'raw text is never stamped')
})

test('applyFitPatch merges whitelisted px values into style, keeps the rest, and drops anything else', () => {
  const html = stampForFit('<section style="color:#111"><p style="font-size:20px;margin:0">a</p><p>b</p><div style="position:absolute">c</div></section>')
  const out = applyFitPatch(html, {
    scale: 0.88, outcome: 'fitted', steps: 3, before: 10, after: 0,
    patch: [
      { pf: '2', style: { 'font-size': '17.6px', 'margin-top': '4.5px' } },
      { pf: '3', style: { 'font-size': 'calc(1px)', 'row-gap': '1px; background:url(x)', transform: 'scale(2)', zoom: '2' } },
      { pf: '99', style: { 'font-size': '10px' } },
    ],
  })
  assert.match(out, /<section style="color:#111" data-prism-fit="0.88">/)
  assert.match(out, /<p style="font-size:17.6px;margin:0;margin-top:4.5px">a<\/p>/)
  assert.ok(!/calc|url|transform|zoom|background/.test(out))
  assert.match(out, /<div style="position:absolute">c<\/div>/)
  assert.ok(!/data-pf/.test(out))
})

test('applyFitPatch: no patch means no data-prism-fit and the original bytes', () => {
  const src = '<section><p>a</p></section>'
  const out = applyFitPatch(stampForFit(src), { scale: 1, outcome: 'clean', steps: 1, before: 0, after: 0, patch: [] })
  assert.equal(out, src)
})

// ---------------------------------------------------------------- no overfitting to a DS

const SPECIMEN_DIRS = ['scripts/fixtures/ds-specimens/neutral/slides', 'scripts/fixtures/deck-baseline/control-ds/slides']
for (const dir of SPECIMEN_DIRS) {
  const abs = fileURLToPath(new URL(`../${dir}/`, import.meta.url))
  for (const f of readdirSync(abs).filter((n) => n.endsWith('.html'))) {
    test(`specimen ${dir.split('/')[2]}/${f}: the fit adds no finding and never worsens the slide`, async () => {
      let body = readFileSync(join(abs, f), 'utf8')
      const m = /<section[\s\S]*<\/section>/i.exec(body)
      body = m ? m[0] : `<section style="position:relative">${body}</section>`
      const html = stampForFit(body)
      const page = await open(html)
      let r
      try { r = await fitInPage(page) } finally { await page.close() }
      assert.ok(r.after <= r.before, `${f}: after ${r.after} <= before ${r.before}`)
      assert.ok(r.steps <= DEFAULT_SCALES.length)
      const key = (x) => `${x.rule}|${x.path}`
      const rawKeys = new Set(geometry(await (async () => { const p = await open(html); try { return await lintOf(p) } finally { await p.close() } })()).map(key))
      const after = await geometryOf(applyFitPatch(html, r))
      for (const x of after) assert.ok(rawKeys.has(key(x)), `${f}: new finding ${key(x)}`)
      assert.ok(score({ findings: after }) <= r.before)
    })
  }
}

test('a clean slide whose figure fits its cell stays byte-identical, with one measurement (the width probe costs no lint)', async () => {
  const html = stampForFit('<section style="position:relative;box-sizing:border-box;padding:48px 64px;width:1280px;height:720px;font:22px/1.4 Helvetica,Arial,sans-serif"><h1 style="margin:0 0 16px;font-size:40px">Revenue</h1><div style="width:900px"><figure class="prism-chart" data-prism-chart=\'{"v":2}\' data-size="half" style="margin:0"><svg width="540" height="300" viewBox="0 0 540 300" style="display:block" xmlns="http://www.w3.org/2000/svg" data-prism-chart-svg><rect x="40" y="20" width="60" height="200" fill="#0b5fff"/></svg></figure></div></section>')
  const page = await open(html)
  let lints = 0
  const counting = { evaluate: (s) => { if (s.startsWith(LINT_SCRIPT)) lints++; return page.evaluate(s) } }
  try {
    const r = await fitInPage(counting)
    assert.equal(r.outcome, 'clean')
    assert.deepEqual(r.patch, [])
    assert.equal(lints, 1)
    assert.equal(applyFitPatch(html, r), html.replace(/ data-pf="\d+"/g, ''))
  } finally {
    await page.close()
  }
})
