import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { buildSlideDocument } from '../shared/slideDocument.ts'
import { lintInPage } from '../shared/slideLint/index.ts'

test('an offstage design-system motif asset is treated as decorative', async () => {
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
    try {
      const page = await context.newPage()
      try {
        const html = '<section style="position:relative"><img alt="" data-ds-asset-id="decorative-motif" style="position:absolute;left:-400px;top:0;width:700px;height:720px"></section>'
        const template = { iconAssets: [{ id: 'decorative-motif', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }] }
        await page.setContent(buildSlideDocument(html, template, { version: 1, mode: 'check' }), { waitUntil: 'load' })
        const report = await lintInPage(page, { dsFontFamilies: [] })
        const outOfBounds = report.findings.filter((finding) => finding.rule === 'out_of_bounds')
        assert.deepEqual(outOfBounds, [], `motif should be skipped; got ${JSON.stringify(outOfBounds)}`)
      } finally {
        await page.close()
      }
    } finally {
      await context.close()
    }
  } finally {
    await browser.close()
  }
})
