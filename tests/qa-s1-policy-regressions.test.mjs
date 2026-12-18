import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { buildSlideDocument } from '../shared/slideDocument.ts'
import { dsBaselineOf, lintInPage } from '../shared/slideLint/index.ts'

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
