// Collapsed desktop rail: the "Powered by" credit under the avatar is the Databricks symbol
// (brand red in light, white in dark), inlined as path data and driven by the resolved theme.
// It honors branding.hidePoweredBy / poweredByText and links like the expanded credit.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { loadFixtures, newVariantContext, SCREENS } from './lib.mjs'

const { ids, routes } = loadFixtures()
const CREDIT = 'Powered by Databricks Unity Gateway'
const HREF = 'https://www.databricks.com/product/artificial-intelligence/unity-gateway'
const PATH_PREFIX = 'M199.327 41.4022'
const SHOTS = process.env.RAIL_SHOTS_DIR || ''
const rail = (page) => page.locator('aside').filter({ has: page.getByRole('button', { name: 'Expand sidebar' }) })

async function open(browser, baseURL, theme, branding) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.addInitScript(() => localStorage.setItem('prism-sidebar-collapsed', '1'))
  const page = await ctx.newPage()
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: 'ana.silva@example.com', isAdmin: true, isOwner: true } }))
  if (branding) {
    const body = JSON.parse(routes['GET /api/branding'].body)
    body.branding = { ...body.branding, enabled: true, ...branding }
    await page.route('**/api/branding', (r) => r.fulfill({ json: body }))
  }
  await SCREENS.welcome(page, baseURL, ids)
  await page.mouse.move(900, 400)
  return { ctx, page }
}

for (const [theme, fill] of [['light', '#FF3621'], ['dark', '#FFFFFF']]) {
  test(`rail credit (${theme}): Databricks symbol path, fill ${fill}, same link, 18px tall in the 44px cell`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, baseURL, theme)
    const mark = rail(page).getByTestId('sidebar-powered-by')
    await expect(mark).toBeVisible()
    await expect(mark).toHaveAttribute('aria-label', CREDIT)
    await expect(mark).toHaveAttribute('title', CREDIT)
    await expect(mark).toHaveAttribute('href', HREF)
    await expect(mark).toHaveAttribute('target', '_blank')
    await expect(mark).toHaveAttribute('rel', 'noreferrer')
    const path = mark.locator('svg[aria-hidden="true"] path')
    await expect(path).toHaveCount(1)
    expect(await path.getAttribute('d')).toContain(PATH_PREFIX)
    expect((await path.getAttribute('fill')).toUpperCase()).toBe(fill)
    expect(await mark.locator('svg image, svg foreignObject, img').count()).toBe(0)
    const [cell, svg] = await Promise.all([mark.boundingBox(), mark.locator('svg').boundingBox()])
    expect(cell.width).toBe(44)
    expect(cell.height).toBe(44)
    expect(Math.round(svg.height)).toBe(18)
    expect(Math.abs(svg.x + svg.width / 2 - (cell.x + cell.width / 2))).toBeLessThan(1)
    expect(Math.abs(svg.y + svg.height / 2 - (cell.y + cell.height / 2))).toBeLessThan(1)
    const axe = await new AxeBuilder({ page }).include('aside').analyze()
    expect(axe.violations.map((v) => v.id)).toEqual([])
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true })
      await rail(page).screenshot({ path: `${SHOTS}/rail-${theme}.png` })
    }
    await ctx.close()
  })
}

test('rail credit follows the live theme switch', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL, 'light')
  const path = rail(page).getByTestId('sidebar-powered-by').locator('path')
  await expect(path).toHaveAttribute('fill', '#FF3621')
  // the same data-theme flip the app's theme control performs; the BrandingProvider observes it
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  await expect(path).toHaveAttribute('fill', /^#FFFFFF$/i)
  await ctx.close()
})

test('rail credit: hidePoweredBy hides it; poweredByText becomes the name and tooltip', async ({ browser, baseURL }) => {
  let r = await open(browser, baseURL, 'light', { hidePoweredBy: true })
  await expect(rail(r.page).getByRole('button', { name: 'Expand sidebar' })).toBeVisible()
  await expect(rail(r.page).getByTestId('sidebar-powered-by')).toHaveCount(0)
  await r.ctx.close()
  r = await open(browser, baseURL, 'light', { poweredByText: 'Powered by Acme AI' })
  const mark = rail(r.page).getByTestId('sidebar-powered-by')
  await expect(mark).toHaveAttribute('aria-label', 'Powered by Acme AI')
  await expect(mark).toHaveAttribute('title', 'Powered by Acme AI')
  await r.ctx.close()
})

test('expanded sidebar credit links to the same URL as the rail', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: 'ana.silva@example.com', isAdmin: true, isOwner: true } }))
  await SCREENS.welcome(page, baseURL, ids)
  const link = page.locator('#app-sidebar a', { hasText: CREDIT })
  await expect(link).toHaveAttribute('href', HREF)
  await expect(link).toHaveAttribute('target', '_blank')
  await ctx.close()
})
