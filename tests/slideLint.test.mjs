// The slide checker (shared/slideLint) against hand-labeled fixtures, rendered in a
// real Chromium through Playwright. Each scripts/fixtures/slide-lint/{pos,neg}/*.html
// is one <section>; a positive carries `<!-- expect: rule … -->` (100% recall: every
// listed rule must be reported), a negative must produce zero findings. Per-fixture
// options come from `<!-- opts: {json} -->`. The slide is wrapped by the same
// buildSlideDocument('check') the render host will use (CSP, no network).
//   node --test tests/slideLint.test.mjs
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { buildSlideDocument } from '../shared/slideDocument.ts'
import { lintInPage, score } from '../shared/slideLint/index.ts'

const ROOT = fileURLToPath(new URL('../scripts/fixtures/slide-lint/', import.meta.url))
const RULES = ['text_overflow', 'out_of_bounds', 'text_overlap', 'misalignment', 'spacing', 'contrast', 'font_fallback', 'broken_asset', 'unknown_token', 'empty_slide']

function load(kind) {
  return readdirSync(join(ROOT, kind)).filter((f) => f.endsWith('.html')).sort().map((file) => {
    const html = readFileSync(join(ROOT, kind, file), 'utf8')
    const expect = (html.match(/<!--\s*expect:\s*([^>]*?)\s*-->/)?.[1] || '').split(/\s+/).filter(Boolean)
    const opts = JSON.parse(html.match(/<!--\s*opts:\s*(\{.*?\})\s*-->/)?.[1] || '{}')
    const needsDs = /<!--\s*ds:\s*tokens\s*-->/.test(html)
    return { file, html, expect, needsDs, opts: { dsFontFamilies: [], ...opts } }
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
