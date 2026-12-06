import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, SCREENS } from './lib.mjs'

const { ids } = loadFixtures()

test('sidebar spend exposes an error state when the usage summary fails', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route(/\/api\/usage\/summary$/, (r) =>
    r.fulfill({ status: 503, json: { error: 'temporarily unavailable' } }),
  )
  await SCREENS.welcome(page, baseURL, ids)
  const spend = page.locator('#app-sidebar').getByTestId('sidebar-spend')
  await expect(spend).toBeVisible()
  const error = spend.getByRole('status').or(spend.getByRole('alert'))
  await expect(error).toBeVisible()
  await expect(error).toContainText(/unavailable|failed|could not|unable/i)
  await ctx.close()
})

test('sidebar spend does not let an older request overwrite a newer refresh', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const requests = []
  await page.route('**/api/usage/summary', (route) => requests.push(route))
  await page.goto(`${baseURL}/#/history`)
  await expect(page.getByText('Hiring plan Q1').first()).toBeVisible()
  // the sidebar's spend is the only reader now (no header chip); its old response stays pending.
  await expect.poll(() => requests.length).toBe(1)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => requests.length).toBe(2)

  const summary = (usd) => ({
    month: { start: '2026-11-01T00:00:00.000Z', resetsAt: '2026-12-01T00:00:00.000Z', timezone: 'UTC', usd, estimated: false, unpriced: false },
  })
  await requests[1].fulfill({ json: summary(2) })
  const spend = page.locator('#app-sidebar').getByTestId('sidebar-spend')
  await expect(spend).toContainText('$2.00')
  await requests[0].fulfill({ json: summary(1) })
  await page.waitForLoadState('networkidle')
  await expect(spend).toContainText('$2.00')
  await ctx.close()
})

test('the single-tool composer glyph is a token-coloured SVG, not a red raster', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  await SCREENS['chat-rich'](page, baseURL, ids)
  const trigger = page.locator('button[title="Tools"]')
  // no raster in the trigger any more (it was tools.png, red)
  await expect(trigger.locator('img[alt="Tools"]')).toHaveCount(0)
  const glyph = trigger.locator('svg[data-tools-glyph]')
  await expect(glyph).toBeVisible()
  // it draws with currentColor, and the colour it inherits is the muted text token
  const painted = await glyph.evaluate((svg) => {
    const probe = document.createElement('span')
    probe.style.color = 'var(--muted)'
    document.body.append(probe)
    const muted = getComputedStyle(probe).color
    probe.remove()
    const c = getComputedStyle(svg)
    return { stroke: c.stroke, color: c.color, muted }
  })
  expect(painted.stroke).toBe(painted.color)
  expect(painted.color).toBe(painted.muted)
  await ctx.close()
})
