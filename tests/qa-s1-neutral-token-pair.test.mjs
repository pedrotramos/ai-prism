import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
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
