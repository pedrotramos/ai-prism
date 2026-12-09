import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { buildSlideDocument } from '../shared/slideDocument.ts'
import { lintInPage } from '../shared/slideLint/index.ts'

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
