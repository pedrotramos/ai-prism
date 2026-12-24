import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext } from './lib.mjs'

const { ids } = loadFixtures()

test('dark-theme code block header prints dark text on white', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  await ctx.route(`**/api/documents/${ids.doc}`, (route) => route.fulfill({
    json: { document: { id: ids.doc, title: 'Code header probe', markdown: '```js\nconst value = 42\n```' } },
  }))
  const page = await ctx.newPage()
  await page.addInitScript(() => { window.print = () => {} })
  try {
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    await page.getByRole('button', { name: 'Open', exact: true }).first().click()
    const studio = page.locator('[data-studio="doc"]')
    await studio.waitFor()
    await studio.locator('[data-studio-export]').click()
    await page.getByRole('menuitem', { name: /PDF/ }).click()
    await page.emulateMedia({ media: 'print' })
    const styles = await page.locator('#doc-print-root').evaluate((root) => ({
      header: getComputedStyle(root.querySelector('.code-block-header')).backgroundColor,
      language: getComputedStyle(root.querySelector('.code-block-lang')).color,
    }))
    console.log(`R2_CODE_HEADER ${JSON.stringify(styles)}`)
    expect(styles.header).toBe('rgb(255, 255, 255)')
    expect(styles.language).toBe('rgb(0, 0, 0)')
  } finally {
    await ctx.close()
  }
})
