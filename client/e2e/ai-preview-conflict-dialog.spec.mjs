import { test, expect } from '@playwright/test'
import { loadFixtures, contextOptions, FETCH_SHIM } from './lib.mjs'



test.describe("qa-sh4-r2-dialog-a11y-red", () => {
  const fx = loadFixtures()
  const { ids } = fx
  const blocks = JSON.parse(fx.routes[`GET /api/sessions/${ids.s1}/messages`].body).messages.find((m) => m.id === '60').blocks
  const sheet = { ...blocks.find((b) => b.type === 'spreadsheet'), id: ids.sheet, revision: 3 }
  const doc = { ...blocks.find((b) => b.type === 'document'), id: ids.doc, revision: 3 }

  for (const kind of ['sheet', 'doc']) {
    test(`SH4 AC4: dismissing a stale ${kind} AI-preview conflict restores focus to Accept`, async ({ browser, baseURL }) => {
      const spreadsheet = kind === 'sheet'
      const api = spreadsheet ? 'spreadsheets' : 'documents'
      const key = spreadsheet ? 'spreadsheet' : 'document'
      const id = spreadsheet ? ids.sheet : ids.doc
      const current = spreadsheet ? sheet : doc
      const rootSelector = spreadsheet ? '[data-studio="sheet"]' : '[data-studio="doc"]'
      const openName = spreadsheet ? 'Open studio' : 'Open'
      const ctx = await browser.newContext({ ...contextOptions({ theme: 'dark', mobile: false }) })
      try {
        await ctx.addInitScript(FETCH_SHIM)
        await ctx.route(`**/api/${api}/${id}`, (route) => {
          if (route.request().method() === 'GET') return route.fulfill({ json: { [key]: current } })
          return route.fulfill({
            status: 409,
            json: { error: `${key}_conflict`, code: `${key}_conflict`, revision: 4, [key]: { ...current, revision: 4 } },
          })
        })
        await ctx.route(`**/api/${api}/${id}/tweak`, (route) =>
          route.fulfill({ json: { [key]: { ...current, title: 'AI preview' }, model: 'probe', usage: { prompt_tokens: 1, completion_tokens: 1 } } }),
        )
        const page = await ctx.newPage()
        await page.goto(`${baseURL}/#/chat/${ids.s1}`)
        await page.getByRole('button', { name: openName, exact: true }).first().click()
        const root = page.locator(rootSelector)
        await root.waitFor()
        const panel = root.locator('[data-studio-ai-panel]')
        await panel.getByRole('textbox').fill('Rename this artifact')
        await panel.getByRole('button', { name: /Apply|Run/ }).first().click()
        const accept = panel.getByRole('button', { name: 'Accept & save', exact: true })
        await accept.click()
        const dialog = page.getByRole('alertdialog')
        await expect(dialog).toBeVisible()
        const reload = dialog.getByRole('button', { name: 'Reload the saved version', exact: true })
        await expect(reload).toBeFocused()
        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)
        await expect(accept).toBeFocused()
      } finally {
        await ctx.close()
      }
    })
  }
})
