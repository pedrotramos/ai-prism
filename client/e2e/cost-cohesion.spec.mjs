// w1-cost-audit: the /cost dialog splits the month and the chat into Answers and Overhead, and every ledger kind
// (including ones with no dedicated label) is listed, so the lines add up to the figure above them.
import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()
const SUMMARY = {
  month: { usd: 1.0, answersUsd: 0.7, overheadUsd: 0.3, unattributedUsd: 0.05, resetsAt: '2026-12-01T00:00:00.000Z', timezone: 'UTC', estimated: false, unpriced: false },
  session: {
    id: '25',
    usd: 0.5,
    answersUsd: 0.4,
    overheadUsd: 0.1,
    estimated: false,
    unpriced: false,
    byKind: {
      chat: { calls: 3, usd: 0.4 },
      title: { calls: 1, usd: 0.02 },
      web_search: { calls: 2, usd: 0.05 },
      memory: { calls: 1, usd: 0.02 },
      genie_seed: { calls: 1, usd: 0.01 },
    },
  },
}

for (const theme of ['light', 'dark']) {
  test(`/cost lists Answers and Overhead and every kind adds up (${theme})`, async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    const page = await ctx.newPage()
    await page.route(/\/api\/usage\/summary\?sessionId=25(?:&|$)/, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SUMMARY) })
    )
    try {
      await SCREENS['chat-rich'](page, baseURL, ids)
      const box = page.getByRole('textbox', { name: 'Message' })
      await box.fill('/cost')
      await box.press('Enter')
      const month = page.getByTestId('meter-month-split')
      await expect(month).toContainText('Answers')
      await expect(month).toContainText('$0.70')
      await expect(month).toContainText('Overhead')
      await expect(month).toContainText('$0.30')
      await expect(page.getByTestId('meter-session-split')).toContainText('$0.10')
      await expect(page.getByText(/Web search\s·\s2×/)).toBeVisible()
      // memory + genie_seed have no label of their own: one "Other" line, 2 calls, $0.03
      const other = page.getByText(/Other\s·\s2×/)
      await expect(other).toBeVisible()
      await expect(other.locator('..').locator('..')).toContainText('$0.03')
      if (process.env.COST_SHOT_DIR) {
        await page.waitForTimeout(600) // the dialog fades in
        await page.screenshot({ path: `${process.env.COST_SHOT_DIR}/cost-dialog-${theme}.png` })
      }
    } finally {
      await ctx.close()
    }
  })
}
