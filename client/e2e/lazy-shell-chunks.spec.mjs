// Settings and the artifact studios are lazy chunks (bundle budget): not fetched for first paint, fetched on first open, and a chunk gone after
// a deploy raises the one stale-chunk notice instead of a blank screen.
import { test, expect } from '@playwright/test'
import { clickSettings, loadFixtures, newVariantContext, SCREENS } from './lib.mjs'

test('first paint does not fetch the Settings chunk; opening Settings does, and it renders', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  try {
    const seen = []
    page.on('request', (r) => { if (/\/assets\/SettingsModal-.*\.js/.test(r.url())) seen.push(r.url()) })
    await SCREENS.welcome(page, baseURL)
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible()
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

// A chunk that 404s must never take the app down: the notice shows, the rest of the app (and a draft in it) stays mounted, and reopening does not crash.
const { ids } = loadFixtures()
const cases = [
  { name: 'Settings', chunk: 'SettingsModal', open: (page) => clickSettings(page), shown: (page) => page.getByRole('dialog', { name: 'Settings' }) },
  ...['deck', 'document', 'spreadsheet'].map((kind) => ({
    name: `${kind} studio`,
    chunk: { deck: 'DeckStudio', document: 'DocumentStudio', spreadsheet: 'SpreadsheetStudio' }[kind],
    open: (page) => page.locator(`[data-artifact-card="${kind}"] [data-card-primary]`).first().click(),
    shown: (page) => page.locator(`[data-studio="${{ deck: 'deck', document: 'doc', spreadsheet: 'sheet' }[kind]}"]`),
  })),
]
for (const c of cases) {
  test(`a vanished ${c.name} chunk keeps the app and a composer draft, shows one notice, and reopening does not crash`, async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
    const page = await ctx.newPage()
    try {
      await page.route(`**/assets/${c.chunk}-*.js`, (r) => r.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' }))
      await page.goto(`${baseURL}/#/chat/${ids.s1}`)
      // the chat must be fully loaded before the draft is typed, or its load resets the composer
      await expect(page.locator('[data-artifact-card="deck"] [data-card-primary]').first()).toBeVisible()
      await expect(page.locator('[data-artifact-card="spreadsheet"] [data-card-primary]').first()).toBeVisible()
      await expect(page.locator('[data-artifact-card="document"] [data-card-primary]').first()).toBeVisible()
      const box = page.getByRole('textbox', { name: 'Message' })
      await box.fill('unsent draft before the chunk failure')
      let navs = 0
      page.on('request', (r) => { if (r.isNavigationRequest()) navs++ })
      await c.open(page)
      await expect(page.getByTestId('stale-chunk-notice')).toBeVisible()
      await expect(page.getByTestId('stale-chunk-notice')).toHaveCount(1)
      await expect(page.getByRole('heading', { name: /something went wrong|went wrong/i })).toHaveCount(0)
      await expect(box).toHaveValue('unsent draft before the chunk failure')
      await expect(c.shown(page)).toHaveCount(0)
      // reopen: still no crash, draft intact
      await c.open(page)
      await expect(box).toHaveValue('unsent draft before the chunk failure')
      await expect(page.getByTestId('stale-chunk-notice')).toHaveCount(1)
      expect(navs).toBe(0)
    } finally {
      await ctx.close()
    }
  })
}
