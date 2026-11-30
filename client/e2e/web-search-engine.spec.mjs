// P6: the admin Tools tab picks the app-wide default web search engine (native, or a registered external MCP service). The routes
// are answered with page.route; the select is keyboard-operable and a change is one PUT.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import fs from 'node:fs'
import { AXE_TAGS, newVariantContext, SCREENS } from './lib.mjs'

const STATUS = {
  mode: 'auto',
  enabled: true,
  offReason: null,
  chain: [{ kind: 'managed-mcp', provider: 'databricks', service: 'system.ai.web_search', state: 'up', lastMs: 300 }],
  last24h: { calls: 1, errors: 0, byCode: {} },
}
const OPTIONS = [{ service: 'acme.tools.tavily', displayName: 'Tavily' }, { service: 'acme.tools.firecrawl', displayName: '' }]
const SHOTS = process.env.P6_SHOT_DIR || ''

async function open(browser, baseURL, { engine = 'native', engineStatus = 200 } = {}) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const state = { engine, puts: [] }
  await page.route('**/api/admin/model-endpoints', (r) => r.fulfill({ json: { endpoints: [], recommended: [] } }))
  await page.route('**/api/admin/mcp-catalog', (r) => r.fulfill({ json: { entries: [], suggestions: [] } }))
  await page.route('**/api/admins', (r) => r.fulfill({ json: { owner: 'owner@example.com', admins: [] } }))
  await page.route('**/api/admins/candidates', (r) => r.fulfill({ json: { candidates: [] } }))
  await page.route('**/api/skills', (r) => r.fulfill({ json: { skills: [], isAdmin: true } }))
  await page.route('**/api/deck-templates', (r) => r.fulfill({ json: { templates: [] } }))
  await page.route('**/api/admin/web-search/status', (r) => r.fulfill({ json: STATUS }))
  await page.route('**/api/admin/web-search/engine', (r) => {
    if (engineStatus !== 200) return r.fulfill({ status: engineStatus, json: { error: 'x' } })
    if (r.request().method() === 'PUT') {
      const body = r.request().postDataJSON()
      state.puts.push(body)
      state.engine = body.engine
    }
    return r.fulfill({ json: { engine: state.engine, options: OPTIONS } })
  })
  await SCREENS.welcome(page, baseURL)
  await page.locator('button[title="Settings"]').first().click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Tools', exact: true }).click()
  const card = dialog.getByRole('region', { name: 'Web Search' })
  await expect(card).toBeVisible()
  return { ctx, page, card, state }
}

test('the engine select defaults to Native, lists the registered MCPs (never the managed one) and PUTs the choice', async ({ browser, baseURL }) => {
  const { ctx, page, card, state } = await open(browser, baseURL)
  const select = card.getByLabel('Default search engine')
  await expect(select).toHaveValue('native')
  const labels = await select.locator('option').allTextContents()
  expect(labels).toEqual(['Native (built in)', 'Tavily (acme.tools.tavily)', 'acme.tools.firecrawl'])
  expect(labels.join()).not.toContain('system.ai.web_search')
  if (SHOTS) {
    fs.mkdirSync(SHOTS, { recursive: true })
    await card.screenshot({ path: `${SHOTS}/after-admin-engine-native.png` })
  }
  await select.selectOption('acme.tools.tavily')
  await expect(select).toHaveValue('acme.tools.tavily')
  expect(state.puts).toEqual([{ engine: 'acme.tools.tavily' }])
  if (SHOTS) await card.screenshot({ path: `${SHOTS}/after-admin-engine-tavily.png` })
  await select.selectOption('native')
  expect(state.puts.at(-1)).toEqual({ engine: 'native' })
  await ctx.close()
})

test('a non-admin (engine route 403) sees no engine select', async ({ browser, baseURL }) => {
  const { ctx, card } = await open(browser, baseURL, { engineStatus: 403 })
  await expect(card.getByLabel('Default search engine')).toHaveCount(0)
  await ctx.close()
})

test('the engine select has no serious a11y violations', async ({ browser, baseURL }) => {
  const { ctx, page, card } = await open(browser, baseURL)
  await expect(card.getByLabel('Default search engine')).toBeVisible()
  const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).include('[data-testid="web-search-card"]').analyze()
  expect(r.violations.filter((v) => ['serious', 'critical'].includes(v.impact))).toEqual([])
  await ctx.close()
})
