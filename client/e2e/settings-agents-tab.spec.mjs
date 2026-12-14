// Settings > Admin > Agents with the scheduled-agents feature OFF (deferred out of 2.0.0, D66): the tab is still listed for an admin and is never a
// blank panel. It carries the Studio share queue (agents-t8): an explicit empty state when nothing waits, the pending requests otherwise.
// Screenshots go to SETTINGS_AGENTS_SHOTS when set.
import { test, expect } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { newVariantContext, SCREENS, clickSettings, VARIANTS, variantName } from './lib.mjs'

const SHOTS = process.env.SETTINGS_AGENTS_SHOTS
const HASH = 'a'.repeat(64)
const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
const ITEM = { id: 5, agentId: 12, agentName: 'Weekly report', ownerLabel: 'ana@example.com', version: 2, versionHash: HASH, scope: 'account', note: 'Used by sales', createdAt: 1_765_000_000_000, connectors: [] }

async function openAgentsTab(browser, baseURL, variant, pending) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route('**/api/me', (r) => json(r, { email: 'admin@example.com', isAdmin: true, isOwner: true }))
  await page.route('**/api/agents/status', (r) => json(r, { enabled: false, reason: 'env_off' }))
  await page.route('**/api/admin/agent-share-requests**', (r) => json(r, { requests: new URL(r.request().url()).searchParams.get('status') === 'pending' ? pending : [] }))
  await SCREENS.welcome(page, baseURL)
  await clickSettings(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Agents', exact: true }).click()
  return { ctx, page, dialog }
}
const shot = async (page, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))))
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

for (const variant of VARIANTS.filter((v) => !v.mobile)) {
  test(`empty queue: the Agents tab says nothing waits for approval, not a blank panel (${variantName(variant)})`, async ({ browser, baseURL }) => {
    const { ctx, page, dialog } = await openAgentsTab(browser, baseURL, variant, [])
    await expect(dialog.getByText('No agents are waiting for approval.')).toBeVisible()
    await shot(page, `agents-tab-empty-${variantName(variant)}`)
    await ctx.close()
  })
  test(`pending request: the Agents tab lists it (${variantName(variant)})`, async ({ browser, baseURL }) => {
    const { ctx, page, dialog } = await openAgentsTab(browser, baseURL, variant, [ITEM])
    await expect(dialog.locator('[data-request-id="5"]')).toBeVisible()
    await expect(dialog.getByText('No agents are waiting for approval.')).toHaveCount(0)
    await shot(page, `agents-tab-pending-${variantName(variant)}`)
    await ctx.close()
  })
}
