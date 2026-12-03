// w1-shell (v2-scope items 16, 17, 18, 24): sidebar footer carries the gateway
// credit, the account name/email show in full, Settings lives only in the
// sidebar, and the light/dark toggle is gone from the sidebar (Settings has it).
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, SCREENS } from './lib.mjs'

const { ids } = loadFixtures()
const EMAIL = 'pedro.ramos@databricks.com'
const CREDIT = 'Powered by Databricks Unity Gateway'
const sidebar = (page) => page.locator('#app-sidebar')

async function open(browser, variant, { collapsed = false } = {}) {
  const ctx = await newVariantContext(browser, variant)
  if (collapsed) await ctx.addInitScript(() => localStorage.setItem('prism-sidebar-collapsed', '1'))
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: EMAIL, isAdmin: true, isOwner: true } }))
  return { ctx, page, errors }
}

for (const theme of ['light', 'dark']) {
  test(`expanded sidebar footer (${theme}): credit last, full name and email, Settings in the sidebar only`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, { theme, mobile: false })
    await SCREENS.welcome(page, baseURL, ids)
    const bar = sidebar(page)

    // AC1: the credit is text at the very bottom of the sidebar
    const credit = bar.getByText(CREDIT, { exact: true })
    await expect(credit).toBeVisible()
    const [cb, bb] = await Promise.all([credit.boundingBox(), bar.boundingBox()])
    expect(cb.y + cb.height).toBeGreaterThan(bb.y + bb.height - 40)
    const account = bar.getByTestId('sidebar-account')
    expect((await account.boundingBox()).y).toBeLessThan(cb.y)

    // AC3: name and email are not truncated at the default width
    const email = bar.getByTestId('sidebar-account-email')
    await expect(email).toHaveText(EMAIL)
    const fits = await email.evaluate((el) => el.scrollWidth <= el.clientWidth)
    expect(fits, 'email ellipsised').toBe(true)
    const name = bar.getByTestId('sidebar-account-name')
    expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)

    // AC2: no Settings button in the header; the sidebar one is the way in (keyboard reachable)
    await expect(page.locator('main header').getByRole('button', { name: /settings/i })).toHaveCount(0)
    const settings = bar.getByRole('button', { name: 'Settings', exact: true })
    await settings.focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await expect(dialog).toBeVisible()

    // AC4: no theme toggle in the sidebar, Settings still sets the theme
    await page.keyboard.press('Escape')
    await expect(bar.getByRole('button', { name: /switch to (light|dark) theme/i })).toHaveCount(0)
    await settings.click()
    await page.getByRole('dialog', { name: 'Settings' }).getByRole('group', { name: 'Appearance' }).getByRole('button', { name: theme === 'dark' ? 'Light' : 'Dark' }).click()
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe(theme === 'dark' ? 'light' : 'dark')
    expect(errors).toEqual([])
    await ctx.close()
  })

  test(`collapsed rail (${theme}): gateway icon with the same text as tooltip and label, no theme toggle, one Settings`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, { theme, mobile: false }, { collapsed: true })
    await SCREENS.welcome(page, baseURL, ids)
    const bar = sidebar(page)
    const mark = bar.getByTestId('sidebar-powered-by')
    await expect(mark).toBeVisible()
    await expect(mark).toHaveAttribute('aria-label', CREDIT)
    await expect(mark).toHaveAttribute('title', CREDIT)
    await expect(bar.getByRole('button', { name: /switch to (light|dark) theme/i })).toHaveCount(0)
    await expect(bar.getByRole('button', { name: 'Settings', exact: true })).toHaveCount(1)
    await expect(page.locator('main header').getByRole('button', { name: /settings/i })).toHaveCount(0)
    expect(errors).toEqual([])
    await ctx.close()
  })
}
