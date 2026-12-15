import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
// Playwright's own Chromium when installed, else the Google Chrome the unit job ships (as tests/slideLint.test.mjs)
const launch = async () => { try { return await chromium.launch() } catch { return chromium.launch({ channel: 'chrome' }) } }
import { lintInPage } from '../shared/slideLint/index.ts'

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
