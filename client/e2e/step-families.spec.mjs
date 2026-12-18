// A30-1: a turn whose only tool is create_deck shows no "Unity Catalog" chip or icon;
// the step carries the deck icon, and an unknown tool a neutral wrench. Built client +
// recorded fixtures; the messages route is answered with page.route.
import { test, expect } from '@playwright/test'
import { newVariantContext, loadFixtures } from './lib.mjs'

const fx = loadFixtures()
const ids = fx.ids
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)

for (const theme of ['light', 'dark']) {
  test(`A30-1: create_deck-only turn has no Unity Catalog chip or UC icon (${theme})`, async ({ browser }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    const page = await ctx.newPage()
    const body = sessionBody(ids.s3)
    const model = sessionBody(ids.s1).messages[1].model
    const tool_calls = [
      { id: 'd1', name: 'create_deck', label: 'Creating the deck', args: { title: 'Q3' }, status: 'ok', durationMs: 900, result: 'ok' },
      { id: 'd2', name: 'brand_new_tool', label: 'Doing a thing', args: {}, status: 'ok', durationMs: 100, result: 'ok' },
    ]
    body.messages = [
      body.messages[0],
      { id: '991', role: 'assistant', content: 'Done.\n\n{{toolcall:d1}}\n\n{{toolcall:d2}}', attachments: null, model, prompt_tokens: 1, completion_tokens: 1, blocks: null, tool_calls, created_at: '2026-11-17T07:09:00.000Z', media_processing: null, intent_classify: null, reasoning: null },
    ]
    await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
    await page.goto(`/#/chat/${ids.s3}`)
    const steps = page.locator('[data-tool-state]')
    await expect(steps).toHaveCount(2)
    await expect(steps.nth(0).locator('[data-tool-icon="deck"] svg')).toHaveCount(1)
    await expect(steps.nth(1).locator('[data-tool-icon="tool"] svg')).toHaveCount(1)
    await expect(page.locator('.tchip')).toHaveCount(0)
    // the card's own text (header chips, AI line, step rows), not the rest of the page
    const card = page.locator('[data-reasoning-card]').first()
    await expect(card).toBeVisible()
    await expect(card.getByText('Unity Catalog')).toHaveCount(0)
    await ctx.close()
  })
}
