// The sharing dialog's tabs follow the ARIA tabs pattern: every tab's `aria-controls` names a tabpanel that is in the DOM (the inactive panel is
// `hidden`, not unmounted), the panel points back with `aria-labelledby`, and exactly one panel is visible. Light and dark, plus axe wcag2a/aa on the
// open dialog. Every /api/shares* request is answered with page.route (no backend).
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()
const PREVIEW = {
  dataSources: [{ kind: 'file', label: 'plan.pdf', obo: false, count: 1, key: 'file:plan.pdf' }],
  requiresAcknowledgment: false,
  sharedToolPayloads: 'author_only',
  toolPayloadsPresent: false,
  snapshotBytes: 100,
  authorCount: 1,
  existingShares: [],
  policy: { maxExpiryDays: 90, allowNeverExpire: true },
}

for (const theme of ['dark', 'light']) {
  test(`every sharing tab aria-controls reference resolves to a panel (${theme})`, async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    const page = await ctx.newPage()
    await page.route('**/api/shares**', (route) => {
      const url = new URL(route.request().url())
      if (url.pathname === '/api/shares/preview') return route.fulfill({ json: PREVIEW })
      if (url.pathname === '/api/shares') return route.fulfill({ json: { items: [], nextCursor: null } })
      return route.fulfill({ status: 404, json: { error: 'share_not_found' } })
    })
    await SCREENS['chat-rich'](page, baseURL, ids)
    await page.locator('[data-topbar-share]').click()
    const d = page.getByRole('dialog', { name: 'Share this chat' })
    await expect(d).toBeVisible()

    const check = async (selected) => {
      const tabs = d.getByRole('tab')
      await expect(tabs).toHaveCount(2)
      for (let i = 0; i < 2; i++) {
        const tab = tabs.nth(i)
        const controls = await tab.getAttribute('aria-controls')
        expect(controls, 'the tab names its panel').toBeTruthy()
        const panel = page.locator(`[id="${controls}"]`)
        await expect(panel, `aria-controls="${controls}" resolves`).toHaveCount(1)
        await expect(panel).toHaveAttribute('role', 'tabpanel')
        expect(await panel.getAttribute('aria-labelledby')).toBe(await tab.getAttribute('id'))
        const isSelected = (await tab.getAttribute('aria-selected')) === 'true'
        expect(isSelected).toBe(i === selected)
        if (isSelected) await expect(panel).toBeVisible()
        else await expect(panel).toBeHidden()
      }
    }
    await check(0)
    await d.getByRole('tab', { name: /Shared \(/ }).click()
    await check(1)
    await d.getByRole('tab', { name: 'New share' }).click()
    await check(0)

    const axe = await new AxeBuilder({ page }).include('[role="dialog"]').withTags(['wcag2a', 'wcag2aa']).analyze()
    expect(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([])
    await ctx.close()
  })
}
