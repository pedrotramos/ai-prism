// cost-reconcile: every cost number on screen adds up. This reproduces the case that raised it: two answers in one chat
// (footers), a deploy check whose chats were deleted afterwards (it used to be labelled nowhere) and some overhead. The
// numbers asserted are the ones the user READS: the sidebar, the dialog's lines and total, the header chip and the footers.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()
const SID = String(ids.s1)
// integer thousandths of a dollar: no float noise when we add what is displayed
const mills = (text) => Math.round(Number(text.replace(/[^0-9.]/g, '')) * 1000)

const MONTH = {
  usd: 0.11,
  estimated: false,
  unpriced: true,
  answersUsd: 0.0409,
  overheadUsd: 0.0691,
  unattributedUsd: 0.0551,
  resetsAt: '2027-01-01T00:00:00.000Z',
  timezone: 'UTC',
  buckets: [
    { key: 'thisChat', usd: 0.0485, calls: 9 },
    { key: 'otherChats', usd: 0, calls: 0, chats: 0 },
    { key: 'deleted', usd: 0, calls: 0, chats: 0 },
    { key: 'scheduled', usd: 0, calls: 0 },
    { key: 'deploy', usd: 0.0551, calls: 4 },
    { key: 'other', usd: 0.0064, calls: 3 },
  ],
  unpricedItems: [{ kind: 'web_search', model: 'brave', calls: 2 }],
}
const SESSION = {
  id: SID,
  usd: 0.0485,
  monthUsd: 0.0485,
  answersUsd: 0.0409,
  overheadUsd: 0.0076,
  outsideTurnsUsd: 0,
  estimated: false,
  unpriced: true,
  unpricedItems: [{ kind: 'web_search', model: 'brave', calls: 2 }],
  byKind: {
    chat: { calls: 2, usd: 0.0409, unpricedCalls: 0 },
    intent: { calls: 2, usd: 0.0021, unpricedCalls: 0 },
    title: { calls: 1, usd: 0.0019, unpricedCalls: 0 },
    embedding: { calls: 2, usd: 0.0024, unpricedCalls: 0 },
    web_search: { calls: 2, usd: 0, unpricedCalls: 2 },
    memory: { calls: 1, usd: 0.0012, unpricedCalls: 0 },
  },
}
const TURNS = [
  { turn_cost_usd: 0.0236, turn_overhead_usd: 0.0036, turn_unpriced_calls: 0 },
  { turn_cost_usd: 0.0249, turn_overhead_usd: 0.004, turn_unpriced_calls: 2 },
]

async function open(page, baseURL) {
  await page.route(/\/api\/usage\/summary(\?|$)/, (route) => {
    const withChat = new URL(route.request().url()).searchParams.get('sessionId') === SID
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ month: MONTH, session: withChat ? SESSION : null }) })
  })
  // the fixture's own messages, with the two assistant answers carrying their turn's cost
  await page.route(new RegExp(`/api/sessions/${SID}/messages(\\?|$)`), async (route) => {
    const res = await route.fetch()
    const body = await res.json()
    let i = 0
    for (const m of body.messages) if (m.role === 'assistant' && i < TURNS.length) Object.assign(m, { cost_usd: TURNS[i].turn_cost_usd - TURNS[i].turn_overhead_usd, ...TURNS[i++] })
    await route.fulfill({ response: res, json: body })
  })
  await SCREENS['chat-rich'](page, baseURL, ids)
}

for (const theme of ['light', 'dark']) {
  test(`the numbers on screen add up: sidebar = dialog total = its lines; chat chip = chat total = its lines (${theme})`, async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    const page = await ctx.newPage()
    try {
      await open(page, baseURL)
      const sidebar = page.getByTestId('sidebar-spend')
      const chip = page.getByTestId('session-cost-chip')
      await expect(sidebar).toContainText('$0.110')
      await expect(chip).toContainText('$0.049')
      const box = page.getByRole('textbox', { name: 'Message' })
      await box.fill('/cost')
      await box.press('Enter')
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()

      // the month: the lines the user can read add up to the total, and the total is the sidebar's
      const total = mills(await page.getByTestId('meter-month').innerText())
      expect(total).toBe(mills(await sidebar.innerText()))
      const lines = dialog.locator('[data-testid^="meter-bucket-"]')
      const shown = await lines.evaluateAll((els) => els.map((e) => [e.getAttribute('data-testid'), e.querySelector('[data-amount]').textContent]))
      expect(shown.map(([k]) => k)).toEqual(['meter-bucket-thisChat', 'meter-bucket-deploy', 'meter-bucket-other'])
      expect(shown.reduce((a, [, t]) => a + mills(t), 0)).toBe(total)
      await expect(page.getByTestId('meter-bucket-deploy')).toContainText('Deploy checks')
      await expect(page.getByTestId('meter-bucket-otherChats')).toHaveCount(0)

      // one chat total (the chat does not span months), the same as the header chip
      const chatTotal = mills(await page.getByTestId('meter-session-total').innerText())
      expect(chatTotal).toBe(mills(await chip.innerText()))
      await expect(page.getByTestId('meter-session-month')).toHaveCount(0)
      const answers = mills(await page.getByTestId('meter-session-answers').innerText())
      const overhead = mills(await page.getByTestId('meter-session-overhead').innerText())
      expect(answers + overhead).toBe(chatTotal)

      // the overhead expands into parts that add up to it; web search says it has no price, not $0.00
      await page.getByTestId('meter-session-overhead').getByRole('button').click()
      const parts = await dialog.locator('[data-testid="meter-overhead-part"]').evaluateAll((els) => els.map((e) => e.querySelector('[data-amount]').textContent))
      expect(parts.filter((t) => /\d/.test(t)).reduce((a, t) => a + mills(t), 0)).toBe(overhead)
      const web = dialog.locator('[data-testid="meter-overhead-part"]', { hasText: 'Web search' })
      await expect(web).toContainText('No price set')
      await expect(web).not.toContainText('$0.00')
      await expect(page.getByTestId('meter-unpriced-note')).toContainText('Web search')
      await expect(page.getByTestId('meter-unpriced-note')).toContainText('WEB_SEARCH_PRICE_PER_1K_USD')

      // no column of "<$0.01"
      await expect(dialog).not.toContainText('<$0.01')

      const axe = await new AxeBuilder({ page }).include('[role="dialog"]').analyze()
      expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([])
    } finally {
      await ctx.close()
    }
  })
}

test('the footers carry their turn, and the footers of the chat add up to the chat total', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  try {
    await open(page, baseURL)
    const footers = page.getByTestId('msg-cost')
    await expect(footers).toHaveCount(2)
    const shown = await footers.allInnerTexts()
    expect(shown.reduce((a, t) => a + mills(t), 0)).toBe(mills(await page.getByTestId('session-cost-chip').innerText()))
    // the split sits in the tooltip: answer + that turn's overhead
    await expect(footers.first()).toHaveAttribute('title', /Answer \$0\.0200.*Overhead \$0\.0036/)
  } finally {
    await ctx.close()
  }
})
