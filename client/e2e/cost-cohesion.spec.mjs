// w1-cost-audit: the sidebar's month figure and the /cost dialog read ONE ledger. The fixture is consistent the way the
// server's is (server/costCohesion.test.ts): this user has one chat plus one session-less row this month, so
//   chat "this month" + unattributed = the sidebar total,
// while the chat total is the chat's whole life (it includes last month) and is labelled as such.
import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()
const cents = (n) => Math.round(n * 100)
const parseUsd = (text) => Number(text.replace(/[^0-9.]/g, ''))

const UNATTRIBUTED = 0.05 // a failed first turn: in the month, in no chat
const MONTH = { usd: 0.4, answersUsd: 0.28, overheadUsd: 0.12, unattributedUsd: UNATTRIBUTED, resetsAt: '2026-12-01T00:00:00.000Z', timezone: 'UTC', estimated: false, unpriced: false }
const SESSION = {
  id: '25',
  usd: 0.5, // the chat's whole life: $0.15 of it is last month
  monthUsd: 0.35, // the part inside the sidebar's month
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
}

for (const theme of ['light', 'dark']) {
  test(`/cost: this month + chat total, Answers/Overhead, every kind adds up, and it reconciles with the sidebar (${theme})`, async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    const page = await ctx.newPage()
    // the sidebar asks without a chat, the dialog with one: both answered from the same ledger numbers
    await page.route(/\/api\/usage\/summary(\?|$)/, (route) => {
      const withChat = new URL(route.request().url()).searchParams.get('sessionId') === '25'
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ month: MONTH, session: withChat ? SESSION : null }) })
    })
    try {
      await SCREENS['chat-rich'](page, baseURL, ids)
      const sidebar = page.getByTestId('sidebar-spend')
      await expect(sidebar).toContainText('$0.40')
      const box = page.getByRole('textbox', { name: 'Message' })
      await box.fill('/cost')
      await box.press('Enter')
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()

      const split = page.getByTestId('meter-month-split')
      await expect(split).toContainText('Answers')
      await expect(split).toContainText('$0.28')
      await expect(split).toContainText('Overhead')
      await expect(split).toContainText('$0.12')

      // both per-chat figures are there, labelled; the chat total is the lifetime one
      const month = page.getByTestId('meter-session-month')
      const total = page.getByTestId('meter-session-total')
      await expect(month).toContainText('This month')
      await expect(month).toContainText('$0.35')
      await expect(total).toContainText('Chat total')
      await expect(total).toContainText('$0.50')
      await expect(page.getByTestId('meter-session-split')).toContainText('$0.10')

      // the reconciliation, from what is on screen: the sidebar, the dialog's month and chat-this-month + unattributed
      const sidebarUsd = parseUsd(await sidebar.innerText())
      const dialogMonthUsd = parseUsd(await page.getByTestId('meter-month').innerText())
      const chatMonthUsd = parseUsd(await month.innerText())
      expect(cents(sidebarUsd)).toBe(cents(dialogMonthUsd))
      expect(cents(chatMonthUsd + UNATTRIBUTED)).toBe(cents(sidebarUsd))
      // …while the chat total is not expected to equal the month
      expect(cents(parseUsd(await total.innerText()))).not.toBe(cents(sidebarUsd))

      // the kinds list adds up to the chat total: every kind is listed, those without a label of their own as "Other"
      await expect(page.getByText(/Web search\s·\s2×/)).toBeVisible()
      const other = page.getByText(/Other\s·\s2×/)
      await expect(other).toBeVisible()
      await expect(other.locator('..').locator('..')).toContainText('$0.03')

      if (process.env.COST_SHOT_DIR) {
        // the dialog fades in: wait for the animation itself, not for a guessed time
        await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
        await page.screenshot({ path: `${process.env.COST_SHOT_DIR}/cost-dialog-${theme}.png` })
      }
    } finally {
      await ctx.close()
    }
  })
}
