// A tab left open across a redeploy points at a lazy chunk that is gone. The starter-kit download must recover: one
// reload (guarded, never a loop), then work; and when the chunk keeps failing, a localized message, never the raw error.
import { test, expect } from '@playwright/test'
import { clickSettings, newVariantContext, SCREENS } from './lib.mjs'

async function openDs(browser, baseURL, chunk) {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/deck-templates', (r) => r.fulfill({ json: { templates: [] } }))
  await page.route('**/api/skills', (r) => r.fulfill({ json: { skills: [], isAdmin: true } }))
  await page.route('**/assets/starterKit-*.js', (r) => (chunk.fail() ? r.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' }) : r.continue()))
  const reopen = async () => {
    await SCREENS.welcome(page, baseURL)
    await clickSettings(page)
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('button', { name: 'Design system', exact: true }).click()
    return dialog
  }
  return { ctx, page, reopen }
}

test('a vanished starterKit chunk reloads the page once, then the download works', async ({ browser, baseURL }) => {
  let failures = 1
  const { ctx, page, reopen } = await openDs(browser, baseURL, { fail: () => failures-- > 0 })
  try {
    let dialog = await reopen()
    const reloaded = page.waitForEvent('load')
    await dialog.getByRole('button', { name: /starter kit/i }).click()
    await reloaded
    expect(await page.evaluate(() => sessionStorage.getItem('prism-stale-chunk-reload'))).not.toBeNull()
    dialog = await reopen()
    const download = page.waitForEvent('download')
    await dialog.getByRole('button', { name: /starter kit/i }).click()
    expect((await download).suggestedFilename()).toMatch(/\.zip$/)
  } finally {
    await ctx.close()
  }
})

test('a chunk that keeps failing reloads only once, then shows the localized message', async ({ browser, baseURL }) => {
  const { ctx, page, reopen } = await openDs(browser, baseURL, { fail: () => true })
  try {
    let dialog = await reopen()
    const reloaded = page.waitForEvent('load')
    await dialog.getByRole('button', { name: /starter kit/i }).click()
    await reloaded
    dialog = await reopen()
    let loads = 0
    page.on('load', () => loads++)
    await dialog.getByRole('button', { name: /starter kit/i }).click()
    await expect(dialog.getByRole('alert')).toHaveText('The app was updated; reload the page.')
    await expect(dialog.getByRole('alert')).not.toContainText('Failed to fetch')
    expect(loads).toBe(0)
  } finally {
    await ctx.close()
  }
})
