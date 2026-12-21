import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { deriveDsStylesheet } from '../server/domains/branding/dsStylesheet.ts'
import { buildSlideDocument } from '../shared/slideDocument.ts'

test('selector-list overlap chooses one whole effective variant per selector', async () => {
  const { css } = deriveDsStylesheet([
    { group: 'Slides', html: '<style>.shared,.other{color:red;padding:10px}</style>' },
    { group: 'Slides', html: '<style>.shared{color:blue}</style>' },
  ])
  // Playwright's own Chromium when installed; else the Google Chrome the GitHub runners ship (the unit job does not download Playwright browsers)
  let browser
  try { browser = await chromium.launch() } catch { browser = await chromium.launch({ channel: 'chrome' }) }
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    await page.setContent(buildSlideDocument(
      '<section><div class="shared">probe</div></section>',
      { dsCss: css },
      { version: 2, mode: 'view' },
    ))
    const actual = await page.locator('.shared').evaluate((element) => {
      const style = getComputedStyle(element)
      return { color: style.color, padding: style.padding }
    })
    assert.ok(
      (actual.color === 'rgb(255, 0, 0)' && actual.padding === '10px') ||
        (actual.color === 'rgb(0, 0, 255)' && actual.padding === '0px'),
      `selector .shared mixed two effective variants: ${JSON.stringify(actual)}`,
    )
  } finally {
    await browser.close()
  }
})
