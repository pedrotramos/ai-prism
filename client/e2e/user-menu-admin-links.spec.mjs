// The admin links (Observability, Costs) live in the account menu, not in the sidebar nav; the account button
// carries a chevron (aria-haspopup/aria-expanded) and, for an admin with approvals waiting, a dot.
// Fixture data only; set USER_MENU_SHOTS_DIR to keep the screenshots.
import { test, expect } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { newVariantContext, routeCosts, SCREENS, loadFixtures } from './lib.mjs'
import { routeToolUsage } from './web-search-cost-fixtures.mjs'

const { ids } = loadFixtures()
const SHOTS = process.env.USER_MENU_SHOTS_DIR || ''
const META = { tabs: { activity: true, shares: true, agentApprovals: true, audit: true, schedules: false }, maxPeriodDays: 90 }

async function open(browser, { admin = true, mobile = false, theme = 'light', pending = 2, collapsed = false } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile })
  if (collapsed) await ctx.addInitScript(() => localStorage.setItem('prism-sidebar-collapsed', '1'))
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: 'ana@example.com', isAdmin: admin, isOwner: admin } }))
  await routeToolUsage(page)
  await routeCosts(page)
  await page.route('**/api/admin/observability/**', (r) => {
    const url = new URL(r.request().url())
    if (url.pathname.endsWith('/meta')) return r.fulfill({ json: { ...META, pendingAgentRequests: pending } })
    return r.fulfill({ status: 404, json: { error: 'not_found', code: 'not_found' } })
  })
  await SCREENS.welcome(page, process.env.E2E_BASE, ids)
  return { ctx, page, errors }
}

const trigger = (page) => page.locator('#app-sidebar').getByTestId('sidebar-account')
async function openDrawer(page, mobile) {
  if (mobile && (await page.locator('#app-sidebar[inert]').count())) await page.getByRole('button', { name: 'Open menu' }).first().click()
}
const menuOf = (page) => page.getByRole('menu', { name: 'Account menu' })
async function shot(page, name) {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.waitForTimeout(500) // the 250 ms fade-in of the menu and the drawer slide finish first
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

for (const mobile of [false, true]) {
  for (const theme of ['light', 'dark']) {
    const tag = `${theme}-${mobile ? 'mobile' : 'desktop'}`
    test(`admin (${tag}): Observability and Costs leave the nav and live in the account menu, with the pending badge and the button dot`, async ({ browser, baseURL }) => {
      process.env.E2E_BASE = baseURL
      const { ctx, page, errors } = await open(browser, { mobile, theme })
      await openDrawer(page, mobile)
      await expect(trigger(page)).toBeVisible()
      await expect(page.locator('#app-sidebar').getByRole('button', { name: /^(Observability|Costs)/ })).toHaveCount(0)
      await expect(page.locator('#app-sidebar').locator('[data-obs-entry]')).toHaveCount(0)
      // the dot on the closed button
      await expect(trigger(page).getByTestId('user-menu-pending-dot')).toBeVisible()
      await shot(page, `admin-${tag}-closed`)

      await trigger(page).click()
      const menu = menuOf(page)
      await expect(menu.getByRole('menuitem', { name: 'Costs', exact: true })).toBeVisible()
      const obs = menu.getByRole('menuitem', { name: /^Observability/ })
      await expect(obs).toHaveAccessibleName('Observability 2 pending approvals')
      await expect(obs.locator('[data-obs-pending-badge]')).toHaveText('2')
      await shot(page, `admin-${tag}-open`)

      await menu.getByRole('menuitem', { name: 'Costs', exact: true }).click()
      await expect(page).toHaveURL(/#\/costs$/)
      await expect(menu).toHaveCount(0)
      // the Costs and Observability pages have no menu button on a phone (a pre-existing gap), so the active state is checked on desktop
      if (!mobile) {
        await trigger(page).click()
        await expect(menuOf(page).getByRole('menuitem', { name: 'Costs', exact: true })).toHaveAttribute('aria-current', 'page')
        await expect(menuOf(page).getByRole('menuitem', { name: /^Observability/ })).not.toHaveAttribute('aria-current', 'page')
        await expect(menuOf(page).getByRole('menuitem', { name: 'Settings', exact: true })).toBeFocused()
        await page.keyboard.press('Escape')
        await expect(menuOf(page)).toHaveCount(0)
      }

      await page.goto(`${baseURL}/#/chat`)
      await openDrawer(page, mobile)
      await trigger(page).click()
      await menuOf(page).getByRole('menuitem', { name: /^Observability/ }).click()
      await expect(page).toHaveURL(/#\/observability(\/activity)?$/)
      if (!mobile) {
        await trigger(page).click()
        await expect(menuOf(page).getByRole('menuitem', { name: /^Observability/ })).toHaveAttribute('aria-current', 'page')
      }
      expect(errors).toEqual([])
      await ctx.close()
    })

    test(`non-admin (${tag}): neither link appears, no dot, and the chevron is still there`, async ({ browser, baseURL }) => {
      process.env.E2E_BASE = baseURL
      const { ctx, page } = await open(browser, { admin: false, mobile, theme })
      await openDrawer(page, mobile)
      await expect(trigger(page).getByTestId('user-menu-chevron')).toBeVisible()
      await expect(trigger(page).getByTestId('user-menu-pending-dot')).toHaveCount(0)
      await shot(page, `user-${tag}-closed`)
      await trigger(page).click()
      await expect(menuOf(page).getByRole('menuitem', { name: 'Settings', exact: true })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: /Observability|Costs/ })).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^(Observability|Costs)/ })).toHaveCount(0)
      await shot(page, `user-${tag}-open`)
      await ctx.close()
    })
  }
}

test('the chevron is there, aria-expanded toggles, Enter/Space open, arrows move, Esc closes', async ({ browser, baseURL }) => {
  process.env.E2E_BASE = baseURL
  const { ctx, page } = await open(browser)
  const t = trigger(page)
  await expect(t.getByTestId('user-menu-chevron')).toBeVisible()
  await expect(t).toHaveAttribute('aria-haspopup', 'menu')
  await expect(t).toHaveAttribute('aria-expanded', 'false')
  await t.focus()
  await page.keyboard.press('Enter')
  await expect(t).toHaveAttribute('aria-expanded', 'true')
  await expect(t.getByTestId('user-menu-chevron')).toHaveAttribute('data-open', 'true')
  const menu = menuOf(page)
  await expect(menu.getByRole('menuitem', { name: 'Settings', exact: true })).toBeFocused()
  const names = []
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('ArrowDown')
    names.push(await page.evaluate(() => document.activeElement?.textContent || ''))
  }
  expect(names.some((n) => /^Costs/.test(n))).toBe(true)
  expect(names.some((n) => /^Observability/.test(n))).toBe(true)
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(t).toHaveAttribute('aria-expanded', 'false')
  await expect(t).toBeFocused()
  await page.keyboard.press('Space')
  await expect(t).toHaveAttribute('aria-expanded', 'true')
  await ctx.close()
})

test('collapsed rail: the rail has no admin icons, and the menu in the peek panel still holds the links', async ({ browser, baseURL }) => {
  process.env.E2E_BASE = baseURL
  const { ctx, page } = await open(browser, { collapsed: true })
  const rail = page.locator('aside').filter({ has: page.getByRole('button', { name: 'Expand sidebar' }) })
  await expect(rail.getByRole('button', { name: /^(Observability|Costs)/ })).toHaveCount(0)
  await expect(rail.getByTestId('user-menu-pending-dot')).toBeVisible()
  await rail.locator('[data-user-menu-rail]').focus()
  await page.keyboard.press('Enter')
  const menu = menuOf(page)
  await expect(menu.getByRole('menuitem', { name: 'Costs', exact: true })).toBeVisible()
  await ctx.close()
})
