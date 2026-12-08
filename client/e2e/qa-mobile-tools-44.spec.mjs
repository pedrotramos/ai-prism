// From QA review r1 of W1-6: on a touch screen (coarse pointer) the Tools
// trigger is a 44 x 44 px target; with a mouse it keeps a compact 36 px height.
// Since W1-3 the trigger lives in the composer (a pill with the icon stack).
import { test, expect } from '@playwright/test'
import { newVariantContext, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()

// The chat route paints the composer once in the welcome layout and again in the thread layout (ChatView renders
// it in two places), so the first button is replaced a moment after it is first visible and boundingBox() of a
// replaced node is null. Measure the live element atomically, and only once the box stops changing.
async function settledBox(page, locator) {
  let box = null
  await expect
    .poll(async () => {
      const read = () => locator.evaluate((el) => (el.isConnected ? JSON.stringify(el.getBoundingClientRect()) : null)).catch(() => null)
      const a = await read()
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      const b = await read()
      box = a && a === b ? JSON.parse(b) : null
      return box !== null
    })
    .toBe(true)
  return box
}

test('the mobile Tools target is at least 44 by 44 CSS pixels', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: true })
  const page = await ctx.newPage()
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const tools = page.locator('[data-composer] button[title="Tools"]')
  await expect(tools).toBeVisible()
  const box = await settledBox(page, tools)
  expect(box.width).toBeGreaterThanOrEqual(44)
  expect(box.height).toBeGreaterThanOrEqual(44)
  await ctx.close()
})

test('with a mouse (fine pointer) the Tools target keeps its compact 36 px height', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const tools = page.locator('[data-composer] button[title="Tools"]')
  await expect(tools).toBeVisible()
  const box = await settledBox(page, tools)
  expect(box.width).toBeGreaterThanOrEqual(36)
  expect(box.height).toBeGreaterThanOrEqual(36)
  expect(box.height).toBeLessThan(44)
  await ctx.close()
})
