import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS } from './lib.mjs'

const policy = (webSearch, extra = {}) => ({ policy: {}, keys: ['web-search', 'mcp-external'], webSearch, ...extra })

test('composer ToolsPicker shows a registered search MCP and only the native Web Search switch', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/tool-policy', (route) => route.fulfill({ json: policy(true) }))
  await page.route('**/api/mcp/connections', (route) => route.fulfill({
    json: {
      connections: [{
        connectionName: 'acme.tools.tavily',
        displayName: 'Tavily',
        comment: 'Search',
        adopted: true,
        status: 'connected',
      }],
    },
  }))
  await SCREENS.welcome(page, baseURL)
  const trigger = page.locator('[data-composer] button[title="Tools"]')
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'Tools' })
  await expect(dialog.getByRole('switch', { name: 'Tavily' })).toBeVisible()
  await expect(dialog.getByRole('switch', { name: 'Web Search' })).toHaveCount(1)
  await expect(dialog.getByText('system.ai.web_search', { exact: true })).toHaveCount(0)
  await ctx.close()
})

test('composer ToolsPicker explains that Web Search is unavailable when the selected engine is down', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/tool-policy', (route) => route.fulfill({ json: policy(false, { webSearchUnavailable: true }) }))
  await SCREENS.welcome(page, baseURL)
  await page.locator('[data-composer] button[title="Tools"]').click()
  const dialog = page.getByRole('dialog', { name: 'Tools' })
  await expect(dialog.getByRole('switch', { name: 'Web Search' })).toHaveCount(0)
  await expect(dialog.getByText(/web search.*unavailable|unavailable.*web search/i)).toBeVisible()
  await ctx.close()
})

test('composer ToolsPicker shows no notice when web search is simply off or not configured (no known-down engine)', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/tool-policy', (route) => route.fulfill({ json: policy(false) }))
  await SCREENS.welcome(page, baseURL)
  await page.locator('[data-composer] button[title="Tools"]').click()
  const dialog = page.getByRole('dialog', { name: 'Tools' })
  await expect(dialog.getByRole('switch', { name: 'Web Search' })).toHaveCount(0)
  await expect(dialog.locator('[data-tool="web-search-unavailable"]')).toHaveCount(0)
  await ctx.close()
})
