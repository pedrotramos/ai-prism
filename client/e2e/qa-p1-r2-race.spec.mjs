import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()
const SUMMARY = { month: { usd: 0.75 }, session: { id: '25', usd: 0.37, byKind: { chat: { calls: 3, usd: 0.2 } } } }

test('/cost stays closed when its pending response belongs to the previous conversation', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  let release
  let requestStarted
  const started = new Promise((resolve) => { requestStarted = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  await page.route(/\/api\/usage\/summary\?sessionId=25(?:&|$)/, async (route) => {
    requestStarted()
    await gate
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SUMMARY) })
  })
  try {
    await SCREENS['chat-rich'](page, baseURL, ids)
    const box = page.getByRole('textbox', { name: 'Message' })
    await box.fill('/cost')
    await box.press('Enter')
    await started
    const response = page.waitForResponse(/\/api\/usage\/summary\?sessionId=25(?:&|$)/)
    await page.evaluate((id) => { window.location.hash = `#/chat/${id}` }, ids.s2)
    await expect(page.locator('main h1')).toHaveText('Fix flaky pytest in ingestion job')
    release()
    await response
    await expect(page.getByRole('dialog', { name: 'Spent this month' })).toHaveCount(0)
  } finally {
    release()
    await ctx.close()
  }
})
