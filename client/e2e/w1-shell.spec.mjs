// w1-shell (v2-scope items 16, 17, 18, 24): the sidebar footer is the gateway
// credit plus an account row that opens the account menu (Settings, Appearance,
// Language); the header has no Settings button; the sidebar has no theme toggle.
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, SCREENS } from './lib.mjs'

const { ids } = loadFixtures()
const EMAIL = 'ana.silva@example.com'
const CREDIT = 'Powered by Databricks Unity Gateway'
const sidebar = (page) => page.locator('#app-sidebar')
const rail = (page) => page.locator('aside').filter({ has: page.getByRole('button', { name: 'Expand sidebar' }) })

async function open(browser, variant, { collapsed = false } = {}) {
  const ctx = await newVariantContext(browser, variant)
  if (collapsed) await ctx.addInitScript(() => localStorage.setItem('prism-sidebar-collapsed', '1'))
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: EMAIL, isAdmin: true, isOwner: true } }))
  return { ctx, page, errors }
}

const themeAttr = (page) => page.evaluate(() => document.documentElement.getAttribute('data-theme'))

for (const theme of ['light', 'dark']) {
  test(`expanded footer (${theme}): credit last, full name and email, no Settings or theme button outside the menu`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, { theme, mobile: false })
    await SCREENS.welcome(page, baseURL, ids)
    const bar = sidebar(page)

    // AC1: the credit is text at the very bottom of the sidebar, under the account row
    const credit = bar.getByText(CREDIT, { exact: true })
    await expect(credit).toBeVisible()
    const [cb, bb] = await Promise.all([credit.boundingBox(), bar.boundingBox()])
    expect(cb.y + cb.height).toBeGreaterThan(bb.y + bb.height - 40)
    expect((await bar.getByTestId('sidebar-account').boundingBox()).y).toBeLessThan(cb.y)

    // AC3: name and email are not truncated at the default width
    for (const id of ['sidebar-account-name', 'sidebar-account-email']) {
      const el = bar.getByTestId(id)
      expect(await el.evaluate((e) => e.scrollWidth <= e.clientWidth), `${id} ellipsised`).toBe(true)
    }
    await expect(bar.getByTestId('sidebar-account-email')).toHaveText(EMAIL)

    // AC2 + AC4: nothing in the header, no theme toggle, no loose Settings button
    await expect(page.locator('main header').getByRole('button', { name: /settings/i })).toHaveCount(0)
    await expect(bar.getByRole('button', { name: /switch to (light|dark) theme/i })).toHaveCount(0)
    await expect(bar.getByRole('button', { name: 'Settings', exact: true })).toHaveCount(0)
    expect(errors).toEqual([])
    await ctx.close()
  })

  test(`account menu (${theme}): keyboard, Appearance and Language submenus, Settings, budget slot empty`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, { theme, mobile: false })
    const budgetCalls = []
    page.on('request', (r) => /budget/i.test(r.url()) && budgetCalls.push(r.url()))
    await SCREENS.welcome(page, baseURL, ids)
    const trigger = sidebar(page).getByTestId('sidebar-account')
    await expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')

    // Enter opens; header shows the full email; focus lands on the first item; arrows move; Esc closes and returns focus
    await trigger.focus()
    await page.keyboard.press('Enter')
    const menu = page.getByRole('menu', { name: 'Account menu' })
    await expect(menu).toBeVisible()
    await expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const head = menu.getByTestId('user-menu-email')
    await expect(head).toHaveText(EMAIL)
    expect(await head.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true)
    await expect(menu.getByRole('menuitem', { name: 'Settings', exact: true })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(menu.getByRole('menuitem', { name: /^Appearance/ })).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(menu.getByRole('menuitem', { name: 'Settings', exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(trigger).toBeFocused()

    // Appearance is a submenu row: current value underneath, opens on ArrowRight/click, Esc closes one level
    await trigger.click()
    await expect(menu).toBeVisible()
    const row = (name) => menu.getByRole('menuitem', typeof name === 'string' ? { name, exact: true } : { name })
    await expect(menu.getByRole('menuitemradio')).toHaveCount(0) // options are not inline any more
    const appearance = row(/^Appearance/)
    await expect(appearance).toHaveAttribute('aria-haspopup', 'menu')
    await expect(appearance).toHaveAttribute('aria-expanded', 'false')
    await expect(appearance).toContainText(theme === 'dark' ? 'Dark' : 'Light')
    // the menu moves focus to its first item on the next frame: wait for it, then walk by keyboard
    // (focusing the row first raced with that and ArrowRight went to the wrong item)
    await expect(row('Settings')).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(appearance).toBeFocused()
    await page.keyboard.press('ArrowRight')
    const sub = page.getByRole('menu', { name: 'Appearance', exact: true })
    await expect(sub).toBeVisible()
    await expect(appearance).toHaveAttribute('aria-expanded', 'true')
    await expect(sub.getByRole('menuitemradio', { name: theme === 'dark' ? 'Dark' : 'Light' })).toBeFocused()
    await expect(sub.getByRole('menuitemradio', { name: theme === 'dark' ? 'Dark' : 'Light' })).toHaveAttribute('aria-checked', 'true')
    await page.keyboard.press('Escape') // one level: the submenu closes, the menu stays
    await expect(sub).toHaveCount(0)
    await expect(menu).toBeVisible()
    await expect(appearance).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(sub.locator('[aria-checked="true"]')).toBeFocused()
    await page.keyboard.press('ArrowLeft') // also closes it back to the parent
    await expect(sub).toHaveCount(0)
    await expect(appearance).toBeFocused()
    const other = theme === 'dark' ? 'Light' : 'Dark'
    await appearance.click()
    await sub.getByRole('menuitemradio', { name: other, exact: true }).click()
    await expect.poll(() => themeAttr(page)).toBe(other.toLowerCase())
    await expect(row(/^Appearance/)).toContainText(other)

    // Language: another submenu; picking a language switches the interface and the value shows under the row
    await row(/^Interface language/).click()
    await page.getByRole('menu', { name: 'Interface language', exact: true }).getByRole('menuitemradio', { name: 'Español', exact: true }).click()
    const menuEs = page.getByRole('menu', { name: 'Menú de la cuenta' })
    await expect(menuEs).toBeVisible()
    await expect(menuEs.getByRole('menuitem', { name: /Idioma de la interfaz/ })).toContainText('Español')
    await menuEs.getByRole('menuitem', { name: /Idioma de la interfaz/ }).click()
    await page.getByRole('menu', { name: 'Idioma de la interfaz' }).getByRole('menuitemradio', { name: 'English', exact: true }).click()
    await expect(menu).toBeVisible()

    // Settings opens from the menu, and Appearance there still works
    await menu.getByRole('menuitem', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('group', { name: 'Appearance' }).getByRole('button', { name: theme === 'dark' ? 'Dark' : 'Light' }).click()
    await expect.poll(() => themeAttr(page)).toBe(theme)

    // the budget slot renders nothing and no budget API is called
    expect(budgetCalls).toEqual([])
    expect(errors).toEqual([])
    await ctx.close()
  })

  test(`collapsed rail (${theme}): gateway icon with the same text as tooltip and label, no loose Settings or theme button`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, { theme, mobile: false }, { collapsed: true })
    await SCREENS.welcome(page, baseURL, ids)
    await page.mouse.move(900, 400) // a new page starts the pointer at 0,0, over the rail: park it on the content
    const bar = rail(page)
    const mark = bar.getByTestId('sidebar-powered-by')
    await expect(mark).toBeVisible()
    await expect(mark).toHaveAttribute('aria-label', CREDIT)
    await expect(mark).toHaveAttribute('title', CREDIT)
    await expect(bar.getByRole('button', { name: /switch to (light|dark) theme/i })).toHaveCount(0)
    await expect(bar.getByRole('button', { name: 'Settings', exact: true })).toHaveCount(0)
    await expect(page.locator('main header').getByRole('button', { name: /settings/i })).toHaveCount(0)
    await expect(bar.locator('[data-user-menu-rail]')).toHaveAttribute('aria-haspopup', 'menu')
    expect(errors).toEqual([])
    await ctx.close()
  })

  // Pointing at ANY rail control opens the auto-hide peek, and the peek drawer then paints over the rail, so the
  // rail avatar is never hit by a pointer for long (Playwright's click() retries forever, as CI showed). What the
  // user reaches under the pointer is the drawer's own account row, which opens the same menu.
  test(`collapsed rail (${theme}): pointing at the avatar peeks the sidebar and clicking there opens the account menu`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, { theme, mobile: false }, { collapsed: true })
    await SCREENS.welcome(page, baseURL, ids)
    const avatar = rail(page).locator('[data-user-menu-rail]')
    const box = await avatar.boundingBox()
    const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    await page.mouse.move(at.x, at.y)
    const panel = sidebar(page)
    await expect(panel).toBeVisible()
    await expect.poll(async () => (await panel.boundingBox()).x).toBe(0) // the slide-in has settled
    await page.mouse.click(at.x, at.y)
    const menu = page.getByRole('menu', { name: 'Account menu' })
    await expect(menu).toBeVisible()
    await expect(menu.getByTestId('user-menu-email')).toHaveText(EMAIL)
    await menu.getByRole('menuitem', { name: 'Settings', exact: true }).click()
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
    expect(errors).toEqual([])
    await ctx.close()
  })

  test(`collapsed rail (${theme}): the rail avatar opens the account menu from the keyboard, even while the peek is still hidden`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, { theme, mobile: false }, { collapsed: true })
    await SCREENS.welcome(page, baseURL, ids)
    await page.mouse.move(900, 400)
    await expect(sidebar(page)).toBeHidden() // parked: no peek before the keyboard acts
    // Hold the slide-in: with a transition-delay the drawer keeps visibility:hidden for 300 ms after the peek starts
    // (what the first frame looks like on any machine), so the menu opens INSIDE a hidden drawer. focus() on a
    // hidden element is a no-op: a one-shot focus call at the first frame leaves focus outside the menu.
    await page.addStyleTag({ content: '#app-sidebar { transition-delay: 300ms !important; }' })
    const avatar = rail(page).locator('[data-user-menu-rail]')
    await avatar.focus() // the rail's onFocus starts the peek
    await expect(avatar).toBeFocused()
    await page.keyboard.press('Enter')
    const menu = page.getByRole('menu', { name: 'Account menu' })
    const first = menu.getByRole('menuitem', { name: 'Settings', exact: true })
    // precondition of this scenario: the menu is open while its drawer is still hidden
    // (a plain DOM read: role locators skip hidden elements and would wait for the drawer to show)
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('[role="menu"] [role^="menuitem"]')).visibility)).toBe('hidden')
    await expect(first).toBeFocused() // once the drawer shows, focus must have followed
    await expect(menu.getByTestId('user-menu-email')).toHaveText(EMAIL)
    await page.keyboard.press('Escape') // one level: the menu closes, focus returns to its trigger
    await expect(menu).toHaveCount(0)
    expect(errors).toEqual([])
    await ctx.close()
  })
}

test('Appearance row names what System resolves to, live (light OS)', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser, { theme: 'dark', mobile: false })
  await page.emulateMedia({ colorScheme: 'light' })
  await SCREENS.welcome(page, baseURL, ids)
  await sidebar(page).getByTestId('sidebar-account').click()
  const menu = page.getByRole('menu', { name: 'Account menu' })
  const appearance = menu.getByRole('menuitem', { name: /^Appearance/ })
  await expect(appearance).toContainText('Dark') // the context starts on an explicit dark theme
  await appearance.click()
  await page.getByRole('menu', { name: 'Appearance', exact: true }).getByRole('menuitemradio', { name: 'System', exact: true }).click()
  await expect.poll(() => themeAttr(page)).toBe('light')
  await expect(appearance).toContainText('System (Light)')
  // the OS flips mid-session: the row follows without a reload
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(appearance).toContainText('System (Dark)')
  expect(errors).toEqual([])
  await ctx.close()
})

test.describe("qa-w1-1-review", () => {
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
})
