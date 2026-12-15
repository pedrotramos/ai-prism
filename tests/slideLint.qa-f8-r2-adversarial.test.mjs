import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
// Playwright's own Chromium when installed, else the Google Chrome the unit job ships (as tests/slideLint.test.mjs)
const launch = async () => { try { return await chromium.launch() } catch { return chromium.launch({ channel: 'chrome' }) } }
import { lintInPage } from '../shared/slideLint/index.ts'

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

test('sub-pixel clipped overlap still detects visible CJK ink', async (t) => {
  const result = await inspectPair({ family: 'Hiragino Sans GB', size: 120, text: '漢字日本語仮名', lineHeightEm: 0.25, placement: 'sub-pixel' })
  // the premise is painted CJK ink: a runner with no CJK font draws nothing (the GitHub Linux image), so the case cannot be judged there
  if (result.geometry.sharedInkPixels === 0) return t.skip('[infra-skip: no CJK font installed on this runner, the glyphs paint nothing]')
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
