import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { lintInPage } from '../shared/slideLint/index.ts'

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
