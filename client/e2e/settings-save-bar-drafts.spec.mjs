// Settings unsaved bar, second wave (QA r1): the drafts that live inside a tab (Administrators, Agents settings,
// Models add-cost, the Tools panels, the Skills editor) reuse their own save/discard through the footer bar.
import { test, expect } from '@playwright/test'
import { loadFixtures, contextOptions, FETCH_SHIM } from './lib.mjs'

const fx = loadFixtures()

async function open(browser, baseURL) {
  const ctx = await browser.newContext({ ...contextOptions({ theme: 'light', locale: 'en-US' }), viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript(FETCH_SHIM)
  const page = await ctx.newPage()
  const posts = []
  const branding = JSON.parse(fx.routes['GET /api/branding'].body)
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: 'qa.admin@integration.invalid', isAdmin: true, isOwner: true } }))
  await page.route('**/api/branding', (r) => r.fulfill({ json: branding }))
  await page.route('**/api/deck-templates', (r) => r.fulfill({ json: { templates: [] } }))
  await page.route('**/api/skills', (r) => r.fulfill({ json: { skills: [], isAdmin: true } }))
  await page.route('**/api/admins', (r) => {
    if (r.request().method() === 'POST') {
      posts.push(r.request().postDataJSON())
      return r.fulfill({ json: { ok: true } })
    }
    return r.fulfill({ json: { owner: 'qa.owner@example.invalid', admins: [] } })
  })
  await page.route('**/api/admins/candidates', (r) => r.fulfill({ json: { candidates: [] } }))
  await page.route('**/api/admin/agent-catalog', (r) => r.fulfill({ json: { entries: [] } }))
  await page.route('**/api/admin/mcp-catalog', (r) => r.fulfill({ json: { entries: [], suggestions: [] } }))
  await page.goto(`${baseURL}/`)
  await expect(page.locator('#app-sidebar [data-testid="sidebar-account"]')).toBeVisible()
  await page.locator('#app-sidebar [data-user-menu-trigger]').click()
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  return { ctx, page, dialog, posts }
}

test('Administrators: Save from the close prompt adds the typed principal, then Settings closes', async ({ browser, baseURL }) => {
  const { ctx, page, dialog, posts } = await open(browser, baseURL)
  await dialog.getByRole('button', { name: 'Administrators', exact: true }).click()
  await dialog.getByLabel('Add an administrator').fill('qa.user@example.invalid')
  const bar = dialog.getByTestId('settings-unsaved-bar')
  await expect(bar).toBeVisible()
  await dialog.getByRole('button', { name: 'Done' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0)
  expect(posts).toHaveLength(1)
  expect(posts[0].principal).toBe('qa.user@example.invalid')
  await ctx.close()
})

test('Tools: one bar covers the A2A form, and Discard clears it', async ({ browser, baseURL }) => {
  const { ctx, dialog } = await open(browser, baseURL)
  await dialog.getByRole('button', { name: 'Tools', exact: true }).click()
  const url = dialog.getByLabel('Agent card URL')
  await url.fill('https://agent.example.invalid/.well-known/agent-card.json')
  const bar = dialog.getByTestId('settings-unsaved-bar')
  await expect(bar).toBeVisible()
  await bar.getByRole('button', { name: 'Discard' }).click()
  await expect(bar).toHaveCount(0)
  await expect(url).toHaveValue('')
  await ctx.close()
})

test('Skills editor: the scrim, X and Cancel ask first; Discard closes the editor', async ({ browser, baseURL }) => {
  const { ctx, page, dialog } = await open(browser, baseURL)
  await dialog.getByRole('button', { name: 'Skills', exact: true }).click()
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await dialog.getByRole('button', { name: 'Write instructions' }).click()
  const editor = page.getByRole('dialog', { name: 'Write skill instructions' })
  await editor.getByLabel('Title').fill('QA draft')
  await editor.getByRole('button', { name: 'Cancel' }).click()
  const prompt = page.getByRole('alertdialog')
  await expect(prompt).toBeVisible()
  await prompt.getByRole('button', { name: 'Keep editing' }).click()
  await expect(editor.getByLabel('Title')).toHaveValue('QA draft')
  await editor.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(prompt).toBeVisible()
  await prompt.getByRole('button', { name: 'Discard' }).click()
  await expect(editor).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await ctx.close()
})

// ---- r3: the cards the second grep found under Models, Administrators, Personal and Skills ----
test('Models: a changed routing tier shows the bar; Save sends the existing PUT', async ({ browser, baseURL }) => {
  const { ctx, page, dialog } = await open(browser, baseURL)
  const puts = []
  const view = { mode: 'shadow', effectiveMode: 'shadow', tiers: { complex: null, balanced: null, fast: null }, tierStatus: { complex: 'unset', balanced: 'unset', fast: 'unset' } }
  const ep = { id: 'm-big', displayName: 'Big Model', blurb: '', provider: 'Anthropic', modality: 'chat', enabled: true, sortOrder: 0, priceIn: 1, priceOut: 2, inferredPriceIn: null, inferredPriceOut: null, curated: true, discovered: true, removed: false }
  await page.route('**/api/admin/model-endpoints', (r) => r.fulfill({ json: { endpoints: [ep], recommended: [] } }))
  await page.route('**/api/admin/model-routing', (r) => {
    if (r.request().method() === 'PUT') {
      puts.push(r.request().postDataJSON())
      return r.fulfill({ json: { ok: true } })
    }
    return r.fulfill({ json: view })
  })
  await dialog.getByRole('button', { name: 'Models (LLM)', exact: true }).click()
  const section = dialog.getByRole('region', { name: 'Smart routing' })
  await section.getByLabel('Complex', { exact: true }).selectOption('m-big')
  const bar = dialog.getByTestId('settings-unsaved-bar')
  await expect(bar).toBeVisible()
  await bar.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => puts.length).toBe(1)
  expect(puts[0].tiers.complex).toBe('m-big')
  await ctx.close()
})

test('Administrators: a typed egress origin shows the bar and Discard clears it', async ({ browser, baseURL }) => {
  const { ctx, page, dialog } = await open(browser, baseURL)
  await page.route('**/api/admin/egress/settings', (r) => r.fulfill({ json: { mode: 'enforce', origins: [], envOrigins: [], effective: [] } }))
  await dialog.getByRole('button', { name: 'Administrators', exact: true }).click()
  const card = dialog.getByTestId('egress-origins-admin-card')
  const input = card.getByRole('textbox')
  await input.fill('https://cdn.example.com')
  const bar = dialog.getByTestId('settings-unsaved-bar')
  await expect(bar).toBeVisible()
  await bar.getByRole('button', { name: 'Discard' }).click()
  await expect(bar).toHaveCount(0)
  await expect(input).toHaveValue('')
  await ctx.close()
})

test('Personal: an edited memory asks before Settings closes', async ({ browser, baseURL }) => {
  const { ctx, page, dialog } = await open(browser, baseURL)
  await page.route('**/api/memory**', (r) => r.fulfill({ json: { items: [], limits: { contentMaxChars: 500, perUserMax: 200 }, categories: ['other'], sensitiveCategories: [] } }))
  await dialog.getByRole('button', { name: 'Add memory' }).click()
  await dialog.getByRole('textbox', { name: 'Memory text' }).fill('Prefers short answers')
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await ctx.close()
})
