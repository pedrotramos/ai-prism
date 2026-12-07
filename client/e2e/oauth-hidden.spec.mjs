// D67: in 2.0.0 the OAuth app connection has no UI. With the build flag off (OAUTH_CONNECTION_SUPPORTED: nothing supported) there is no
// admin card, no account-menu connection row or admin line, no budget element, and the client never calls /api/oauth-connection*.
// The T7 specs (oauth-connection-admin, capability-off) force the UI back on and keep covering it.
import { test, expect } from './isolated.mjs'
import { loadFixtures, newVariantContext, clickSettings } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx

for (const theme of ['light', 'dark']) {
  test(`flag off (${theme}): no OAuth card, no menu row, no request to /api/oauth-connection`, async ({ browser, ownFixtureServer }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    const page = await ctx.newPage()
    const seen = []
    page.on('request', (r) => {
      if (/\/api\/(admin\/)?oauth-connection/.test(r.url())) seen.push(`${r.method()} ${new URL(r.url()).pathname}`)
    })
    await page.route('**/api/admins', (r) => r.fulfill({ json: { owner: 'owner@example.com', admins: [] } }))
    await page.route('**/api/admins/candidates', (r) => r.fulfill({ json: { candidates: [] } }))
    await page.goto(`/#/chat/${ids.s1}`)
    await expect(page.locator('#app-sidebar')).toBeVisible()

    // the account menu: no connection row, no admin line, no budget notice
    await page.locator('#app-sidebar [data-user-menu-trigger]').click()
    const menu = page.getByRole('menu', { name: 'Account menu' }).first()
    await expect(menu.getByRole('menuitem', { name: 'Settings' })).toBeVisible()
    for (const id of ['oauth-connection-row', 'oauth-admin-line', 'oauth-budget-notice']) await expect(page.getByTestId(id)).toHaveCount(0)
    await expect(menu).not.toContainText(/oauth|budget/i)
    await page.keyboard.press('Escape')

    // Settings > Administrators: no card, nothing about the connection or budgets
    await clickSettings(page)
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('button', { name: 'Administrators', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: /Administrators/i }).first()).toBeVisible()
    await expect(page.getByTestId('oauth-connection-card')).toHaveCount(0)
    await expect(dialog).not.toContainText(/oauth|budget usage|offline schedules/i)

    expect(seen).toEqual([])
    expect(ownFixtureServer.misses().filter((k) => /oauth-connection/.test(k))).toEqual([])
    await ctx.close()
  })
}
