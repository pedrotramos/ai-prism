// S10 (design-deck-generation §14, row 3b, D-T2): before the shrink search the fit raises flow text the model wrote below min(13 px, the DS minimum).
//   node --test tests/slideFit.floorLift.test.mjs
// Synthetic, token-free fixtures: a 12 px footer/eyebrow in a flowing slide; the DS minimum comes from `dsBaselineOf`, never from a brand.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { buildSlideDocument } from '../shared/slideDocument.ts'
import { dsBaselineOf } from '../shared/slideLint/index.ts'
import { fitInPage, stampForFit, applyFitPatch } from '../shared/slideFit/index.ts'
import { SLIDE_MATERIALIZE_POLICY } from '../server/deckHtmlPolicy.ts'

let browser
let ctx
before(async () => {
  try { browser = await chromium.launch() } catch { browser = await chromium.launch({ channel: 'chrome' }) }
  ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: 'block' })
})
after(async () => { await browser?.close() })

const slide = (footPx, extra = '') => `<section style="position:relative;display:flex;flex-direction:column;box-sizing:border-box;width:1280px;height:720px;padding:56px 72px;background:#ffffff;color:#111111;font:24px/1.4 Helvetica,Arial,sans-serif"><h1 style="margin:0 0 24px;font-size:44px;line-height:1.2">Plan</h1><p style="margin:0;font-size:24px">Body copy that fits.</p><div style="margin-top:auto;font-size:${footPx}px;line-height:1.3">Source: internal, 2026</div>${extra}</section>`

async function fit(html, opts) {
  const stamped = stampForFit(html)
  const page = await ctx.newPage()
  try {
    await page.setContent(buildSlideDocument(stamped, null, { version: 1, mode: 'check' }), { waitUntil: 'load' })
    const r = await fitInPage(page, opts)
    const fontOf = await page.evaluate(() => [...document.querySelectorAll('section div')].map((e) => getComputedStyle(e).fontSize))
    return { r, stamped, fontOf, fitted: applyFitPatch(stamped, r) }
  } finally { await page.close() }
}

test('a 12 px footer in a DS whose smallest size is 15 px is lifted to 13 px at scale 1, reported as fitted', async () => {
  const { floorPx } = dsBaselineOf({ dsCss: '.a{font-size:15px}.b{font-size:19px}' })
  const { r, fontOf, fitted } = await fit(slide(12), { dsFloorPx: floorPx })
  assert.equal(r.scale, 1)
  assert.equal(r.outcome, 'fitted')
  assert.deepEqual(fontOf, ['13px'])
  assert.match(fitted, /font-size:\s*13px/)
  assert.match(fitted, /line-height:\s*16\.9px/, 'the line height follows the size')
})

test('a 12 px eyebrow in a DS that declares 12 px is untouched', async () => {
  const { floorPx } = dsBaselineOf({ dsCss: '.eyebrow{font-size:12px}.b{font-size:20px}' })
  assert.equal(floorPx, 12)
  const { r, fontOf } = await fit(slide(12), { dsFloorPx: floorPx })
  assert.equal(r.outcome, 'clean')
  assert.deepEqual(r.patch, [])
  assert.deepEqual(fontOf, ['12px'])
})

test('a DS minimum between the text and 13 px lifts only to the DS minimum (min(13, DS))', async () => {
  const { fontOf } = await fit(slide(10), { dsFloorPx: 12 })
  assert.deepEqual(fontOf, ['12px'])
})

test('with no DS floor given, the engine floor (13 px) applies; text at or above it is never touched', async () => {
  assert.deepEqual((await fit(slide(11), {})).fontOf, ['13px'])
  const ok = await fit(slide(13), {})
  assert.equal(ok.r.outcome, 'clean')
  assert.deepEqual(ok.r.patch, [])
})

test('chrome (absolute) text and svg text are not lifted: they are the DS frame', async () => {
  const chrome = '<div style="position:absolute;left:72px;bottom:16px;font-size:11px">chrome footer</div>'
  const { r, fontOf } = await fit(slide(13, chrome), { dsFloorPx: 13 })
  assert.equal(r.outcome, 'clean')
  assert.deepEqual(fontOf, ['13px', '11px'])
})

test('a lift that makes the slide overflow is reported as over_capacity, never silently', async () => {
  // an 18 px tall clip: 12 px text at 1.5 fits exactly, 13 px does not
  const tight = '<section style="position:relative;box-sizing:border-box;width:1280px;height:720px;padding:48px;font:24px/1.4 Helvetica,Arial,sans-serif"><div style="height:18px;overflow:hidden;font-size:12px;line-height:1.5">Clipped caption text</div></section>'
  const { r, fontOf } = await fit(tight, { dsFloorPx: 13 })
  assert.equal(r.outcome, 'over_capacity')
  assert.ok(r.after > 0)
  assert.deepEqual(fontOf, ['13px'], 'the shrink search never goes under the lifted size')
})

test('the generation policy states the 13 px floor and its DS exception', () => {
  assert.match(SLIDE_MATERIALIZE_POLICY, /13 ?px/)
  assert.match(SLIDE_MATERIALIZE_POLICY, /nunca (?:abaixo|menor)[^.]*13 ?px[^.]*(?:salvo|a menos)[^.]*design system/i)
})

// QA r1 (#378): inherited SVG text. Kept apart from the absolute-chrome case so the two invariants are not conflated.
test('SVG text remains unchanged when its XHTML wrapper has flow-sized text', async () => {
  const page = await ctx.newPage()
  const html = '<section style="position:relative;width:1280px;height:720px;padding:48px"><div style="font-size:12px;line-height:1.2"><svg width="300" height="80"><text x="0" y="30">Vector label</text></svg><span id="tiny" style="font-size:8px">Tiny text</span></div></section>'
  try {
    await page.setContent(buildSlideDocument(stampForFit(html), null, { version: 1, mode: 'check' }), { waitUntil: 'load' })
    const before = await page.locator('svg text').evaluate((el) => getComputedStyle(el).fontSize)
    const tinyBefore = await page.locator('#tiny').evaluate((el) => getComputedStyle(el).fontSize)
    await fitInPage(page, { dsFloorPx: 13 })
    const after = await page.locator('svg text').evaluate((el) => getComputedStyle(el).fontSize)
    const tinyAfter = await page.locator('#tiny').evaluate((el) => getComputedStyle(el).fontSize)
    assert.equal(before, '12px')
    assert.equal(tinyBefore, '8px')
    assert.equal(tinyAfter, '8px')
    assert.equal(after, '12px')
  } finally { await page.close() }
})

test('a wrapper with a chart figure or an em-sized icon is not lifted either; a sibling text-only element still is', async () => {
  const html = '<section style="position:relative;width:1280px;height:720px;padding:48px"><div id="fig" style="font-size:12px"><figure data-prism-chart="{}"><svg width="200" height="60" data-prism-chart-svg><text x="0" y="20">c</text></svg></figure>cap</div><div id="ico" style="font-size:12px"><svg style="width:2em;height:2em"><rect width="10" height="10"/></svg> label</div><div id="plain" style="font-size:12px">plain</div></section>'
  const page = await ctx.newPage()
  try {
    await page.setContent(buildSlideDocument(stampForFit(html), null, { version: 1, mode: 'check' }), { waitUntil: 'load' })
    await fitInPage(page, { dsFloorPx: 13 })
    const f = await page.evaluate(() => ['fig', 'ico', 'plain'].map((i) => getComputedStyle(document.getElementById(i)).fontSize))
    assert.deepEqual(f, ['12px', '12px', '13px'])
  } finally { await page.close() }
})
