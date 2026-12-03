// Item 25: a new chat shows up in the sidebar the moment its first message is accepted,
// under a provisional title (the prompt's first ~40 characters); the AI title then renames
// the SAME entry in place. Every endpoint is answered with page.route; the sessions list
// stays stale (as the real one does until the turn ends), so the entry must come from the
// stream's `meta` event.
import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS } from './lib.mjs'

const NEW_ID = '9101'

test('AC1/AC2/AC4: entry exists while the stream is open, is renamed in place, count stays 1', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/sessions', (route) => route.fulfill({ json: { sessions: [] } }))
  await page.route('**/api/sessions/*/messages', (route) => route.fulfill({ json: { messages: [] } }))
  await SCREENS.welcome(page, baseURL, {})
  await page.locator('textarea').first().fill('Compare a receita por região do terceiro trimestre com o ano anterior')
  await page.locator('button[title="Send"]').click()
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate((id) => window.__sse.push({ type: 'meta', sessionId: id, isNew: true, title: 'Compare a receita por região do terceiro…' }), NEW_ID)
  const rows = page.locator('nav').getByText(/^Compare a receita por região do terceiro…$/)
  await expect(rows).toHaveCount(1) // stream still open: no token, no done yet
  await page.evaluate((id) => window.__sse.push({ type: 'title', title: 'Receita regional T3', sessionId: id }), NEW_ID)
  await expect(page.locator('nav').getByText('Receita regional T3')).toHaveCount(1)
  await expect(page.locator('nav').getByText(/^Compare a receita/)).toHaveCount(0)
  await page.evaluate(() => { window.__sse.push({ type: 'token', value: 'ok' }); window.__sse.push({ type: 'done' }); window.__sse.end() })
  await expect(page.getByText('ok').first()).toBeVisible()
  await ctx.close()
})
