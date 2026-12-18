import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()
const SUMMARY = {
  month: { usd: 0.75, resetsAt: '2026-12-01T00:00:00.000Z', timezone: 'UTC', estimated: false, unpriced: true },
  session: {
    id: '25',
    usd: 0.37,
    estimated: false,
    unpriced: true,
    byKind: {
      chat: { calls: 3, usd: 0.2 },
      image: { calls: 2, usd: 0.17 },
    },
  },
}

async function openCostScreen(browser, baseURL) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route(/\/api\/usage\/summary\?sessionId=25(?:&|$)/, async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SUMMARY) })
  })
  await SCREENS['chat-rich'](page, baseURL, ids)
  const box = page.getByRole('textbox', { name: 'Message' })
  await box.fill('/cost')
  await box.press('Enter')
  return { ctx, page }
}

test('QA regression probe: /cost exposes the current chat usage by kind', async ({ browser, baseURL }) => {
  const { ctx, page } = await openCostScreen(browser, baseURL)
  try {
    await expect(page.getByText(/Answers\s·\s3×/)).toBeVisible()
    // the overhead (images among it) is one line that opens into its parts
    await page.getByTestId('meter-session-overhead').getByRole('button').click()
    await expect(page.getByText(/Images\s·\s2×/)).toBeVisible()
  } finally {
    await ctx.close()
  }
})

test('QA regression probe: /cost warns when some usage has no configured price', async ({ browser, baseURL }) => {
  const { ctx, page } = await openCostScreen(browser, baseURL)
  try {
    await expect(page.getByText('A model you used has no price configured and is not included in the total.', { exact: true })).toBeVisible()
  } finally {
    await ctx.close()
  }
})
