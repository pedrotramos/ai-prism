// Models tab: gateway list prices (T4 / item 10). The list-rates route is answered
// with page.route: suggestions are shown as a per-row diff, accepted one by one
// through the normal save path, prefill the Add-model costs, and a refusal only
// shows a message. EVIDENCE_DIR, when set, also saves screenshots.
import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS, clickSettings } from './lib.mjs'

const ENDPOINTS = [
  { id: 'databricks-claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', blurb: '', provider: 'Anthropic', enabled: true, discovered: true, curated: true, sortOrder: 0, priceIn: null, priceOut: null, inferredPriceIn: 2, inferredPriceOut: 10, modality: 'chat' },
  { id: 'databricks-gemini-4-argon', displayName: 'Gemini 4 Argon', blurb: '', provider: 'Google', enabled: true, discovered: true, curated: true, sortOrder: 1, priceIn: 4, priceOut: 20, inferredPriceIn: 4, inferredPriceOut: 20, modality: 'chat' },
  { id: 'databricks-new-model', displayName: 'New model', blurb: '', provider: 'Acme', enabled: false, discovered: true, curated: false, sortOrder: null, priceIn: null, priceOut: null, inferredPriceIn: null, inferredPriceOut: null, modality: 'chat' },
]
const RATES = {
  status: 'ok',
  suggestions: [
    { id: 'databricks-claude-sonnet-5-5', current: { in: 2, out: 10 }, list: { in: 3, out: 15 }, source: 'gateway', changed: true },
    { id: 'databricks-gemini-4-argon', current: { in: 4, out: 20 }, list: { in: 4, out: 20 }, source: 'gateway', changed: false },
    { id: 'databricks-new-model', current: null, list: { in: 0.1, out: 0.5 }, source: 'gateway', changed: true },
  ],
}

async function setup(browser, rates = RATES) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const puts = []
  await page.route('**/api/admin/model-endpoints', (r) => r.fulfill({ json: { endpoints: ENDPOINTS, recommended: [] } }))
  await page.route('**/api/admin/model-endpoints/*', (r) => {
    puts.push(r.request().postDataJSON())
    return r.fulfill({ json: { ok: true } })
  })
  await page.route('**/api/admin/models/list-rates', (r) => r.fulfill({ json: rates }))
  await page.route('**/api/admin/mcp-catalog', (r) => r.fulfill({ json: { entries: [], services: [] } }))
  await SCREENS.welcome(page, 'http://127.0.0.1:' + (process.env.E2E_PORT || 4173))
  await clickSettings(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Models (LLM)', exact: true }).click()
  return { ctx, page, dialog, puts }
}
const shot = async (page, name) => {
  if (process.env.EVIDENCE_DIR) await page.screenshot({ path: `${process.env.EVIDENCE_DIR}/${name}.png` })
}

test('list prices: the button shows a per-row diff and Apply saves that row only', async ({ browser }) => {
  const { ctx, page, dialog, puts } = await setup(browser)
  await shot(page, '10-models-before-fetch')
  await dialog.getByRole('button', { name: 'Fetch list prices' }).click()
  const panel = dialog.getByText('List prices from the gateway').locator('..').locator('..').locator('..')
  await expect(panel.getByText(/Claude Sonnet 5\.5: \$2 \/ \$10 → \$3 \/ \$15/)).toBeVisible()
  await expect(panel.getByText(/Gemini 4 Argon/)).toHaveCount(0) // unchanged rows are not listed
  await shot(page, '10-models-after-fetch')
  expect(puts).toHaveLength(0) // fetching writes nothing
  await dialog.getByRole('button', { name: 'Apply: Claude Sonnet 5.5' }).click()
  await expect.poll(() => puts.length).toBe(1)
  expect(puts[0].priceIn).toBe(3)
  expect(puts[0].priceOut).toBe(15)
  await ctx.close()
})

test('Add model: costs are prefilled from the gateway list price and labelled', async ({ browser }) => {
  const { ctx, page, dialog } = await setup(browser)
  await dialog.getByRole('button', { name: 'Add model', exact: true }).click()
  const priceIn = dialog.getByLabel('New model: input cost (US$/1M tokens)')
  await expect(priceIn).toHaveValue('0.1')
  await expect(dialog.getByText('List price from the gateway').last()).toBeVisible()
  await shot(page, '10-models-add-prefill')
  await priceIn.fill('0.2')
  await expect(dialog.getByText('Manual price')).toBeVisible()
  await ctx.close()
})

test('QA probe: an edited Add-model cost asks before switching Settings tabs', async ({ browser }) => {
  const { ctx, page, dialog } = await setup(browser)
  try {
    await dialog.getByRole('button', { name: 'Add model', exact: true }).click()
    const priceIn = dialog.getByLabel('New model: input cost (US$/1M tokens)')
    await priceIn.fill('0.2')
    await dialog.getByRole('button', { name: 'Tools', exact: true }).click()
    await expect(page.getByRole('alertdialog')).toBeVisible()
    await expect(priceIn).toHaveValue('0.2')
  } finally {
    await ctx.close()
  }
})

test('list prices: a refusal shows a clear message and manual entry still works', async ({ browser }) => {
  const { ctx, page, dialog } = await setup(browser, { status: 'denied', suggestions: [] })
  await dialog.getByRole('button', { name: 'Fetch list prices' }).click()
  await expect(dialog.getByRole('status').filter({ hasText: /isn’t allowed to read list prices/ })).toBeVisible()
  await shot(page, '10-models-denied')
  await dialog.getByRole('button', { name: 'Edit Claude Sonnet 5.5', exact: true }).click()
  await expect(dialog.getByLabel('Display name')).toHaveValue('Claude Sonnet 5.5')
  await ctx.close()
})

test('list prices: Apply all saves every changed row; a failed save is surfaced on its row', async ({ browser }) => {
  const rates = {
    status: 'ok',
    suggestions: [
      { id: 'databricks-claude-sonnet-5-5', current: { in: 2, out: 10 }, list: { in: 3, out: 15 }, source: 'gateway', changed: true },
      { id: 'databricks-gemini-4-argon', current: { in: 4, out: 20 }, list: { in: 5, out: 25 }, source: 'gateway', changed: true },
    ],
  }
  const { ctx, page, dialog, puts } = await setup(browser, rates)
  await dialog.getByRole('button', { name: 'Fetch list prices' }).click()
  await dialog.getByRole('button', { name: 'Apply all' }).click()
  await expect.poll(() => puts.length).toBe(2)
  expect(puts.map((p) => p.priceIn).sort()).toEqual([3, 5])
  await ctx.close()
  const f = await setup(browser, rates)
  await f.page.route('**/api/admin/model-endpoints/*', (r) => r.fulfill({ status: 500, json: { error: 'boom' } }))
  await f.dialog.getByRole('button', { name: 'Fetch list prices' }).click()
  await f.dialog.getByRole('button', { name: 'Apply: Claude Sonnet 5.5' }).click()
  await expect(f.dialog.getByText('boom').first()).toBeVisible()
  await f.ctx.close()
})

test('list prices: a model the gateway has no rate for is named as manual, with no suggestion row', async ({ browser }) => {
  const rates = { status: 'ok', suggestions: [RATES.suggestions[0]], noRate: ['databricks-gemini-4-argon'] }
  const { ctx, dialog } = await setup(browser, rates)
  await dialog.getByRole('button', { name: 'Fetch list prices' }).click()
  await expect(dialog.getByText('No list price from the gateway (manual entry): Gemini 4 Argon')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Apply: Gemini 4 Argon' })).toHaveCount(0)
  await ctx.close()
})
