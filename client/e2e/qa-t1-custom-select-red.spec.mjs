import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS } from './lib.mjs'

test('custom model selector chevron is inset at least 11px from its right edge', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  try {
    await SCREENS.welcome(page, baseURL)
    const trigger = page.locator('[data-composer] button[aria-label^="Model:"]')
    await expect(trigger).toHaveCount(1)
    await expect(trigger).toBeVisible()
    const inset = await trigger.evaluate((button) => {
      const icon = button.querySelector('svg:last-of-type')
      if (!icon) throw new Error('model picker chevron is missing')
      const b = button.getBoundingClientRect()
      const i = icon.getBoundingClientRect()
      return b.right - i.right
    })
    expect(inset).toBeGreaterThanOrEqual(11)
  } finally {
    await ctx.close()
  }
})
