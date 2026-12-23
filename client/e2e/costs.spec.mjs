// Costs page (#/costs, admin only): billed cost from the system tables by
// resource / model / person / tag, the period picker, CSV export, and the
// loading / empty / error / no-access / not-admin states. Every /api/costs*
// request is answered here with page.route (fake data, no warehouse), so the
// shared fixture file and its "no misses" check stay untouched.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { readFileSync } from 'node:fs'
import { routeToolUsage } from './web-search-cost-fixtures.mjs'
import { newVariantContext, contextOptions, FETCH_SHIM, AXE_TAGS, VARIANTS, variantName, SCREENS, loadFixtures } from './lib.mjs'

// The page builds its default "Last 30 days" period from the browser clock
// (costsData.js presetPeriod). Every context here freezes Date at NOW, so the
// literal dates below hold on any wall-clock day, including across a UTC
// midnight mid-run. setFixedTime only pins Date; timers and animations still run.
const NOW = '2026-11-18T12:00:00Z'

const META = {
  breakdowns: ['resource', 'model', 'person', 'tag'],
  tagKeys: ['cost_center', 'ai_prism_app'],
  defaultPeriod: { from: '2026-10-20', to: '2026-11-18' },
  maxDays: 366,
  build: { version: '2.0.0', commit: 'abcdef1234567890' },
  costTag: 'ai-prism-preview',
  lakebase: 'tag',
}

const DATA = {
  resource: [
    { product: 'MODEL_SERVING', resource_id: 'databricks-claude-sonnet-5-5', dbus: 180.5, usd: 12.6 },
    { product: 'SQL', resource_id: 'abc123warehouse', dbus: 6, usd: 4.2 },
    { product: 'APPS', resource_id: 'ai-prism', dbus: 10, usd: 0.7 },
  ],
  model: [
    { endpoint_name: 'databricks-claude-sonnet-5-5', requests: 420, prompt_tokens: 900000, completion_tokens: 100000, total_tokens: 1000000, dbus: 180.5, usd: 12.6 },
    { endpoint_name: 'databricks-gpt-5', requests: 30, prompt_tokens: 2000, completion_tokens: 1000, total_tokens: 3000, dbus: 1, usd: 0.07 },
  ],
  person: [
    { user_email: 'ana@example.com', requests: 300, total_tokens: 700000, dbus: 120, usd: 8.4 },
    { user_email: 'bruno@example.com', requests: 150, total_tokens: 303000, dbus: 61.5, usd: 4.27 },
  ],
  tag: [
    { tag_value: '1234', infra_usd: 4.9, ai_usd: 12.67, dbus: 197.5, usd: 17.57 },
    { tag_value: null, infra_usd: 0, ai_usd: 0.2, dbus: 3, usd: 0.2 },
  ],
}

const sum = (rows, k) => rows.reduce((a, r) => a + (r[k] || 0), 0)

function answer(by, period, rows = DATA[by]) {
  return { by, period, currency: 'USD', tagKey: by === 'tag' ? 'cost_center' : undefined, rows, totals: { usd: sum(rows, 'usd'), dbus: sum(rows, 'dbus') } }
}

/** Routes /api/costs*; `handler(by, url)` may return { status, json, delayMs }. */
async function routeCosts(page, handler = () => null) {
  await routeToolUsage(page) // the web-search tile asks for its own endpoint: an empty ledger here
  const seen = []
  // the people KPIs ask for by=person once per period, whatever the tab: look a request up by breakdown
  seen.last = (by) => seen.filter((u) => u.searchParams.get('by') === by).at(-1)
  await page.route('**/api/costs**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/costs/meta') return route.fulfill({ json: META })
    seen.push(url)
    const by = url.searchParams.get('by')
    const period = { from: url.searchParams.get('from') || META.defaultPeriod.from, to: url.searchParams.get('to') || META.defaultPeriod.to }
    const custom = handler(by, url)
    if (custom?.delayMs) await new Promise((r) => setTimeout(r, custom.delayMs))
    if (custom?.status) return route.fulfill({ status: custom.status, json: custom.json ?? {} })
    return route.fulfill({ json: answer(by, period, custom?.rows) })
  })
  return seen
}

async function open(browser, variant = { theme: 'dark', mobile: false }) {
  const ctx = await newVariantContext(browser, variant)
  await ctx.clock.setFixedTime(NOW)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  return { ctx, page, errors }
}

const seriousOrCritical = (res) =>
  res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id} (${v.nodes.length})`)

test('an admin opens Costs from the account menu and switches resource → model → person → tag', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser)
  const seen = await routeCosts(page)
  await page.goto(`${baseURL}/#/chat`)
  await page.getByTestId('sidebar-account').click()
  await page.getByRole('menuitem', { name: 'Costs', exact: true }).click()
  await expect(page).toHaveURL(/#\/costs$/)
  const main = page.getByRole('main')
  await expect(main.getByRole('heading', { name: 'Costs', level: 1 })).toBeVisible()

  // resource is the first view; the total of the period is shown in USD
  await expect(main.getByRole('tab', { name: 'By resource' })).toHaveAttribute('aria-selected', 'true')
  const table = main.getByRole('table')
  await expect(table.getByRole('cell', { name: 'abc123warehouse' })).toBeVisible()
  await expect(table.getByRole('cell', { name: 'SQL Warehouse' })).toBeVisible()
  await expect(main.getByTestId('costs-total')).toHaveText('$17.50')
  expect(seen.last('resource').searchParams.get('from')).toBe('2026-10-20')

  await main.getByRole('tab', { name: 'By model' }).click()
  await expect(table.getByRole('cell', { name: 'databricks-gpt-5' })).toBeVisible()
  await expect(table.getByRole('columnheader', { name: 'Input tokens' })).toBeVisible()
  expect(seen.last('model')).toBeTruthy()

  await main.getByRole('tab', { name: 'By person' }).click()
  await expect(table.getByRole('cell', { name: 'bruno@example.com' })).toBeVisible()
  await expect(main.getByText('Per-person cost covers AI model calls only', { exact: false })).toBeVisible()

  await main.getByRole('tab', { name: 'By tag' }).click()
  await expect(main.getByRole('combobox', { name: 'Tag' })).toHaveValue('cost_center')
  await expect(table.getByRole('cell', { name: '1234' })).toBeVisible()
  await expect(table.getByRole('cell', { name: '(untagged)' })).toBeVisible()
  expect(seen.last('tag').searchParams.get('tag')).toBe('cost_center')
  await main.getByRole('combobox', { name: 'Tag' }).selectOption('ai_prism_app')
  await expect.poll(() => seen.last('tag').searchParams.get('tag')).toBe('ai_prism_app')

  // the share bars sit above the table (top rows by cost, with their share)
  await expect(main.getByTestId('costs-share')).toBeVisible()
  expect(errors).toEqual([])
  await ctx.close()
})

test('the breakdown table sits in the first viewport at 1440x900, above the web-search tile', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, { theme: 'light', mobile: false })
  await routeCosts(page)
  await page.goto(`${baseURL}/#/costs`, { waitUntil: 'domcontentloaded' })
  const main = page.getByRole('main')
  const table = main.getByRole('tabpanel').getByRole('table').first()
  await expect(table).toBeVisible()
  await expect(table).toBeInViewport()
  const tile = main.getByTestId('web-search-tile')
  await expect(tile).toBeVisible()
  const tableBox = await table.boundingBox()
  const tileBox = await tile.boundingBox()
  expect(tableBox.y).toBeLessThan(tileBox.y)
  await ctx.close()
})

test('KPI cards come from existing data: total, people, per person, DBUs', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeCosts(page)
  await page.goto(`${baseURL}/#/costs`)
  const main = page.getByRole('main')
  await expect(main.getByTestId('costs-total')).toHaveText('$17.50')
  await expect(main.getByTestId('costs-people')).toHaveText('2')
  // (8.40 + 4.27) / 2 people, from the by-person rows
  await expect(main.getByTestId('costs-per-person')).toHaveText(/^\$6\.3[34]$/)
  await expect(main.getByRole('region', { name: 'Total in the period' }).getByText('DBUs', { exact: true })).toBeVisible()
  // people stay put when the tab changes (one by-person request per period)
  await main.getByRole('tab', { name: 'By model' }).click()
  await expect(main.getByTestId('costs-people')).toHaveText('2')
  await ctx.close()
})

test('by-model rows carry the provider mark, from the endpoint name', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeCosts(page)
  await page.goto(`${baseURL}/#/costs`)
  const main = page.getByRole('main')
  await main.getByRole('tab', { name: 'By model' }).click()
  const share = main.getByTestId('costs-share')
  await expect(share.getByText('databricks-claude-sonnet-5-5')).toBeVisible()
  // one mark per row (a Claude and an OpenAI glyph, decorative) in the bars and in the table
  await expect(share.locator('li svg[width="16"]')).toHaveCount(2)
  await expect(main.getByRole('table').locator('tbody tr svg[aria-hidden="true"]')).toHaveCount(2)
  // the first row is 12.6 of 12.67: its share is shown
  await expect(share.locator('li').first()).toContainText('99.4%')
  // other breakdowns carry no mark
  await main.getByRole('tab', { name: 'By person' }).click()
  await expect(main.getByTestId('costs-share').locator('svg[width="16"]')).toHaveCount(0)
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`the primary action (Try again) uses the ink action tokens (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, { theme, mobile: false })
    await routeCosts(page, () => ({ status: 502, json: { code: 'query_failed' } }))
    await page.goto(`${baseURL}/#/costs`)
    const retry = page.getByRole('main').getByRole('alert').getByRole('button', { name: 'Try again' })
    await expect(retry).toBeVisible()
    const colors = await retry.evaluate((button) => {
      const probe = document.createElement('button')
      probe.style.backgroundColor = 'var(--action)'
      probe.style.color = 'var(--on-action)'
      document.body.append(probe)
      const expected = getComputedStyle(probe)
      const actual = getComputedStyle(button)
      const out = { bg: actual.backgroundColor, action: expected.backgroundColor, fg: actual.color, onAction: expected.color }
      probe.remove()
      return out
    })
    expect(colors.bg, JSON.stringify(colors)).toBe(colors.action)
    expect(colors.fg, JSON.stringify(colors)).toBe(colors.onAction)
    await ctx.close()
  })
}

test('the period picker: presets and custom dates drive the query', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const seen = await routeCosts(page)
  await page.goto(`${baseURL}/#/costs`)
  const main = page.getByRole('main')
  await expect(main.getByRole('table')).toBeVisible()
  await expect(main.getByRole('button', { name: 'Last 30 days' })).toHaveAttribute('aria-pressed', 'true')

  await main.getByRole('button', { name: 'Last 7 days' }).click()
  await expect(main.getByRole('button', { name: 'Last 7 days' })).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => {
    const u = seen.at(-1)
    return (Date.parse(u.searchParams.get('to')) - Date.parse(u.searchParams.get('from'))) / 86400000
  }).toBe(6)

  await main.getByLabel('From', { exact: true }).fill('2026-09-01')
  await main.getByLabel('To', { exact: true }).fill('2026-09-30')
  await expect.poll(() => `${seen.at(-1).searchParams.get('from')}..${seen.at(-1).searchParams.get('to')}`).toBe('2026-09-01..2026-09-30')
  await expect(main.getByRole('button', { name: 'Last 7 days' })).toHaveAttribute('aria-pressed', 'false')

  // an inverted range is refused on the client, with a message, and no request
  const before = seen.length
  await main.getByLabel('From', { exact: true }).fill('2026-10-15')
  await expect(main.getByText('Choose a valid period', { exact: false })).toBeVisible()
  expect(seen.length).toBe(before)
  await ctx.close()
})

test('CSV export downloads the rows on screen for the selected breakdown and period', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeCosts(page)
  await page.goto(`${baseURL}/#/costs`)
  const main = page.getByRole('main')
  await main.getByRole('tab', { name: 'By person' }).click()
  await expect(main.getByRole('cell', { name: 'ana@example.com' })).toBeVisible()
  const [download] = await Promise.all([page.waitForEvent('download'), main.getByRole('button', { name: 'Export CSV' }).click()])
  expect(download.suggestedFilename()).toBe('ai-prism-costs-person-2026-10-20_2026-11-18.csv')
  const csv = readFileSync(await download.path(), 'utf8')
  expect(csv.split('\r\n')[0]).toBe('user_email,requests,total_tokens,dbus,usd')
  expect(csv).toContain('ana@example.com,300,700000,120,8.4')
  await ctx.close()
})

test('loading shows a skeleton, then the data', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeCosts(page, () => ({ delayMs: 1500, rows: DATA.resource }))
  await page.goto(`${baseURL}/#/costs`)
  const main = page.getByRole('main')
  await expect(main.getByRole('status').filter({ hasText: 'Loading costs' })).toBeVisible()
  await expect(main.getByRole('table')).toHaveCount(0)
  await expect(main.getByRole('table')).toBeVisible({ timeout: 10_000 })
  await expect(main.getByRole('status').filter({ hasText: 'Loading costs' })).toHaveCount(0)
  await ctx.close()
})

test('empty period: a friendly empty state, no table, export disabled', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeCosts(page, () => ({ rows: [] }))
  await page.goto(`${baseURL}/#/costs`)
  const main = page.getByRole('main')
  await expect(main.getByText('No billed usage in this period')).toBeVisible()
  await expect(main.getByRole('table')).toHaveCount(0)
  await expect(main.getByRole('button', { name: 'Export CSV' })).toBeDisabled()
  await ctx.close()
})

test('a failing warehouse shows an error with Try again, which recovers', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  let fail = true
  await routeCosts(page, () => (fail ? { status: 502, json: { code: 'query_failed' } } : null))
  await page.goto(`${baseURL}/#/costs`)
  const main = page.getByRole('main')
  const alert = main.getByRole('alert').filter({ hasText: "Couldn't load costs" })
  await expect(alert).toBeVisible()
  fail = false
  await alert.getByRole('button', { name: 'Try again' }).click()
  await expect(main.getByRole('table')).toBeVisible()
  await expect(alert).toHaveCount(0)
  await ctx.close()
})

test('no SELECT on the system tables: a friendly no-access state, not an error', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeCosts(page, () => ({ status: 403, json: { code: 'no_access' } }))
  await page.goto(`${baseURL}/#/costs`)
  const main = page.getByRole('main')
  await expect(main.getByRole('heading', { name: 'No access to the billing system tables' })).toBeVisible()
  await expect(main.getByText('system.billing', { exact: false })).toBeVisible()
  await expect(main.getByRole('alert')).toHaveCount(0)
  await ctx.close()
})

test('a non-admin sees no Costs link, and #/costs says admins only', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: 'user@example.com', isAdmin: false, isOwner: false } }))
  await page.route('**/api/costs**', (r) => r.fulfill({ status: 403, json: { error: 'admin_required', code: 'admin_required' } }))
  await page.goto(`${baseURL}/#/chat`)
  await expect(page.locator('textarea').first()).toBeVisible()
  await page.getByTestId('sidebar-account').click()
  await expect(page.getByRole('menuitem', { name: 'Settings', exact: true })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Costs', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Costs', exact: true })).toHaveCount(0)
  await page.goto(`${baseURL}/#/costs`)
  await expect(page.getByRole('main').getByRole('heading', { name: 'Admins only' })).toBeVisible()
  await expect(page.getByRole('main').getByRole('table')).toHaveCount(0)
  await ctx.close()
})

test('pt-BR: Portuguese copy and dd/mm/yyyy period, no off-by-one west of UTC', async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ ...contextOptions({ theme: 'light' }), locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' })
  await ctx.addInitScript(FETCH_SHIM)
  await ctx.clock.setFixedTime(NOW)
  const page = await ctx.newPage()
  await routeCosts(page)
  await page.goto(`${baseURL}/#/costs`)
  const main = page.getByRole('main')
  await expect(main.getByRole('heading', { name: 'Custos', level: 1 })).toBeVisible()
  await expect(main.getByTestId('costs-period')).toHaveText('20/10/2026 – 18/11/2026')
  await expect(main.getByTestId('costs-total')).toHaveText(/US\$\s17,50/)
  await ctx.close()
})

for (const v of VARIANTS) {
  test(`costs page: no serious/critical axe finding (${variantName(v)})`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, v)
    await routeCosts(page)
    await page.goto(`${baseURL}/#/costs`)
    const main = page.getByRole('main')
    await expect(main.getByRole('table')).toBeVisible()
    await page.waitForTimeout(600) // chart entry animation
    const res = await new AxeBuilder({ page }).include('main').withTags(AXE_TAGS).analyze()
    expect(seriousOrCritical(res)).toEqual([])
    // no horizontal overflow of the page at 390 px
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)
    await ctx.close()
  })
}

test('footer shows the running build and the cost tag; the AI estimate and the untagged-Lakebase caveat are stated', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeCosts(page)
  await page.goto(`${baseURL}/#/costs`, { waitUntil: 'domcontentloaded' })
  const main = page.getByRole('main')
  const footer = main.getByTestId('costs-footer')
  await expect(footer).toContainText('2.0.0 · abcdef1')
  await expect(footer).toContainText('ai-prism-preview')
  await expect(main.getByText('The AI part is an estimate at list price', { exact: false })).toBeVisible()
  await expect(main.getByText('untagged Lakebase is excluded', { exact: false })).toBeVisible()
  if (process.env.P7_SHOT) {
    await footer.scrollIntoViewIfNeeded()
    await page.screenshot({ path: process.env.P7_SHOT, fullPage: false })
  }
  await ctx.close()
})

test('the untagged-Lakebase caveat is hidden only when Lakebase is identified (project or instance)', async ({ browser, baseURL }) => {
  for (const [lakebase, shown] of [['tag', true], ['project', false], ['instance', false]]) {
    const { ctx, page } = await open(browser)
    await routeCosts(page)
    await page.route('**/api/costs/meta', (route) => route.fulfill({ json: { ...META, lakebase } }))
    await page.goto(`${baseURL}/#/costs`, { waitUntil: 'domcontentloaded' })
    const main = page.getByRole('main')
    await expect(main.getByTestId('costs-footer')).toBeVisible()
    await expect(main.getByText('untagged Lakebase is excluded', { exact: false })).toHaveCount(shown ? 1 : 0)
    await ctx.close()
  }
})

test('without a workspace id the page says infrastructure is not shown (fail closed)', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeCosts(page)
  await page.route('**/api/costs/meta', (route) => route.fulfill({ json: { ...META, infraAvailable: false } }))
  await page.goto(`${baseURL}/#/costs`, { waitUntil: 'domcontentloaded' })
  const main = page.getByRole('main')
  await expect(main.getByTestId('costs-infra-unavailable')).toContainText('Infrastructure cost is not shown')
  await ctx.close()
  const ok = await open(browser)
  await routeCosts(ok.page)
  await ok.page.goto(`${baseURL}/#/costs`, { waitUntil: 'domcontentloaded' })
  await expect(ok.page.getByTestId('costs-footer')).toBeVisible()
  await expect(ok.page.getByTestId('costs-infra-unavailable')).toHaveCount(0)
  await ok.ctx.close()
})

// w1-cost-audit: the tab says its figures are billed cost from the system tables, which arrive late, and why the
// sidebar estimate is expected to be higher
for (const [locale, label, tip, shot] of [
  ['en', 'Billed (system tables, delayed)', 'about an hour after it happens', 'light'],
  ['pt-BR', 'Faturado (system tables, com atraso)', 'cerca de uma hora depois', 'light'],
  ['es', 'Facturado (system tables, con retraso)', 'cerca de una hora después', 'light'],
]) {
  test(`the Costs tab is labelled billed and delayed, with a tooltip on why (${locale})`, async ({ browser, baseURL }) => {
    const ctx = await browser.newContext({ ...contextOptions({ theme: shot }), locale })
    await ctx.addInitScript(FETCH_SHIM)
    await ctx.clock.setFixedTime(NOW)
    const page = await ctx.newPage()
    await routeCosts(page)
    await page.goto(`${baseURL}/#/costs`)
    const main = page.getByRole('main')
    const badge = main.getByTestId('costs-billed-label')
    await expect(badge).toHaveText(label)
    await expect(badge).toHaveAttribute('title', new RegExp(tip))
    await ctx.close()
  })
}

test.describe("qa-p1-cost-kind-red", () => {
  const { ids } = loadFixtures()
  const SUMMARY = {
    month: { usd: 0.75, resetsAt: '2026-12-01T00:00:00.000Z', timezone: 'UTC', estimated: false, unpriced: true },
    session: {
      id: '25',
      usd: 0.37,
      estimated: false,
      unpriced: true,
      byKind: {
        chat: { calls: 3, usd: 0.2 },
        image: { calls: 2, usd: 0.17 },
      },
    },
  }

  async function openCostScreen(browser, baseURL) {
    const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
    const page = await ctx.newPage()
    await page.route(/\/api\/usage\/summary\?sessionId=25(?:&|$)/, async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SUMMARY) })
    })
    await SCREENS['chat-rich'](page, baseURL, ids)
    const box = page.getByRole('textbox', { name: 'Message' })
    await box.fill('/cost')
    await box.press('Enter')
    return { ctx, page }
  }

  test('QA regression probe: /cost exposes the current chat usage by kind', async ({ browser, baseURL }) => {
    const { ctx, page } = await openCostScreen(browser, baseURL)
    try {
      await expect(page.getByText(/Answers\s·\s3×/)).toBeVisible()
      // the overhead (images among it) is one line that opens into its parts
      await page.getByTestId('meter-session-overhead').getByRole('button').click()
      await expect(page.getByText(/Images\s·\s2×/)).toBeVisible()
    } finally {
      await ctx.close()
    }
  })

  test('QA regression probe: /cost warns when some usage has no configured price', async ({ browser, baseURL }) => {
    const { ctx, page } = await openCostScreen(browser, baseURL)
    try {
      await expect(page.getByText('A model you used has no price configured and is not included in the total.', { exact: true })).toBeVisible()
    } finally {
      await ctx.close()
    }
  })
})

test.describe("qa-p1-r2-race", () => {
  const { ids } = loadFixtures()
  const SUMMARY = { month: { usd: 0.75 }, session: { id: '25', usd: 0.37, byKind: { chat: { calls: 3, usd: 0.2 } } } }

  test('/cost stays closed when its pending response belongs to the previous conversation', async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
    const page = await ctx.newPage()
    let release
    let requestStarted
    const started = new Promise((resolve) => { requestStarted = resolve })
    const gate = new Promise((resolve) => { release = resolve })
    await page.route(/\/api\/usage\/summary\?sessionId=25(?:&|$)/, async (route) => {
      requestStarted()
      await gate
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SUMMARY) })
    })
    try {
      await SCREENS['chat-rich'](page, baseURL, ids)
      const box = page.getByRole('textbox', { name: 'Message' })
      await box.fill('/cost')
      await box.press('Enter')
      await started
      const response = page.waitForResponse(/\/api\/usage\/summary\?sessionId=25(?:&|$)/)
      await page.evaluate((id) => { window.location.hash = `#/chat/${id}` }, ids.s2)
      await expect(page.locator('main h1')).toHaveText('Fix flaky pytest in ingestion job')
      release()
      await response
      await expect(page.getByRole('dialog', { name: 'Spent this month' })).toHaveCount(0)
    } finally {
      release()
      await ctx.close()
    }
  })
})
