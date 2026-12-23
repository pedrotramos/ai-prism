import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext } from './lib.mjs'



test.describe("qa-block-boundary", () => {
  // Block-level error containment (from QA review r1 of W1-6). One malformed
  // stored block must never blank the app, and once each block is wrapped it must
  // not take the rest of its message down. The block that still crashes at render
  // is a chart whose `title` is an object (React cannot draw it). A chart whose
  // `series` is null no longer crashes: the chart shell shows its data as a table.

  const fx = loadFixtures()

  async function openWithBrokenChart(browser, baseURL, break_ = (b) => { b.title = { not: 'text' } }) {
    const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
    const page = await ctx.newPage()
    const { s1 } = fx.ids
    const body = JSON.parse(fx.routes[`GET /api/sessions/${s1}/messages`].body)
    const assistant = body.messages.find((m) => m.role === 'assistant' && m.blocks?.length)
    break_(assistant.blocks[0])
    await page.route(`**/api/sessions/${s1}/messages`, (route) => route.fulfill({ json: body }))
    await page.goto(`${baseURL}/#/chat/${s1}`)
    return { ctx, page }
  }

  test('a malformed block becomes an inline card and the app keeps working', async ({ browser, baseURL }) => {
    const { ctx, page } = await openWithBrokenChart(browser, baseURL)
    // message-level card today; block-level card once W1-8 wraps each block
    await expect(page.getByRole('alert').filter({ hasText: /Could not display this (message|part of the message)\./ }).first()).toBeVisible()
    await expect(page.locator('textarea').first()).toBeVisible()
    await expect(page.locator('main header')).toBeVisible()
    await expect(page.locator('main header button[aria-label="Settings"]')).toHaveCount(0) // Settings lives in the sidebar now
    await ctx.close()
  })

  // Message.jsx wraps each block renderer in <BlockErrorBoundary> from
  // client/src/app/ErrorBoundary.tsx, so the failing chart becomes a block card
  // while the prose and the other blocks of the same message keep rendering.
  test('a malformed block is isolated without dropping its message siblings', async ({ browser, baseURL }) => {
    const { ctx, page } = await openWithBrokenChart(browser, baseURL)
    const card = page.getByRole('alert').filter({ hasText: 'Could not display this part of the message.' })
    await expect(card).toBeVisible()
    await expect(card).toHaveAttribute('data-block-type', 'chart')
    await expect(page.getByRole('alert').filter({ hasText: 'Could not display this message.' })).toHaveCount(0)
    await expect(page.getByText('Q3 revenue grew', { exact: false })).toBeVisible()
    // the sibling table block still renders (the chart's own title goes with the chart)
    await expect(page.getByText('QoQ change by region', { exact: true })).toBeVisible()
    await ctx.close()
  })

  // The chart shell reads its block through the validator: a series that is null is a chart that cannot be drawn, not a crash.
  test('a chart with a null series is shown as a table with a quiet footnote, not as an error card', async ({ browser, baseURL }) => {
    const { ctx, page } = await openWithBrokenChart(browser, baseURL, (b) => {
      b.series = null
    })
    const chart = page.locator('[data-block="chart"]').first()
    await expect(chart.locator('[data-chart-note]')).toHaveText(/could not be drawn/)
    await expect(page.getByRole('alert').filter({ hasText: /Could not display/ })).toHaveCount(0)
    await expect(page.getByText('Q3 revenue grew', { exact: false })).toBeVisible()
    await ctx.close()
  })
})
