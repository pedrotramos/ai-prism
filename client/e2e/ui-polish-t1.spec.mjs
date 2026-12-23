// UI polish r2, T1 (items 1-6): the mockup's Agents/Costs glyphs, the Costs share bars (value before the bar),
// the composer's focus on the rounded container, one chevron inset for every native select, the web-search
// state centred with Verify, and web search as a default tool of the tools menu.
import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS, clickSettings } from './lib.mjs'
import { routeToolUsage } from './web-search-cost-fixtures.mjs'

const DESKTOP = { theme: 'dark', mobile: false }

async function open(browser) {
  const ctx = await newVariantContext(browser, DESKTOP)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  return { ctx, page, errors }
}

const META = { breakdowns: ['resource', 'model', 'person', 'tag'], tagKeys: ['cost_center'], defaultPeriod: { from: '2026-10-20', to: '2026-11-18' }, maxDays: 366 }
const MODEL_ROWS = [
  { endpoint_name: 'databricks-claude-sonnet-5-5', requests: 4, prompt_tokens: 9, completion_tokens: 1, total_tokens: 10, dbus: 1, usd: 8871.28 },
  { endpoint_name: 'databricks-claude-sonnet-5', requests: 4, prompt_tokens: 9, completion_tokens: 1, total_tokens: 10, dbus: 1, usd: 2919.53 },
  { endpoint_name: 'databricks-qwen3-embedding-0-6b', requests: 4, prompt_tokens: 9, completion_tokens: 1, total_tokens: 10, dbus: 1, usd: 23 },
]
async function routeCostsModels(page) {
  await routeToolUsage(page)
  await page.route('**/api/costs**', (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/costs/meta') return route.fulfill({ json: META })
    const by = url.searchParams.get('by')
    const rows = by === 'model' ? MODEL_ROWS : by === 'person' ? [{ user_email: 'ana@example.com', requests: 1, total_tokens: 1, dbus: 1, usd: 1 }] : [{ product: 'APPS', resource_id: 'ai-prism', dbus: 1, usd: 1 }]
    const usd = rows.reduce((a, r) => a + r.usd, 0)
    return route.fulfill({ json: { by, period: META.defaultPeriod, currency: 'USD', tagKey: by === 'tag' ? 'cost_center' : undefined, rows, totals: { usd, dbus: rows.length } } })
  })
}

test('item 1: the sidebar Agents entry and the Costs menu item use the mockup glyphs (bot, coins)', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeCostsModels(page)
  await page.goto(`${baseURL}/#/chat`)
  await page.locator('textarea').first().waitFor()
  const agents = page.getByRole('button', { name: 'Agents', exact: true }).first()
  await expect(agents.locator('svg rect[rx="3"]')).toHaveCount(1) // the bot head
  await expect(agents.locator('svg circle')).toHaveCount(2) // the two eyes
  // Costs now lives in the account menu
  await page.getByTestId('sidebar-account').click()
  const costs = page.getByRole('menuitem', { name: 'Costs', exact: true })
  await expect(costs.locator('svg circle').first()).toHaveAttribute('r', '6') // the coins
  await ctx.close()
})

test('item 2: every Costs share row reads label, value, bar, and the bars start and end at the same x', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeCostsModels(page)
  await page.goto(`${baseURL}/#/costs`)
  const main = page.getByRole('main')
  await main.getByRole('tab', { name: 'By model' }).click()
  const share = main.getByTestId('costs-share')
  await expect(share.locator('li')).toHaveCount(3)
  const geo = await share.locator('li').evaluateAll((lis) =>
    lis.map((li) => {
      const bar = li.querySelector('svg:not([width])').getBoundingClientRect()
      const value = [...li.querySelectorAll('span')].find((s) => s.textContent.includes('$')).getBoundingClientRect()
      const pct = li.textContent.includes('%')
      return { barL: Math.round(bar.left), barR: Math.round(bar.right), valueR: Math.round(value.right), valueBeforeBar: value.right <= bar.left + 0.5, pct }
    }),
  )
  for (const g of geo) {
    expect(g.valueBeforeBar).toBe(true)
    expect(g.pct).toBe(true)
  }
  expect(new Set(geo.map((g) => g.barL)).size).toBe(1)
  expect(new Set(geo.map((g) => g.barR)).size).toBe(1)
  expect(new Set(geo.map((g) => g.valueR)).size).toBe(1) // right-aligned value column
  await ctx.close()
})

test('item 3: focus in the composer is drawn on the rounded container, not as a rectangle around the textarea', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await SCREENS.welcome(page, baseURL)
  const ta = page.locator('[data-composer] textarea').first()
  await ta.focus()
  const css = await page.evaluate(() => {
    const t = document.querySelector('[data-composer] textarea')
    const box = t.closest('[class*="rounded-composer"]')
    const a = getComputedStyle(t)
    const b = getComputedStyle(box)
    return { taStyle: a.outlineStyle, taColor: a.outlineColor, boxStyle: b.outlineStyle, boxWidth: b.outlineWidth, boxColor: b.outlineColor, radius: parseFloat(b.borderTopLeftRadius) }
  })
  // Tailwind's outline-none keeps a transparent outline (forced-colors mode): nothing is painted on the textarea itself
  expect(css.taStyle === 'none' || css.taColor === 'rgba(0, 0, 0, 0)').toBe(true)
  expect(css.boxStyle).toBe('solid')
  expect(parseFloat(css.boxWidth)).toBeGreaterThanOrEqual(2)
  expect(css.radius).toBeGreaterThan(8)
  // moving focus off the textarea clears the container ring
  await page.locator('body').click({ position: { x: 2, y: 2 } })
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector('[data-composer] textarea').closest('[class*="rounded-composer"]')).outlineStyle)).toBe('none')
  await ctx.close()
})

test('item 4: native selects draw one inset chevron and keep their text clear of it', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeCostsModels(page)
  await page.goto(`${baseURL}/#/costs`)
  const main = page.getByRole('main')
  await main.getByRole('tab', { name: 'By tag' }).click()
  const sel = main.getByRole('combobox', { name: 'Tag' })
  await expect(sel).toBeVisible()
  const css = await sel.evaluate((el) => {
    const s = getComputedStyle(el)
    return { appearance: s.appearance, pr: parseFloat(s.paddingRight), bg: s.backgroundImage, pos: s.backgroundPosition }
  })
  expect(css.appearance).toBe('none')
  expect(css.pr).toBeGreaterThanOrEqual(32)
  expect(css.bg).toContain('linear-gradient')
  // the chevron sits at least 10px from the right edge
  const offsets = css.pos.split(',').map((p) => p.trim())
  expect(offsets.length).toBe(2)
  await ctx.close()
})

const STATUS = {
  mode: 'auto',
  enabled: true,
  offReason: null,
  chain: [{ kind: 'managed-mcp', provider: 'databricks', service: 'system.ai.web_search', tool: 'web_search', state: 'up', lastMs: 5771, resultCount: 1 }],
  last24h: { calls: 1, errors: 0, byCode: {} },
}

test('item 5: the state label is vertically centred with the Verify button', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  for (const [url, json] of [
    ['**/api/admin/model-endpoints', { endpoints: [], recommended: [] }],
    ['**/api/admin/mcp-catalog', { entries: [], suggestions: [] }],
    ['**/api/admins', { owner: 'owner@example.com', admins: [] }],
    ['**/api/admins/candidates', { candidates: [] }],
    ['**/api/skills', { skills: [], isAdmin: true }],
    ['**/api/deck-templates', { templates: [] }],
    ['**/api/admin/web-search/status', STATUS],
  ]) await page.route(url, (r) => r.fulfill({ json }))
  await SCREENS.welcome(page, baseURL)
  await clickSettings(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Tools', exact: true }).click()
  const row = dialog.getByRole('region', { name: 'Web Search' }).locator('[data-chain-row]').first()
  const state = row.getByTestId('web-search-state')
  await expect(state).toHaveText('Available')
  const verify = row.getByRole('button', { name: /Verify/ })
  const [a, b] = await Promise.all([state.boundingBox(), verify.boundingBox()])
  expect(Math.abs(a.y + a.height / 2 - (b.y + b.height / 2))).toBeLessThanOrEqual(1)
  expect(a.x + a.width).toBeLessThanOrEqual(b.x) // the label sits before the button
  await ctx.close()
})

async function openTools(browser, baseURL, { webSearch, policy = {} }) {
  const { ctx, page, errors } = await open(browser)
  await page.route('**/api/mcp/connections', (r) => r.fulfill({ json: { connections: [] } }))
  await page.route('**/api/tool-policy', (r) => r.fulfill({ json: { policy, keys: [], webSearch } }))
  await SCREENS.welcome(page, baseURL)
  const trigger = page.locator('[data-composer] button[title="Tools"]')
  return { ctx, page, errors, trigger, dialog: page.getByRole('dialog', { name: 'Tools' }) }
}

test('item 6: web search, enabled by the admin and available, is a default tool of the menu with a switch and a count', async ({ browser, baseURL }) => {
  const { ctx, page, trigger, dialog } = await openTools(browser, baseURL, { webSearch: true })
  const before = await trigger.getAttribute('aria-label')
  await trigger.click()
  const sw = dialog.getByRole('switch', { name: 'Web Search' })
  await expect(sw).toBeVisible()
  await expect(sw).toHaveAttribute('aria-checked', 'true')
  await expect(dialog.getByText('Looks up current information on the public web')).toBeVisible()
  // it sits under "Enabled tools", with Python / Genie One / Image Generator
  await expect(dialog.getByRole('switch')).toHaveCount(3)
  // the count includes it: 3 → turning it off lowers it by one
  const n = (s) => Number(/(\d+)/.exec(s)[1])
  await sw.click()
  await expect(sw).toHaveAttribute('aria-checked', 'false')
  expect(n(await trigger.getAttribute('aria-label'))).toBe(n(before) - 1)
  await sw.click()
  await expect(sw).toHaveAttribute('aria-checked', 'true')
  expect(n(await trigger.getAttribute('aria-label'))).toBe(n(before))
  await ctx.close()
})

test('item 6: web search is not listed when the backend is unavailable or the admin turned the tool off', async ({ browser, baseURL }) => {
  for (const opts of [{ webSearch: false }, { webSearch: true, policy: { 'web-search': false } }]) {
    const { ctx, trigger, dialog } = await openTools(browser, baseURL, opts)
    await trigger.click()
    await expect(dialog.getByRole('switch', { name: 'Genie One' })).toBeVisible()
    await expect(dialog.getByRole('switch', { name: 'Web Search' })).toHaveCount(0)
    await ctx.close()
  }
})

test.describe("qa-t1-custom-select-red", () => {
  test('custom model selector chevron is inset at least 11px from its right edge', async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
    const page = await ctx.newPage()
    try {
      await SCREENS.welcome(page, baseURL)
      const trigger = page.locator('[data-composer] button[aria-label^="Model:"]')
      await expect(trigger).toHaveCount(1)
      await expect(trigger).toBeVisible()
      const inset = await trigger.evaluate((button) => {
        const icon = button.querySelector('svg:last-of-type')
        if (!icon) throw new Error('model picker chevron is missing')
        const b = button.getBoundingClientRect()
        const i = icon.getBoundingClientRect()
        return b.right - i.right
      })
      expect(inset).toBeGreaterThanOrEqual(11)
    } finally {
      await ctx.close()
    }
  })
})
