// Settings and the artifact studios are lazy chunks (bundle budget): not fetched for first paint, fetched on first open, and a chunk gone after
// a deploy raises the one stale-chunk notice instead of a blank screen.
import { test, expect } from '@playwright/test'
import { clickSettings, newVariantContext, SCREENS } from './lib.mjs'

test('first paint does not fetch the Settings chunk; opening Settings does, and it renders', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  try {
    const seen = []
    page.on('request', (r) => { if (/\/assets\/SettingsModal-.*\.js/.test(r.url())) seen.push(r.url()) })
    await SCREENS.welcome(page, baseURL)
    await page.waitForTimeout(500)
    expect(seen).toHaveLength(0)
    await clickSettings(page)
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
    expect(seen.length).toBeGreaterThan(0)
  } finally {
    await ctx.close()
  }
})

test('a vanished Settings chunk shows the one stale-chunk notice and reloads nothing by itself', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  try {
    await page.route('**/assets/SettingsModal-*.js', (r) => r.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' }))
    await SCREENS.welcome(page, baseURL)
    let loads = 0
    page.on('load', () => loads++)
    await clickSettings(page)
    await expect(page.getByTestId('stale-chunk-notice')).toBeVisible()
    await expect(page.getByTestId('stale-chunk-notice')).toHaveCount(1)
    await page.waitForTimeout(400)
    expect(loads).toBe(0)
  } finally {
    await ctx.close()
  }
})
