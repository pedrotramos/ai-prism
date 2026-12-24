// Document Studio "Export > PDF": the generated PDF must be a normal A4 document. Regression for the
// user report (2026-12-24): text squeezed into a narrow column on the right and mostly blank pages,
// because the print CSS only hid the rest of the app with `visibility:hidden` (the hidden panes kept
// their layout boxes and pushed the document aside). The test stubs window.print (the native dialog
// cannot be driven), then renders the page to a real PDF with Chromium's print pipeline and inspects it.
import { test, expect } from '@playwright/test'
import { createRequire } from 'node:module'
import { loadFixtures, newVariantContext } from './lib.mjs'

const require = createRequire(import.meta.url)
const pdfParse = require('pdf-parse')

const { ids } = loadFixtures()

const section = (n) =>
  `## Section ${n}\n\nPARA${n} ` + 'The quick brown fox jumps over the lazy dog and keeps running through the long document. '.repeat(6) +
  `\n\n- item ${n}.a with some words\n- item ${n}.b with some words\n- item ${n}.c with some words\n\n`
const MARKDOWN =
  '# Long export memo\n\n' + Array.from({ length: 14 }, (_, i) => section(i + 1)).join('') +
  '```js\nconst answer = 42\nconsole.log(answer)\n```\n\n| Col A | Col B |\n| --- | --- |\n| a1 | b1 |\n| a2 | b2 |\n\nTHE-END-MARKER\n'

// text items with their x position / page width, via pdf-parse's per-page hook
async function inspect(buffer) {
  const pages = []
  await pdfParse(buffer, {
    pagerender: async (pageData) => {
      const vp = pageData.getViewport(1.0)
      const tc = await pageData.getTextContent()
      const items = tc.items.filter((i) => i.str.trim()).map((i) => ({ str: i.str, x: i.transform[4], w: i.width }))
      pages.push({ width: vp.width, items })
      return items.map((i) => i.str).join(' ')
    },
  })
  return pages
}

test('document PDF export: A4, full text width, no blank pages', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  await ctx.route(`**/api/documents/${ids.doc}`, (route) =>
    route.fulfill({ json: { document: { id: ids.doc, title: 'Long export memo', markdown: MARKDOWN } } }),
  )
  const page = await ctx.newPage()
  try {
    await page.addInitScript(() => { window.print = () => { window.__printCalls = (window.__printCalls || 0) + 1 } })
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    await page.getByRole('button', { name: 'Open', exact: true }).first().click()
    const root = page.locator('[data-studio="doc"]')
    await root.waitFor()
    await expect(root.getByText('THE-END-MARKER')).toBeVisible()
    await root.locator('[data-studio-export]').click()
    await page.getByRole('menuitem', { name: /PDF/ }).click()
    await expect.poll(() => page.evaluate(() => window.__printCalls || 0)).toBe(1)

    await page.emulateMedia({ media: 'print' })
    const buf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true })
    const pages = await inspect(buf)

    expect(pages.length).toBeGreaterThan(1)
    expect(pages.length).toBeLessThan(12)
    const A4 = 595
    pages.forEach((p, i) => {
      expect(Math.abs(p.width - A4)).toBeLessThan(3) // A4 portrait, not a viewport-sized page
      // no blank pages: every page is substantially filled (the last one may hold just a short tail)
      expect(p.items.length, `page ${i + 1} of ${pages.length} has text`).toBeGreaterThan(i === pages.length - 1 ? 0 : 10)
    })
    const all = pages.flatMap((p) => p.items.map((i) => i.str)).join(' ')
    for (const needle of ['Long export memo', 'PARA1', 'PARA14', 'THE-END-MARKER', 'answer', 'a2']) expect(all).toContain(needle)

    // the text must start near the left margin and use most of the page width (the bug put it in the right 40%)
    const xs = pages.flatMap((p) => p.items.map((i) => i.x))
    const right = Math.max(...pages.flatMap((p) => p.items.map((i) => i.x + i.w)))
    expect(Math.min(...xs)).toBeLessThan(A4 * 0.18)
    expect(right).toBeGreaterThan(A4 * 0.7)
    expect(right).toBeLessThan(A4 * 0.97)
  } finally {
    await ctx.close()
  }
})
