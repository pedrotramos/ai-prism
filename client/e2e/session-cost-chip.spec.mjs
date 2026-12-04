// The chat header's per-session cost chip: this chat's spend, from the same ledger as the sidebar and /cost, opening
// the cost dialog. (ui-polish-p1 item 11 asked to drop the MONTH chip; the chat figure went with it.)
import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()
const MONTH = { usd: 0.4, answersUsd: 0.28, overheadUsd: 0.12, unattributedUsd: 0.05, resetsAt: '2026-12-01T00:00:00.000Z', timezone: 'UTC', estimated: false, unpriced: false }
const session = (id, usd) => ({ id, usd, monthUsd: usd, answersUsd: usd, overheadUsd: 0, estimated: false, unpriced: false, byKind: { chat: { calls: 1, usd } } })

// `totals` is the server's state: chat id → the chat's lifetime spend
async function open(browser, theme, totals) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  const page = await ctx.newPage()
  await page.route(/\/api\/usage\/summary(\?|$)/, (route) => {
    const sid = new URL(route.request().url()).searchParams.get('sessionId')
    const usd = sid ? totals[sid] : undefined
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ month: MONTH, session: usd === undefined ? null : session(sid, usd) }) })
  })
  return { ctx, page }
}
const chip = (page) => page.locator('main header').getByTestId('session-cost-chip')

for (const theme of ['light', 'dark']) {
  test(`the header shows this chat's total, and the dialog's Chat total is the same figure (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, theme, { [ids.s1]: 0.5 })
    try {
      await SCREENS['chat-rich'](page, baseURL, ids)
      await expect(chip(page)).toBeVisible()
      await expect(chip(page)).toContainText('$0.50')
      await expect(chip(page)).toHaveAccessibleName(/\$0\.50 spent in this chat/)
      if (process.env.COST_SHOT_DIR) await page.screenshot({ path: `${process.env.COST_SHOT_DIR}/header-${theme}.png`, clip: { x: 0, y: 0, width: 1440, height: 120 } })
      await chip(page).focus()
      await page.keyboard.press('Enter') // keyboard: opens the existing cost dialog
      const dialog = page.getByRole('dialog', { name: 'Spent this month' })
      await expect(dialog).toBeVisible()
      await expect(page.getByTestId('meter-session-total')).toContainText('$0.50')
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect(chip(page)).toBeFocused()
    } finally {
      await ctx.close()
    }
  })
}

test('the chip follows the chat: updates when a turn ends, resets on another chat, and is absent for a new chat', async ({ browser, baseURL }) => {
  const totals = { [ids.s1]: 0.5, [ids.s2]: 0.2 }
  const { ctx, page } = await open(browser, 'dark', totals)
  try {
    await SCREENS['chat-rich'](page, baseURL, ids)
    await expect(chip(page)).toContainText('$0.50')
    await page.getByRole('textbox', { name: 'Message' }).fill('one more question')
    await page.locator('button[title="Send"]').click()
    await page.waitForFunction(() => !!window.__sse)
    totals[ids.s1] = 0.62 // the turn is recorded in the ledger
    await page.evaluate((sid) => {
      window.__sse.push({ type: 'meta', sessionId: sid, isNew: false })
      window.__sse.push({ type: 'token', value: 'an answer' })
      window.__sse.push({ type: 'done' })
      window.__sse.end()
    }, ids.s1)
    await expect(chip(page)).toContainText('$0.62')
    // another chat: its own figure, never the previous chat's
    await page.goto(`${baseURL}/#/chat/${ids.s2}`)
    await expect(chip(page)).toContainText('$0.20')
    await expect(chip(page)).not.toContainText('$0.62')
    // a new chat has no spend to show
    await page.goto(`${baseURL}/#/chat`)
    await page.locator('textarea').first().waitFor()
    await expect(chip(page)).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})
