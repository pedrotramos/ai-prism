// Observability page (#/observability, admin only; item 28, O3): the shell and its tabs, Activity and Audit. Every /api/admin/observability*
// and /api/admin/audit request is answered here with page.route (fake data, no database), so the shared fixture file stays untouched.
// Metadata only (D6): the fixtures carry no title, message or artifact content, and the page must never ask for any.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { routeToolUsage } from './web-search-cost-fixtures.mjs'
import { newVariantContext, AXE_TAGS } from './lib.mjs'

// presets end "today": the clock is frozen, so the literal dates below hold on any day
const NOW = '2026-11-18T12:00:00Z'
const SHOTS = process.env.OBS_SHOTS_DIR || ''

const META = { tabs: { activity: true, shares: true, agentApprovals: true, audit: true, schedules: false }, maxPeriodDays: 90, pendingAgentRequests: null }

const totals = (o = {}) => ({
  activeUsers: 3, chatsCreated: 12, chatsActive: 20, turns: 140, artifactsCreated: 6, artifactEdits: 9, images: 2,
  toolCalls: 55, toolErrors: 4, modelCalls: 150, promptTokens: 120000, completionTokens: 30000, costUsd: 4.2, unpricedCalls: 3, ...o,
})
const brk = (rows) => rows.map(([key, calls, errors, costUsd, users]) => ({ key, calls, errors, costUsd, users }))
function days(from, n) {
  const out = []
  const start = Date.parse(`${from}T00:00:00Z`)
  for (let i = 0; i < n; i++) out.push({ day: new Date(start + i * 86_400_000).toISOString().slice(0, 10), ...totals({ turns: (i * 7) % 23, costUsd: 0.1 * (i % 5) }) })
  return out
}
function activity(url, over = {}) {
  const from = url.searchParams.get('from')
  const to = url.searchParams.get('to')
  const user = url.searchParams.get('user')
  const n = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1
  return {
    period: { from, to },
    user,
    totals: totals(),
    byDay: days(from, n),
    byUser: user
      ? []
      : [
          { userEmail: 'ana@example.com', lastActiveAt: '2026-11-18T09:30:00Z', ...totals({ turns: 90, costUsd: 3.1 }) },
          { userEmail: 'bruno@example.com', lastActiveAt: '2026-11-17T18:00:00Z', ...totals({ turns: 50, costUsd: 1.1 }) },
        ],
    breakdowns: {
      kind: brk([['chat', 140, 0, 3.9, 3], ['image', 2, 0, 0.3, 1], ['(other)', 1, 0, null, 1]]),
      model: brk([['databricks-claude-sonnet-5-5', 120, 2, 3.8, 3], ['databricks-gpt-5', 30, 0, 0.4, 2]]),
      tool: brk([['web_search', 40, 3, null, 2], ['run_sql', 15, 1, null, 1]]),
      artifactKind: brk([['deck', 4, 0, null, 2], ['document', 2, 0, null, 1]]),
    },
    notes: ['artifacts_since_versioning', 'retention_trims_chats'],
    generatedAt: '2026-11-18T12:00:00Z',
    cached: false,
    ...over,
  }
}

const AUDIT_P1 = {
  items: [
    { id: '30', at: '2026-11-18T10:00:00Z', actorHash: 'h2:3f9a1c0b77de5566', actorLabel: 'ana@example.com', action: 'share.revoke', target: 'h2:aaaa11112222', details: { by: 'admin', reason: 'left the company' } },
    { id: '29', at: '2026-11-18T09:00:00Z', actorHash: 'h2:a1b2c3d4e5f60708', action: 'settings.update', target: null, details: {} },
  ],
  nextCursor: 'cur-2',
}
const AUDIT_P2 = { items: [{ id: '28', at: '2026-11-17T08:00:00Z', actorHash: 'h2:a1b2c3d4e5f60708', action: 'admins.add', target: 'h2:bbbb33334444', details: {} }], nextCursor: null }

/** Routes the observability API; `h` may override: { meta, activity(url), audit(url) } returning { status, json, delayMs } or null. */
async function routeObs(page, h = {}) {
  await routeToolUsage(page)
  const seen = { activity: [], audit: [], meta: 0 }
  await page.route('**/api/admin/observability/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/meta')) {
      seen.meta++
      const c = h.meta?.()
      if (c?.status) return route.fulfill({ status: c.status, json: c.json ?? { error: 'admin_required', code: 'admin_required' } })
      return route.fulfill({ json: c?.json ?? META })
    }
    seen.activity.push(url)
    const c = h.activity?.(url)
    if (c?.delayMs) await new Promise((r) => setTimeout(r, c.delayMs))
    if (c?.status) return route.fulfill({ status: c.status, json: c.json ?? {} })
    return route.fulfill({ json: c?.json ?? activity(url) })
  })
  await page.route('**/api/admin/audit**', async (route) => {
    const url = new URL(route.request().url())
    seen.audit.push(url)
    const c = h.audit?.(url)
    if (c?.status) return route.fulfill({ status: c.status, json: c.json ?? {} })
    if (c?.json) return route.fulfill({ json: c.json })
    return route.fulfill({ json: url.searchParams.get('cursor') ? AUDIT_P2 : AUDIT_P1 })
  })
  return seen
}

async function open(browser, variant = { theme: 'light', mobile: false }, { tabs } = {}) {
  const ctx = await newVariantContext(browser, variant)
  await ctx.clock.setFixedTime(NOW)
  if (tabs) await ctx.addInitScript((t) => { globalThis.__AI_PRISM_OBS_TABS__ = t }, tabs)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  return { ctx, page, errors }
}

const seriousOrCritical = (res) => res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id} (${v.nodes.length})`)

test('an admin opens Observability from the sidebar: tabs come from meta and the build flag, schedules stays hidden', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser)
  await routeObs(page, { meta: () => ({ json: { ...META, tabs: { ...META.tabs, schedules: true } } }) }) // even a server that says true
  await page.goto(`${baseURL}/#/chat`)
  await page.getByRole('button', { name: 'Observability', exact: true }).click()
  await expect(page).toHaveURL(/#\/observability(\/activity)?$/)
  const main = page.getByRole('main')
  await expect(main.getByRole('heading', { name: 'Observability', level: 1 })).toBeVisible()
  const tabs = main.getByRole('tablist', { name: 'Observability sections' })
  await expect(tabs.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true')
  await expect(tabs.getByRole('tab', { name: 'Audit' })).toBeVisible()
  await expect(tabs.getByRole('tab', { name: /Schedules/ })).toHaveCount(0)
  expect(errors).toEqual([])
  await ctx.close()
})

test('the tabs are keyboard-navigable: arrows, Home and End move focus and selection, and the hash follows', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeObs(page)
  await page.goto(`${baseURL}/#/observability`)
  const tabs = page.getByRole('tablist', { name: 'Observability sections' })
  const activity = tabs.getByRole('tab', { name: 'Activity' })
  await activity.focus()
  await page.keyboard.press('End')
  await expect(tabs.getByRole('tab', { name: 'Audit' })).toBeFocused()
  await expect(tabs.getByRole('tab', { name: 'Audit' })).toHaveAttribute('aria-selected', 'true')
  await expect(page).toHaveURL(/#\/observability\/audit$/)
  await expect(page.getByRole('tabpanel')).toBeVisible()
  await page.keyboard.press('Home')
  await expect(activity).toBeFocused()
  await expect(page).toHaveURL(/#\/observability\/activity$/)
  // roving tabindex: only the selected tab is in the tab order
  await expect(tabs.getByRole('tab', { name: 'Audit' })).toHaveAttribute('tabindex', '-1')
  await ctx.close()
})

test('#/observability/schedules falls back to activity; the e2e override reveals an empty planned-feature panel', async ({ browser, baseURL }) => {
  const a = await open(browser)
  const seen = await routeObs(a.page)
  await a.page.goto(`${baseURL}/#/observability/schedules`)
  await expect(a.page.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true')
  await expect(a.page).toHaveURL(/#\/observability\/activity$/)
  await expect(a.page.getByRole('tab', { name: /Schedules/ })).toHaveCount(0)
  expect(seen.activity.length).toBeGreaterThan(0)
  await a.ctx.close()

  const b = await open(browser, { theme: 'light', mobile: false }, { tabs: ['schedules'] })
  await routeObs(b.page)
  await b.page.goto(`${baseURL}/#/observability/schedules`)
  const tab = b.page.getByRole('tab', { name: 'Schedules' })
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await expect(b.page.getByRole('tabpanel')).toContainText('planned for a later release')
  await b.ctx.close()
})

test('a non-admin has no sidebar entry and the deep link says "admins only" (no data request beyond meta)', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: 'user@example.com', isAdmin: false, isOwner: false } }))
  const seen = await routeObs(page, { meta: () => ({ status: 403 }) })
  await page.goto(`${baseURL}/#/chat`)
  await expect(page.locator('#app-sidebar')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Observability', exact: true })).toHaveCount(0)
  await page.goto(`${baseURL}/#/observability`)
  await expect(page.getByRole('main').getByText('Observability is for administrators only', { exact: false })).toBeVisible()
  await expect(page.getByRole('tablist')).toHaveCount(0)
  expect(seen.activity).toHaveLength(0)
  expect(seen.audit).toHaveLength(0)
  await ctx.close()
})

test('Activity: totals tiles, a day bar chart, users table, the four breakdowns and the notes (metadata only)', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser)
  const seen = await routeObs(page)
  await page.goto(`${baseURL}/#/observability/activity`)
  const main = page.getByRole('main')
  // default period: the last 30 days, ending today (UTC)
  await expect(main.getByRole('button', { name: 'Last 30 days' })).toHaveAttribute('aria-pressed', 'true')
  expect(seen.activity.at(-1).searchParams.get('from')).toBe('2026-10-20')
  expect(seen.activity.at(-1).searchParams.get('to')).toBe('2026-11-18')
  const tiles = main.getByRole('region', { name: 'Totals' })
  await expect(tiles.getByTestId('obs-total-activeUsers')).toHaveText('3')
  await expect(tiles.getByTestId('obs-total-turns')).toHaveText('140')
  await expect(tiles.getByTestId('obs-total-toolErrors')).toHaveText('4')
  await expect(tiles.getByTestId('obs-total-costUsd')).toHaveText('$4.20')
  await expect(tiles.getByTestId('obs-total-unpricedCalls')).toHaveText('3')
  // the chart is the app's chart block, a bar chart with one point per day
  const chart = main.getByTestId('obs-day-chart')
  await expect(chart.locator('[data-chart-type="bar"]')).toBeVisible()
  // users
  const users = main.getByRole('table', { name: 'Users' })
  await expect(users.getByRole('row', { name: /ana@example.com/ })).toContainText('$3.10')
  await expect(users.getByRole('row', { name: /bruno@example.com/ })).toBeVisible()
  // the four breakdowns
  for (const [dim, key] of [['kind', 'chat'], ['model', 'databricks-gpt-5'], ['tool', 'web_search'], ['artifactKind', 'Deck']]) {
    await expect(main.getByTestId(`obs-breakdown-${dim}`).getByRole('cell', { name: key })).toBeVisible()
  }
  await expect(main.getByTestId('obs-breakdown-kind').getByRole('cell', { name: 'Other' })).toBeVisible()
  // notes
  const notes = main.getByTestId('obs-notes')
  await expect(notes).toContainText('Artifacts are counted from the day versioning was introduced')
  await expect(notes).toContainText('Retention')
  expect(errors).toEqual([])
  await ctx.close()
})

test('Activity: the 7 / 90-day presets and a custom range ask for that period', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const seen = await routeObs(page)
  await page.goto(`${baseURL}/#/observability/activity`)
  const main = page.getByRole('main')
  await main.getByRole('button', { name: 'Last 7 days' }).click()
  await expect.poll(() => seen.activity.at(-1).searchParams.get('from')).toBe('2026-11-12')
  await main.getByRole('button', { name: 'Last 90 days' }).click()
  await expect.poll(() => seen.activity.at(-1).searchParams.get('from')).toBe('2026-08-21')
  await expect(main.getByRole('button', { name: 'Last 90 days' })).toHaveAttribute('aria-pressed', 'true')
  // a range over 90 days is refused on the page, with no request
  const before = seen.activity.length
  await main.getByLabel('From').fill('2026-06-01')
  await expect(main.getByRole('status').filter({ hasText: 'at most 90 days' })).toBeVisible()
  expect(seen.activity.length).toBe(before)
  await ctx.close()
})

test('Activity: a user drill-down asks for that user, says it is audited, and goes back', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const seen = await routeObs(page)
  await page.goto(`${baseURL}/#/observability/activity`)
  const main = page.getByRole('main')
  await main.getByRole('button', { name: 'View activity of ana@example.com' }).click()
  await expect.poll(() => seen.activity.at(-1).searchParams.get('user')).toBe('ana@example.com')
  const banner = main.getByTestId('obs-drilldown')
  await expect(banner).toContainText('ana@example.com')
  await expect(banner).toContainText('recorded in the audit log')
  await expect(main.getByRole('table', { name: 'Users' })).toHaveCount(0)
  await banner.getByRole('button', { name: 'All users' }).click()
  await expect(main.getByTestId('obs-drilldown')).toHaveCount(0)
  await expect(main.getByRole('table', { name: 'Users' })).toBeVisible()
  expect(seen.activity.at(-1).searchParams.get('user')).toBeNull()
  await ctx.close()
})

test('Activity: loading, empty, timeout and error states, and Try again', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  let mode = 'slow'
  await routeObs(page, {
    activity: (url) => {
      if (mode === 'slow') return { delayMs: 800 }
      if (mode === 'empty') return { json: activity(url, { totals: totals({ activeUsers: 0, chatsCreated: 0, chatsActive: 0, turns: 0, artifactsCreated: 0, artifactEdits: 0, images: 0, modelCalls: 0, toolCalls: 0, toolErrors: 0, costUsd: 0, unpricedCalls: 0 }), byUser: [], notes: [], breakdowns: { kind: [], model: [], tool: [], artifactKind: [] } }) }
      if (mode === 'timeout') return { status: 503, json: { error: 'activity_timeout', code: 'activity_timeout' } }
      if (mode === 'error') return { status: 500, json: { error: 'internal_error', code: 'internal_error' } }
      return null
    },
  })
  await page.goto(`${baseURL}/#/observability/activity`)
  const main = page.getByRole('main')
  await expect(main.getByRole('status').filter({ hasText: 'Loading activity' })).toBeVisible()
  await expect(main.getByTestId('obs-total-turns')).toBeVisible()

  mode = 'empty'
  await main.getByRole('button', { name: 'Last 7 days' }).click()
  await expect(main.getByText('No activity in this period')).toBeVisible()

  mode = 'timeout'
  await main.getByRole('button', { name: 'Last 90 days' }).click()
  await expect(main.getByRole('alert')).toContainText('took too long')

  mode = 'error'
  await main.getByRole('button', { name: 'Last 30 days' }).click()
  await expect(main.getByRole('alert')).toContainText('Could not load')
  mode = 'ok'
  await main.getByRole('alert').getByRole('button', { name: 'Try again' }).click()
  await expect(main.getByTestId('obs-total-turns')).toHaveText('140')
  await ctx.close()
})

test('Audit: rows with the actor label or hash, filters, and keyset paging', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser)
  const seen = await routeObs(page)
  await page.goto(`${baseURL}/#/observability/audit`)
  const main = page.getByRole('main')
  await expect(page.getByRole('tab', { name: 'Audit' })).toHaveAttribute('aria-selected', 'true')
  const table = main.getByRole('table', { name: 'Audit trail' })
  const first = table.getByRole('row', { name: /share\.revoke/ })
  // a current admin shows as an e-mail, the hash stays reachable; anyone else is a shortened hash
  await expect(first).toContainText('ana@example.com')
  await expect(first.locator('[title="h2:3f9a1c0b77de5566"]')).toHaveCount(1)
  const second = table.getByRole('row', { name: /settings\.update/ })
  await expect(second).toContainText('h2:a1b2c3d4e5f6…')
  await expect(second).not.toContainText('@')
  // the reason is shown as text
  await expect(first).toContainText('left the company')
  expect(seen.audit[0].searchParams.get('limit')).toBe('25')

  // paging: the cursor of the last page, appended
  await main.getByRole('button', { name: 'Load more' }).click()
  await expect(table.getByRole('row', { name: /admins\.add/ })).toBeVisible()
  expect(seen.audit.at(-1).searchParams.get('cursor')).toBe('cur-2')
  await expect(main.getByRole('button', { name: 'Load more' })).toHaveCount(0)

  // filters restart the list
  await main.getByLabel('Action starts with').fill('share.')
  await main.getByLabel('Actor hash').fill('h2:3f9a1c0b77de5566')
  await main.getByRole('button', { name: 'Apply filters' }).click()
  await expect.poll(() => seen.audit.at(-1).searchParams.get('action')).toBe('share.')
  expect(seen.audit.at(-1).searchParams.get('actor')).toBe('h2:3f9a1c0b77de5566')
  expect(seen.audit.at(-1).searchParams.get('cursor')).toBeNull()

  // an invalid prefix is refused on the page, with no request
  const before = seen.audit.length
  await main.getByLabel('Action starts with').fill('Share Now')
  await main.getByRole('button', { name: 'Apply filters' }).click()
  await expect(main.getByRole('status').filter({ hasText: 'lowercase letters' })).toBeVisible()
  expect(seen.audit.length).toBe(before)
  expect(errors).toEqual([])
  await ctx.close()
})

test('Audit: empty and error states', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  let mode = 'empty'
  await routeObs(page, { audit: () => (mode === 'empty' ? { json: { items: [], nextCursor: null } } : mode === 'error' ? { status: 500, json: { error: 'internal_error' } } : null) })
  await page.goto(`${baseURL}/#/observability/audit`)
  const main = page.getByRole('main')
  await expect(main.getByText('No audit entries match')).toBeVisible()
  mode = 'error'
  await main.getByRole('button', { name: 'Apply filters' }).click()
  await expect(main.getByRole('alert')).toContainText('Could not load')
  mode = 'ok'
  await main.getByRole('alert').getByRole('button', { name: 'Try again' }).click()
  await expect(main.getByRole('table', { name: 'Audit trail' })).toBeVisible()
  await ctx.close()
})

test('the page is in Portuguese and Spanish too (no English left in the shell)', async ({ browser, baseURL }) => {
  for (const [locale, heading, tab] of [['pt-BR', 'Observabilidade', 'Atividade'], ['es-ES', 'Observabilidad', 'Actividad']]) {
    const ctx = await browser.newContext({ locale, timezoneId: 'UTC', viewport: { width: 1440, height: 900 } })
    await ctx.clock.setFixedTime(NOW)
    const page = await ctx.newPage()
    await routeObs(page)
    await page.goto(`${baseURL}/#/observability`)
    await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toHaveText(heading)
    await expect(page.getByRole('tab', { name: tab })).toBeVisible()
    await expect(page.getByRole('main')).not.toContainText(/Last 30 days|Audit trail|Load more/)
    await ctx.close()
  }
})

for (const theme of ['light', 'dark']) {
  for (const tab of ['activity', 'audit']) {
    test(`a11y and screenshot: ${tab} (${theme})`, async ({ browser, baseURL }) => {
      const { ctx, page } = await open(browser, { theme, mobile: false })
      if (SHOTS) await page.setViewportSize({ width: 1440, height: 2000 }) // the page scrolls inside <main>: a tall viewport shows all of it
      await routeObs(page)
      await page.goto(`${baseURL}/#/observability/${tab}`)
      const main = page.getByRole('main')
      await expect(tab === 'activity' ? main.getByTestId('obs-total-turns') : main.getByRole('table', { name: 'Audit trail' })).toBeVisible()
      if (tab === 'activity') await expect(main.getByTestId('obs-day-chart').locator('[data-chart-type="bar"]')).toBeVisible()
      await page.waitForTimeout(500) // chart animation
      const res = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
      expect(seriousOrCritical(res)).toEqual([])
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true })
        await page.screenshot({ path: `${SHOTS}/${tab}-${theme}.png`, fullPage: true })
      }
      await ctx.close()
    })
  }
}
