import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext } from './lib.mjs'

const { ids } = loadFixtures()
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/sioAAAAASUVORK5CYII='
const MARKDOWN = `# Print acceptance probe\n\n![PDF fixture image](${PIXEL})\n\n##### Fifth-level heading\n\nParagraph after h5.\n\n###### Sixth-level heading\n\nParagraph after h6.\n\n\`\`\`js\nconst answer = 42\n\`\`\`\n`

async function openExport({ browser, baseURL }) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  await ctx.route(`**/api/documents/${ids.doc}`, (route) =>
    route.fulfill({ json: { document: { id: ids.doc, title: 'Print acceptance probe', markdown: MARKDOWN } } }),
  )
  const page = await ctx.newPage()
  await page.addInitScript(() => { window.print = () => { window.__printCalls = (window.__printCalls || 0) + 1 } })
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  await page.getByRole('button', { name: 'Open', exact: true }).first().click()
  const studio = page.locator('[data-studio="doc"]')
  await studio.waitFor()
  await expect(studio.getByText('Paragraph after h5.')).toBeVisible()
  await studio.locator('[data-studio-export]').click()
  await page.getByRole('menuitem', { name: /PDF/ }).click()
  await expect.poll(() => page.evaluate(() => window.__printCalls || 0)).toBe(1)
  await page.emulateMedia({ media: 'print' })
  return { ctx, page, studio }
}

test('PDF clone carries images and afterprint restores the app', async ({ browser, baseURL }) => {
  const { ctx, page } = await openExport({ browser, baseURL })
  try {
    const image = page.locator('#doc-print-root img')
    await expect(image).toHaveCount(1)
    await expect.poll(() => image.evaluate((img) => img.complete && img.naturalWidth)).toBe(1)
    await page.pdf({ path: 'client/e2e/.output/qa-pdf-image.pdf', format: 'A4' })
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await expect(page.locator('#doc-print-root')).toHaveCount(0)
    await expect(page.locator('html')).not.toHaveClass(/doc-printing/)
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark') // the screen theme is back
    await expect(page.locator('[data-studio="doc"]')).toBeVisible()
  } finally {
    await ctx.close()
  }
})

test('PDF keeps all heading levels with their following content', async ({ browser, baseURL }) => {
  const { ctx, page } = await openExport({ browser, baseURL })
  try {
    const headings = page.locator('#doc-print-root h1, #doc-print-root h2, #doc-print-root h3, #doc-print-root h4, #doc-print-root h5, #doc-print-root h6')
    await expect(headings).toHaveCount(3)
    const values = await headings.evaluateAll((elements) => elements.map((element) => [element.tagName, getComputedStyle(element).breakAfter]))
    for (const [tag, breakAfter] of values) expect(breakAfter, tag).toBe('avoid')
  } finally {
    await ctx.close()
  }
})

test('dark-theme code prints dark text on white', async ({ browser, baseURL }) => {
  const { ctx, page } = await openExport({ browser, baseURL })
  try {
    const styles = await page.locator('#doc-print-root pre code').evaluate((node) => ({
      color: getComputedStyle(node).color,
      background: getComputedStyle(node).backgroundColor,
      page: getComputedStyle(document.querySelector('#doc-print-root')).backgroundColor,
    }))
    expect(styles).toEqual({ color: 'rgb(0, 0, 0)', background: 'rgb(255, 255, 255)', page: 'rgb(255, 255, 255)' })
  } finally {
    await ctx.close()
  }
})
