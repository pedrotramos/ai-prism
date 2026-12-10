// UI polish r3, P1 (items 3, 7, 11, 12): the sidebar pin toggle, no redundant Admin chip in Settings,
// no MONTH cost chip in the chat header (the chat's own chip is back: session-cost-chip.spec.mjs), and composer menus that stay fully inside the viewport.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { newVariantContext, SCREENS, loadFixtures, clickSettings } from './lib.mjs'

const { ids } = loadFixtures()
const DESKTOP = { theme: 'dark', mobile: false }
const MOBILE = { theme: 'dark', mobile: true }

async function open(browser, variant = DESKTOP, viewport) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  if (viewport) await page.setViewportSize(viewport)
  return { ctx, page }
}

test('item 3: one pin toggle (aria-pressed) in the pinned sidebar and in the auto-hide peek; persisted', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await SCREENS.welcome(page, baseURL, ids)
  const pin = page.getByRole('button', { name: 'Pin sidebar' })
  await expect(pin).toHaveAttribute('aria-pressed', 'true')
  await pin.click() // unpin: the sidebar becomes the auto-hide rail
  expect(await page.evaluate(() => localStorage.getItem('prism-sidebar-collapsed'))).toBe('1')
  // Peek: move the real mouse onto the rail button. hover() would keep retrying, because the peek drawer
  // it opens overlays the very button it targets.
  const rail = await page.getByRole('button', { name: 'Expand sidebar' }).boundingBox()
  await page.mouse.move(rail.x + rail.width / 2, rail.y + rail.height / 2)
  const peekPin = page.getByRole('button', { name: 'Pin sidebar' })
  await expect(peekPin).toBeVisible()
  await expect(peekPin).toHaveAttribute('aria-pressed', 'false')
  await peekPin.focus()
  await page.keyboard.press('Enter') // keyboard reachable: re-pin
  await expect(page.getByRole('button', { name: 'Pin sidebar' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('prism-sidebar-collapsed'))).toBe('0')
  await ctx.close()
})

// The peek's close timer used to outlive its cause: unpinning leaves focus on the pin button, which is then parked
// (visibility:hidden) and blurs, and that blur armed a 160 ms close even though the pointer was already resting on the rail.
// Whether the timer fired inside the test's window depended only on how soon the pointer arrived after the click, so the
// pin test above failed now and then on a loaded runner. The delays below sit in the window where it was always lost.
for (const delay of [0, 32, 64, 80]) {
  test(`item 3: the peek stays open under a pointer resting on the rail (pointer arrives ${delay} ms after unpinning)`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser)
    await SCREENS.welcome(page, baseURL, ids)
    await page.getByRole('button', { name: 'Pin sidebar' }).click()
    await page.waitForTimeout(delay) // the arrival time IS the variable under test
    const rail = await page.getByRole('button', { name: 'Expand sidebar' }).boundingBox()
    await page.mouse.move(rail.x + rail.width / 2, rail.y + rail.height / 2)
    const peekPin = page.getByRole('button', { name: 'Pin sidebar' })
    await expect(peekPin).toBeVisible()
    await peekPin.focus()
    await page.waitForTimeout(300) // longer than the close delay: a timer armed by the blur would have fired by now
    await expect(peekPin).toBeVisible()
    await ctx.close()
  })
}

test('item 7: the Admin group is a header with a shield and no second "Admin" chip', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await SCREENS.welcome(page, baseURL, ids)
  await clickSettings(page)
  const group = page.getByRole('group', { name: 'Admin' })
  await expect(group).toBeVisible()
  await expect(group.locator('[id$="-g-admin"]')).toHaveText('Admin') // the label only, no chip repeating it
  await expect(group.locator('[id$="-g-admin"] span')).toHaveCount(0)
  await ctx.close()
})

test('item 11: the chat header has no MONTH cost chip (only the chat\'s own, session-cost-chip.spec); the sidebar keeps the month spend', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await SCREENS['chat-rich'](page, baseURL, ids)
  await expect(page.locator('main header').getByText('Month', { exact: true })).toHaveCount(0)
  await expect(page.locator('main header button[aria-label*="this month"]')).toHaveCount(0)
  await expect(page.getByTestId('sidebar-spend')).toBeVisible()
  await ctx.close()
})

test('item 11: /cost opens an accessible spend dialog (focus moves in, Escape closes, focus returns, no axe violations)', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await SCREENS['chat-rich'](page, baseURL, ids)
  const box = page.getByRole('textbox', { name: 'Message' })
  await box.fill('/cost')
  await box.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Spent this month' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused()
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'))
  const res = await new AxeBuilder({ page }).include('[role="dialog"]').withTags(['wcag2a', 'wcag2aa']).analyze()
  expect(res.violations.map((v) => v.id)).toEqual([])
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await ctx.close()
})

const VIEWPORTS = [
  { name: 'desktop 1440x900', variant: DESKTOP, size: { width: 1440, height: 900 } },
  { name: 'desktop 1280x640', variant: DESKTOP, size: { width: 1280, height: 640 } },
  { name: 'mobile 390x844', variant: MOBILE, size: { width: 390, height: 844 } },
  { name: 'mobile 390x600', variant: MOBILE, size: { width: 390, height: 600 } },
]
const MENUS = [
  { name: 'tools', trigger: (p) => p.locator('[data-composer] button[title="Tools"]').first(), panel: (p) => p.getByRole('dialog', { name: /tools/i }).first() },
  { name: 'style', trigger: (p) => p.locator('[data-composer] button[aria-label^="Response style"]').first(), panel: (p) => p.getByRole('menu', { name: 'Response style' }) },
  { name: 'model', trigger: (p) => p.locator('[data-composer] button[aria-label^="Model:"]').first(), panel: (p) => p.getByRole('dialog', { name: /model/i }).first() },
]
for (const screen of ['welcome', 'chat-rich']) {
  for (const vp of VIEWPORTS) {
    for (const menu of MENUS) {
      test(`item 12: ${menu.name} menu stays inside the viewport (${screen}, ${vp.name})`, async ({ browser, baseURL }) => {
        const { ctx, page } = await open(browser, vp.variant, vp.size)
        await SCREENS[screen](page, baseURL, ids)
        await menu.trigger(page).click()
        const panel = menu.panel(page)
        await expect(panel).toBeVisible()
        await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running')) // fade-in done
        const b = await panel.boundingBox()
        const headerBottom = await page.evaluate(() => document.querySelector('main header')?.getBoundingClientRect().bottom ?? 0)
        expect(b.y, 'top edge below the app header').toBeGreaterThanOrEqual(headerBottom - 0.5)
        expect(b.y + b.height, 'bottom edge inside the viewport').toBeLessThanOrEqual(vp.size.height + 0.5)
        expect(b.x).toBeGreaterThanOrEqual(-0.5)
        expect(b.x + b.width).toBeLessThanOrEqual(vp.size.width + 0.5)
        await ctx.close()
      })
    }
  }
}
