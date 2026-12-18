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
  usd: 0.1103,
  estimated: false,
  unpriced: true,
  answersUsd: 0.0412,
  overheadUsd: 0.0691,
  unattributedUsd: 0.0551,
  resetsAt: '2027-01-01T00:00:00.000Z',
  timezone: 'UTC',
  buckets: [
    { key: 'thisChat', usd: 0.0488, calls: 9 },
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
  usd: 0.0488,
  monthUsd: 0.0488,
  answersUsd: 0.0412,
  overheadUsd: 0.0076,
  outsideTurnsUsd: 0,
  estimated: false,
  unpriced: true,
  unpricedItems: [{ kind: 'web_search', model: 'brave', calls: 2 }],
  byKind: {
    chat: { calls: 2, usd: 0.0412, unpricedCalls: 0 },
    intent: { calls: 2, usd: 0.0021, unpricedCalls: 0 },
    title: { calls: 1, usd: 0.0019, unpricedCalls: 0 },
    embedding: { calls: 2, usd: 0.0024, unpricedCalls: 0 },
    web_search: { calls: 2, usd: 0, unpricedCalls: 2 },
    memory: { calls: 1, usd: 0.0012, unpricedCalls: 0 },
  },
}
const TURNS = [
  // each rounds DOWN on its own (0.0244 -> 0.024) while the chat is 0.0488 -> 0.049: only a table reconciles them
  { turn_cost_usd: 0.0244, turn_overhead_usd: 0.0036, turn_unpriced_calls: 0 },
  { turn_cost_usd: 0.0244, turn_overhead_usd: 0.004, turn_unpriced_calls: 2 },
]

async function open(page, baseURL, { pt = false } = {}) {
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
  if (pt) {
    // the screen helper waits for an English label; pt-BR has another
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    await page.getByTestId('msg-cost').first().waitFor()
    await page.waitForTimeout(1000)
    return
  }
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
      // the sidebar is always 2 decimals; the dialog may show 3
      await expect(sidebar).toContainText(/\$0\.11(?!\d)/)
      await expect(chip).toContainText('$0.05') // the chip is cents; the dialog's chat total keeps 3 decimals
      await expect(chip).not.toContainText('$0.049')
      const box = page.getByRole('textbox', { name: 'Message' })
      await box.fill('/cost')
      await box.press('Enter')
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()

      // the month: the lines the user can read add up to the total, and the total is the sidebar's
      const total = mills(await page.getByTestId('meter-month').innerText())
      expect(total).toBe(mills(await sidebar.innerText()))
      expect(await sidebar.innerText()).not.toMatch(/\$0\.11\d/)
      const lines = dialog.locator('[data-testid^="meter-bucket-"]')
      const shown = await lines.evaluateAll((els) => els.map((e) => [e.getAttribute('data-testid'), e.querySelector('[data-amount]').textContent]))
      expect(shown.map(([k]) => k)).toEqual(['meter-bucket-thisChat', 'meter-bucket-deploy', 'meter-bucket-other'])
      expect(shown.reduce((a, [, t]) => a + mills(t), 0)).toBe(total)
      await expect(page.getByTestId('meter-bucket-deploy')).toContainText('Deploy checks')
      await expect(page.getByTestId('meter-bucket-otherChats')).toHaveCount(0)

      // one chat total (the chat does not span months); the chip is its 2-dp rounding (the dialog keeps 3-4 dp)
      const chatTotal = mills(await page.getByTestId('meter-session-total').innerText())
      expect(mills(await chip.innerText())).toBe(Math.round(chatTotal / 10) * 10)
      await expect(page.getByTestId('meter-session-month')).toHaveCount(0)
      const answers = mills(await page.getByTestId('meter-session-answers').locator('[data-amount]').innerText())
      const overhead = mills(await page.getByTestId('meter-session-overhead').locator('[data-amount]').first().innerText())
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
    await expect(footers.first()).toHaveAttribute('title', /answer \$0\.0208.*overhead \$0\.0036/i)
  } finally {
    await ctx.close()
  }
})

test('the sidebar keeps its one line; clicking it opens the dialog whose total is the same string', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  try {
    await open(page, baseURL)
    const card = page.getByTestId('sidebar-spend')
    await expect(card).toContainText(/\$0\.11(?!\d)/)
    await card.getByRole('button').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await expect(page.getByTestId('meter-month')).toHaveText(/\$0\.110/)
    // no breakdown leaked into the sidebar
    await expect(card.locator('[data-testid^="meter-"]')).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})

// evidence screenshots (COST_SHOT_DIR=<dir>): the sidebar line, the month dialog collapsed and expanded, a footer; pt-BR, both themes
async function shot(page, locator, file, pad = 8) {
  const b = await locator.boundingBox()
  const vp = page.viewportSize()
  const x = Math.max(0, b.x - pad)
  const y = Math.max(0, b.y - pad)
  await page.screenshot({ path: file, clip: { x, y, width: Math.min(vp.width - x, b.width + 2 * pad), height: Math.min(vp.height - y, b.height + 2 * pad) } })
}
for (const theme of ['light', 'dark']) {
  test(`screenshots (${theme}, pt-BR)`, async ({ browser, baseURL }) => {
    test.skip(!process.env.COST_SHOT_DIR, 'set COST_SHOT_DIR to capture')
    const dir = process.env.COST_SHOT_DIR
    const ctx = await newVariantContext(browser, { theme, mobile: false, locale: 'pt-BR' })
    const page = await ctx.newPage()
    try {
      await open(page, baseURL, { pt: true })
      await expect(page.getByTestId('sidebar-spend')).toContainText(/\$0\.11(?!\d)/)
      await shot(page, page.getByTestId('sidebar-spend'), `${dir}/sidebar-${theme}-pt.png`)
      await shot(page, page.getByTestId('msg-cost').last().locator('..'), `${dir}/footer-${theme}-pt.png`, 12)
      await page.getByTestId('session-cost-chip').click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()
      await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
      await shot(page, dialog, `${dir}/dialog-collapsed-${theme}-pt.png`)
      await page.getByTestId('meter-session-overhead').getByRole('button').click()
      await shot(page, dialog, `${dir}/dialog-expanded-${theme}-pt.png`)
    } finally {
      await ctx.close()
    }
  })
}


test('sub-cent buckets: every displayed line is addable and none reads as zero (month precision from each bucket)', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  try {
    const month = { ...MONTH, usd: 0.015, unpriced: false, unpricedItems: [], buckets: [
      { key: 'thisChat', usd: 0.014, calls: 3 },
      { key: 'otherChats', usd: 0.001, calls: 1, chats: 1 },
      { key: 'deleted', usd: 0, calls: 0, chats: 0 },
      { key: 'scheduled', usd: 0, calls: 0 },
      { key: 'deploy', usd: 0, calls: 0 },
      { key: 'other', usd: 0, calls: 0 },
    ] }
    await page.route(/\/api\/usage\/summary(\?|$)/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ month, session: null }) }))
    await page.goto(`${baseURL}/#/chat`)
    await page.getByTestId('sidebar-spend').getByRole('button').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    const lines = await dialog.locator('[data-testid^="meter-bucket-"] [data-amount]').allInnerTexts()
    expect(lines).toEqual(['$0.014', '$0.001'])
    await expect(page.getByTestId('meter-month')).toHaveText(/\$0\.015/)
    await expect(dialog).not.toContainText('<$0.01')
    await expect(page.getByTestId('sidebar-spend')).toContainText('$0.02')
  } finally {
    await ctx.close()
  }
})

test('the half-cent edge: exact $0.1049 reads $0.105 in the dialog and $0.11 in the sidebar, never $0.10', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  try {
    const month = { ...MONTH, usd: 0.1049, unpriced: false, unpricedItems: [], buckets: [
      { key: 'thisChat', usd: 0.0488, calls: 3 },
      { key: 'otherChats', usd: 0, calls: 0, chats: 0 },
      { key: 'deleted', usd: 0, calls: 0, chats: 0 },
      { key: 'scheduled', usd: 0, calls: 0 },
      { key: 'deploy', usd: 0.0551, calls: 2 },
      { key: 'other', usd: 0.001, calls: 1 },
    ] }
    await page.route(/\/api\/usage\/summary(\?|$)/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ month, session: null }) }))
    await page.goto(`${baseURL}/#/chat`)
    const card = page.getByTestId('sidebar-spend')
    await expect(card).toContainText(/\$0\.11(?!\d)/)
    await card.getByRole('button').click()
    await expect(page.getByTestId('meter-month')).toHaveText(/\$0\.105/)
  } finally {
    await ctx.close()
  }
})
