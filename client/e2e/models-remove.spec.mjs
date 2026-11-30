// Models tab: admins remove models (P5 / item 9). The row's panel has "Remove" behind a
// confirm; a custom model is deleted, a curated one is hidden and can be restored from
// "Removed models". Routes are answered with page.route. EVIDENCE_DIR, when set, saves screenshots.
import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS } from './lib.mjs'

const base = { blurb: '', discovered: true, sortOrder: 0, priceIn: null, priceOut: null, inferredPriceIn: null, inferredPriceOut: null, modality: 'chat', removed: false }
const CUR = { ...base, id: 'databricks-claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', provider: 'Anthropic', enabled: true, curated: true, inferredPriceIn: 2, inferredPriceOut: 10 }
const CUSTOM = { ...base, id: 'acme-llm', displayName: 'Acme LLM', provider: 'Acme', enabled: true, curated: false, sortOrder: 1, priceIn: 1, priceOut: 4 }
const HIDDEN = { ...base, id: 'databricks-gpt-5-6-sol', displayName: 'GPT 5.6 Sol', provider: 'OpenAI', enabled: false, curated: true, removed: true, inferredPriceIn: 5, inferredPriceOut: 30 }

async function setup(browser, endpoints = [CUR, CUSTOM, HIDDEN]) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const calls = []
  const dialogs = []
  let list = endpoints
  page.on('dialog', (d) => { dialogs.push(d.message()); d.accept() })
  await page.route('**/api/admin/model-endpoints', (r) => r.fulfill({ json: { endpoints: list, recommended: [] } }))
  await page.route('**/api/admin/model-endpoints/**', (r) => {
    const req = r.request()
    calls.push(`${req.method()} ${new URL(req.url()).pathname}`)
    if (req.method() === 'DELETE') {
      const id = decodeURIComponent(new URL(req.url()).pathname.split('/').pop())
      const ep = list.find((x) => x.id === id)
      list = ep?.curated ? list.map((x) => (x.id === id ? { ...x, enabled: false, removed: true } : x)) : list.filter((x) => x.id !== id)
      return r.fulfill({ json: { ok: true, mode: ep?.curated ? 'hidden' : 'deleted' } })
    }
    if (req.method() === 'POST') {
      const id = decodeURIComponent(new URL(req.url()).pathname.split('/').slice(-2)[0])
      list = list.map((x) => (x.id === id ? { ...x, removed: false } : x))
    }
    return r.fulfill({ json: { ok: true } })
  })
  await page.route('**/api/admin/mcp-catalog', (r) => r.fulfill({ json: { entries: [], services: [] } }))
  await SCREENS.welcome(page, 'http://127.0.0.1:' + (process.env.E2E_PORT || 4173))
  await page.locator('button[title="Settings"]').first().click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Models (LLM)', exact: true }).click()
  return { ctx, page, dialog, calls, dialogs }
}
const shot = async (page, name) => {
  if (process.env.EVIDENCE_DIR) await page.screenshot({ path: `${process.env.EVIDENCE_DIR}/${name}.png` })
}

test('remove: the panel has Remove, a confirm names the consequence, and a custom model is deleted', async ({ browser }) => {
  const { ctx, page, dialog, calls, dialogs } = await setup(browser)
  await dialog.getByRole('button', { name: 'Edit Acme LLM', exact: true }).click()
  await dialog.getByRole('button', { name: 'Remove Acme LLM', exact: true }).scrollIntoViewIfNeeded()
  await shot(page, '9-models-after-panel')
  await dialog.getByRole('button', { name: 'Remove Acme LLM', exact: true }).click()
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]).toBe('DELETE /api/admin/model-endpoints/acme-llm')
  expect(dialogs[0]).toContain('Acme LLM')
  await expect(dialog.getByRole('button', { name: 'Edit Acme LLM', exact: true })).toHaveCount(0)
  await ctx.close()
})

test('remove: cancelling the confirm sends nothing', async ({ browser }) => {
  const { ctx, page, dialog, calls } = await setup(browser)
  page.removeAllListeners('dialog')
  page.on('dialog', (d) => d.dismiss())
  await dialog.getByRole('button', { name: 'Edit Acme LLM', exact: true }).click()
  await dialog.getByRole('button', { name: 'Remove Acme LLM', exact: true }).click()
  await page.waitForTimeout(200)
  expect(calls).toHaveLength(0)
  await expect(dialog.getByRole('button', { name: 'Edit Acme LLM', exact: true })).toBeVisible()
  await ctx.close()
})

test('remove: a curated model is hidden and can be restored from "Removed models"', async ({ browser }) => {
  const { ctx, page, dialog, calls } = await setup(browser)
  // the already-removed one is not in the list, only behind the toggle
  await expect(dialog.getByRole('button', { name: 'Edit GPT 5.6 Sol', exact: true })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Edit Claude Sonnet 5.5', exact: true }).click()
  await dialog.getByRole('button', { name: 'Remove Claude Sonnet 5.5', exact: true }).click()
  await expect.poll(() => calls.length).toBe(1)
  await expect(dialog.getByRole('button', { name: 'Edit Claude Sonnet 5.5', exact: true })).toHaveCount(0)
  await dialog.getByRole('button', { name: /Removed models \(2\)/ }).click()
  await shot(page, '9-models-removed-section')
  await dialog.getByRole('button', { name: 'Restore Claude Sonnet 5.5', exact: true }).click()
  await expect.poll(() => calls.length).toBe(2)
  expect(calls[1]).toBe('POST /api/admin/model-endpoints/databricks-claude-sonnet-5-5/restore')
  await ctx.close()
})
