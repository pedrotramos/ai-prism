// Observability page (#/observability, admin only; item 28, O3): the shell and its tabs, Activity and Audit. Every /api/admin/observability*
// and /api/admin/audit request is answered here with page.route (fake data, no database), so the shared fixture file stays untouched.
// Metadata only (D6): the fixtures carry no title, message or artifact content, and the page must never ask for any.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { routeToolUsage } from './web-search-cost-fixtures.mjs'
import { newVariantContext, AXE_TAGS, clickSettings } from './lib.mjs'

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

test('an admin opens Observability from the account menu: tabs come from meta and the build flag, schedules stays hidden', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser)
  await routeObs(page, { meta: () => ({ json: { ...META, tabs: { ...META.tabs, schedules: true } } }) }) // even a server that says true
  await page.goto(`${baseURL}/#/chat`)
  await page.getByTestId('sidebar-account').click()
  await page.getByRole('menuitem', { name: 'Observability', exact: true }).click()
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

test('a non-admin has no account menu entry and the deep link says "admins only" (no data request beyond meta)', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: 'user@example.com', isAdmin: false, isOwner: false } }))
  const seen = await routeObs(page, { meta: () => ({ status: 403 }) })
  await page.goto(`${baseURL}/#/chat`)
  await expect(page.locator('#app-sidebar')).toBeVisible()
  await page.getByTestId('sidebar-account').click()
  await expect(page.getByRole('menuitem', { name: 'Settings', exact: true })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Observability', exact: true })).toHaveCount(0)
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
  expect(seen.audit[0].searchParams.get('limit')).toBe('50')

  // paging (50 per page): Next opens the page of the cursor the first one returned and REPLACES the rows; Previous goes back
  const pager = main.getByTestId('audit-pager')
  await expect(pager.getByTestId('audit-pager-status')).toHaveText('Page 1')
  await expect(pager.getByRole('button', { name: 'Previous page' })).toBeDisabled()
  await pager.getByRole('button', { name: 'Next page' }).click()
  await expect(table.getByRole('row', { name: /admins\.add/ })).toBeVisible()
  await expect(table.getByRole('row', { name: /share\.revoke/ })).toHaveCount(0)
  expect(seen.audit.at(-1).searchParams.get('cursor')).toBe('cur-2')
  await expect(pager.getByTestId('audit-pager-status')).toHaveText('Page 2')
  await expect(pager.getByRole('button', { name: 'Next page' })).toBeDisabled()
  await pager.getByRole('button', { name: 'Previous page' }).click()
  await expect(table.getByRole('row', { name: /share\.revoke/ })).toBeVisible()
  await expect(pager.getByTestId('audit-pager-status')).toHaveText('Page 1')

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

// ---- Shares tab (O4) ---------------------------------------------------------------------------------------------------------------
const ADMIN_EMAIL = 'admin@example.com'
const user = (principal, access, role = 'view') => ({ kind: 'user', principal, role, access })
const SHARES = () => [
  { id: '41', mode: 'snapshot', kind: 'chat', artifactKind: null, artifactId: null, createdBy: 'ana.lima@example.com', createdAt: '2026-11-15T10:00:00Z', expiresAt: '2026-12-20T10:00:00Z', revokedAt: null, status: 'active',
    recipients: [user('bruno@example.com', 'chat_snapshot'), user('carla@example.com', 'chat_snapshot'), { kind: 'group', principal: 'finance', role: 'view', access: 'chat_snapshot' }, user('dani@example.com', 'chat_snapshot'), user('edu@example.com', 'chat_snapshot')], recipientsTotal: 5,
    versionNos: null, lastViewedAt: '2026-11-17T00:00:00Z', recipientsCount: 5 },
  { id: '42', mode: 'snapshot', kind: 'artifact', artifactKind: 'deck', artifactId: '9', createdBy: 'bob@example.com', createdAt: '2026-11-16T10:00:00Z', expiresAt: null, revokedAt: null, status: 'active',
    recipients: [user('ana.lima@example.com', 'versions')], recipientsTotal: 1, versionNos: [7, 3], lastViewedAt: null, recipientsCount: 1 },
  { id: '43', mode: 'live', kind: 'chat', artifactKind: null, artifactId: null, createdBy: ADMIN_EMAIL, createdAt: '2026-11-17T10:00:00Z', expiresAt: null, revokedAt: null, status: 'active',
    recipients: [user('bob@example.com', 'chat_live_edit', 'edit')], recipientsTotal: 1, versionNos: null, lastViewedAt: '2026-11-18T00:00:00Z', recipientsCount: 1 },
  { id: '30', mode: 'snapshot', kind: 'artifact', artifactKind: 'document', artifactId: '2', createdBy: 'bob@example.com', createdAt: '2026-10-01T10:00:00Z', expiresAt: '2026-10-10T10:00:00Z', revokedAt: null, status: 'expired',
    recipients: [], recipientsTotal: 0, versionNos: null, lastViewedAt: null, recipientsCount: 0 },
  { id: '20', mode: 'snapshot', kind: 'chat', artifactKind: null, artifactId: null, createdBy: 'ana.lima@example.com', createdAt: '2026-09-01T10:00:00Z', expiresAt: null, revokedAt: '2026-09-05T10:00:00Z', status: 'revoked',
    recipients: [user('bruno@example.com', 'chat_snapshot')], recipientsTotal: 1, versionNos: null, lastViewedAt: null, recipientsCount: 1 },
]

/** A stateful fake of GET /api/admin/shares and POST .../revoke: it filters, pages and keeps the owner notifications the database function writes. */
async function routeShares(page, { pageSize, failRevoke } = {}) {
  const db = { rows: SHARES(), list: [], revokes: [], deletes: [], notifications: [], other: [] }
  await page.route('**/api/admin/shares**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (req.method() === 'GET') {
      db.list.push(url)
      const status = url.searchParams.get('status') ?? 'active'
      const owner = url.searchParams.get('owner')
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 25), pageSize ?? 100)
      const from = Number(url.searchParams.get('cursor')?.replace('c', '') ?? 0)
      const all = db.rows.filter((r) => (status === 'all' || r.status === status) && (!owner || r.createdBy === owner))
      const items = all.slice(from, from + limit)
      return route.fulfill({ json: { items, nextCursor: from + limit < all.length ? `c${from + limit}` : null } })
    }
    if (req.method() === 'DELETE') {
      db.deletes.push(url.pathname)
      return route.fulfill({ status: 404, json: { error: 'not found' } })
    }
    const id = url.pathname.split('/').at(-2)
    const body = req.postDataJSON()
    db.revokes.push({ id, body })
    if (failRevoke) return route.fulfill({ status: failRevoke.status, json: { error: failRevoke.code, code: failRevoke.code } })
    const row = db.rows.find((r) => r.id === id && r.status === 'active')
    if (!row) return route.fulfill({ status: 404, json: { error: 'share_not_found' } })
    row.status = 'revoked'
    row.revokedAt = NOW
    if (row.createdBy !== ADMIN_EMAIL) db.notifications.push({ recipient: row.createdBy, kind: 'share.revoked', payload: { shareId: id, reason: String(body.reason).trim() } })
    return route.fulfill({ status: 204, body: '' })
  })
  return db
}

test('Shares tab: the table carries the columns of the request (owner, people, item, versions, access, expiry, created, status, last viewed)', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser)
  await routeObs(page)
  const db = await routeShares(page)
  await page.goto(`${baseURL}/#/observability/shares`)
  const main = page.getByRole('main')
  await expect(main.getByRole('tab', { name: 'Shares' })).toHaveAttribute('aria-selected', 'true')
  const table = main.getByRole('table', { name: 'Shared items' })
  await expect(table).toBeVisible()
  for (const c of ['Owner', 'Recipients', 'Item', 'Versions', 'Access', 'Expires', 'Created', 'Status', 'Last viewed']) await expect(table.getByRole('columnheader', { name: c })).toBeVisible()
  const rows = table.getByRole('row')
  await expect(rows).toHaveCount(1 + 3) // the active ones by default
  const chat = rows.filter({ hasText: 'Snapshot of the chat' })
  await expect(chat).toContainText('bruno@example.com')
  await expect(chat).toContainText('+2') // 5 recipients, 3 chips
  await expect(chat).toContainText('Snapshot of the chat')
  await expect(chat).toContainText('Active')
  const deck = rows.filter({ hasText: 'Deck' })
  await expect(deck).toContainText('v3, v7')
  await expect(deck).toContainText('Deck')
  await expect(deck).toContainText('Never')
  await expect(deck).toContainText('Selected versions')
  expect(db.list[0].searchParams.get('status')).toBe('active')
  expect(errors).toEqual([])
  await ctx.close()
})

test('Shares tab: filters by status and owner, and pages with the keyset cursor', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeObs(page)
  const db = await routeShares(page, { pageSize: 2 })
  await page.goto(`${baseURL}/#/observability/shares`)
  const main = page.getByRole('main')
  const table = main.getByRole('table', { name: 'Shared items' })
  await expect(table.getByRole('row')).toHaveCount(1 + 2)
  await main.getByRole('button', { name: 'Load more' }).click()
  await expect(table.getByRole('row')).toHaveCount(1 + 3)
  expect(db.list.at(-1).searchParams.get('cursor')).toBe('c2')
  await expect(main.getByRole('button', { name: 'Load more' })).toHaveCount(0)
  await main.getByLabel('Status').selectOption('revoked')
  await expect(table.getByRole('row')).toHaveCount(1 + 1)
  await expect(table).toContainText('Revoked')
  await main.getByLabel('Status').selectOption('all')
  await main.getByLabel('Owner').fill('bob@example.com')
  await main.getByRole('button', { name: 'Apply' }).click()
  await expect(table.getByRole('row')).toHaveCount(1 + 2)
  expect(db.list.at(-1).searchParams.get('owner')).toBe('bob@example.com')
  await ctx.close()
})

test('Shares tab: revoking needs a reason (counter to 500), sends it, refreshes the row, and the owner gets a notification; DELETE is never called', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeObs(page)
  const db = await routeShares(page)
  await page.goto(`${baseURL}/#/observability/shares`)
  const main = page.getByRole('main')
  const table = main.getByRole('table', { name: 'Shared items' })
  await table.getByRole('button', { name: 'Revoke Deck shared by bob@example.com' }).click()
  const dialog = page.getByRole('dialog', { name: 'Revoke this share?' })
  await expect(dialog).toBeVisible()
  const reason = dialog.getByRole('textbox', { name: 'Reason' })
  await expect(reason).toBeFocused()
  const submit = dialog.getByRole('button', { name: 'Revoke share' })
  await expect(submit).toBeDisabled()
  await expect(dialog).toContainText('0/500')
  await reason.fill('   ')
  await expect(submit).toBeDisabled()
  await reason.fill('left the company')
  await expect(dialog).toContainText('16/500')
  await expect(submit).toBeEnabled()
  await submit.click()
  await expect(dialog).toHaveCount(0)
  expect(db.revokes).toEqual([{ id: '42', body: { reason: 'left the company' } }])
  const row = table.getByRole('row').filter({ hasText: 'Deck' })
  await expect(row).toContainText('Revoked')
  await expect(row.getByRole('button', { name: /^Revoke/ })).toHaveCount(0)
  expect(db.notifications).toEqual([{ recipient: 'bob@example.com', kind: 'share.revoked', payload: { shareId: '42', reason: 'left the company' } }])
  expect(db.deletes).toEqual([])
  await ctx.close()
})

test('Shares tab: a server refusal stays in the dialog, in words; Escape closes it; the share is not changed', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeObs(page)
  const db = await routeShares(page, { failRevoke: { status: 404, code: 'share_not_found' } })
  await page.goto(`${baseURL}/#/observability/shares`)
  const table = page.getByRole('main').getByRole('table', { name: 'Shared items' })
  await table.getByRole('button', { name: 'Revoke Deck shared by bob@example.com' }).click()
  const dialog = page.getByRole('dialog', { name: 'Revoke this share?' })
  await dialog.getByRole('textbox', { name: 'Reason' }).fill('cleanup')
  await dialog.getByRole('button', { name: 'Revoke share' }).click()
  await expect(dialog.getByRole('alert')).toContainText('no longer active')
  expect(db.revokes).toHaveLength(1)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(table.getByRole('row').filter({ hasText: 'Deck' })).toContainText('Active')
  await ctx.close()
})

test('Shares tab: metadata only (no title, token or content is requested), and the notification of an admin revoking her own share is not written', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeObs(page)
  const db = await routeShares(page)
  const asked = []
  page.on('request', (r) => { if (r.url().includes('/api/')) asked.push(new URL(r.url()).pathname) })
  await page.goto(`${baseURL}/#/observability/shares`)
  const table = page.getByRole('main').getByRole('table', { name: 'Shared items' })
  await expect(table).toBeVisible()
  expect(asked.filter((p) => /\/api\/(shares\/|artifacts|sessions\/[^/]+\/messages)/.test(p))).toEqual([]) // the sidebar's own lists are not the tab's
  await table.getByRole('button', { name: /^Revoke Chat shared by admin@example.com/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Revoke this share?' })
  await dialog.getByRole('textbox', { name: 'Reason' }).fill('tidy up')
  await dialog.getByRole('button', { name: 'Revoke share' }).click()
  await expect(dialog).toHaveCount(0)
  expect(db.notifications).toEqual([])
  await ctx.close()
})

test('Shares tab in Portuguese and Spanish: no English left in the table', async ({ browser, baseURL }) => {
  for (const [locale, tab, table] of [['pt-BR', 'Compartilhamentos', 'Itens compartilhados'], ['es-ES', 'Recursos compartidos', 'Elementos compartidos']]) {
    const ctx = await browser.newContext({ locale, timezoneId: 'UTC', viewport: { width: 1440, height: 900 } })
    await ctx.clock.setFixedTime(NOW)
    const page = await ctx.newPage()
    await routeObs(page)
    await routeShares(page)
    await page.goto(`${baseURL}/#/observability/shares`)
    await expect(page.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('table', { name: table })).toBeVisible()
    await expect(page.getByRole('main')).not.toContainText(/Recipients|Last viewed|Never|Load more|Snapshot of/)
    await ctx.close()
  }
})

test('Activity users table on a phone: emails stay on one line and the table scrolls sideways instead of crushing', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, { theme: 'light', mobile: true })
  await routeObs(page)
  await page.goto(`${baseURL}/#/observability/activity`)
  const table = page.getByRole('main').getByRole('table', { name: 'Users' })
  await expect(table).toBeVisible()
  const cell = table.getByRole('button', { name: /ana@example.com/ })
  const box = await cell.boundingBox()
  expect(box.height).toBeLessThan(60) // one line, not a column of fragments
  expect(await page.evaluate(() => window.innerWidth <= 480)).toBe(true)
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  for (const tab of ['activity', 'shares', 'audit']) {
    test(`a11y and screenshot: ${tab} (${theme})`, async ({ browser, baseURL }) => {
      const { ctx, page } = await open(browser, { theme, mobile: false })
      if (SHOTS) await page.setViewportSize({ width: 1440, height: 2000 }) // the page scrolls inside <main>: a tall viewport shows all of it
      await routeObs(page)
      await routeShares(page)
      await page.goto(`${baseURL}/#/observability/${tab}`)
      const main = page.getByRole('main')
      await expect(tab === 'activity' ? main.getByTestId('obs-total-turns') : tab === 'shares' ? main.getByRole('table', { name: 'Shared items' }) : main.getByRole('table', { name: 'Audit trail' })).toBeVisible()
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

for (const theme of ['light', 'dark']) {
  for (const tab of ['activity', 'shares']) {
    test(`a11y and screenshot on a phone: ${tab} (${theme}); the page never scrolls sideways, the table does`, async ({ browser, baseURL }) => {
      const { ctx, page } = await open(browser, { theme, mobile: true })
      await routeObs(page)
      await routeShares(page)
      await page.goto(`${baseURL}/#/observability/${tab}`)
      const main = page.getByRole('main')
      await expect(tab === 'activity' ? main.getByRole('table', { name: 'Users' }) : main.getByRole('table', { name: 'Shared items' })).toBeVisible()
      await page.waitForTimeout(500)
      expect(await page.evaluate(() => window.innerWidth <= 480)).toBe(true) // the layout viewport did not inflate: nothing escapes the table's scroll region
      const res = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
      expect(seriousOrCritical(res)).toEqual([])
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true })
        await page.screenshot({ path: `${SHOTS}/${tab}-${theme}-mobile.png`, fullPage: true })
      }
      await ctx.close()
    })
  }
}

// every CSS transition on the page has finished, so axe never samples a half-faded colour (the 2/5 flake of QA r1 was exactly that)
const settled = (page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))))

test('the revoke dialog is AA in light and dark, in every state of its red action (rest, hover, focus), and axe is deterministic', async ({ browser, baseURL }) => {
  for (const theme of ['light', 'dark']) {
    const { ctx, page } = await open(browser, { theme, mobile: false })
    await routeObs(page)
    await routeShares(page)
    await page.goto(`${baseURL}/#/observability/shares`)
    await page.getByRole('main').getByRole('button', { name: 'Revoke Deck shared by bob@example.com' }).click()
    const dialog = page.getByRole('dialog', { name: 'Revoke this share?' })
    await dialog.getByRole('textbox', { name: 'Reason' }).fill('Shared outside the team by mistake')
    const submit = dialog.getByRole('button', { name: 'Revoke share' })
    await expect(submit).toBeEnabled()
    const audit = async (state) => {
      await settled(page)
      const res = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
      expect(seriousOrCritical(res), `${theme} ${state}`).toEqual([])
    }
    await page.mouse.move(2, 2)
    await audit('rest')
    await submit.hover()
    await audit('hover')
    // root cause of the QA r1 flake: the shared danger button faded its OPACITY (disabled -> enabled once the reason is typed) and lightened
    // itself with brightness(1.1) on hover, both through `transition: all`; axe sampled the half-faded text at 3.5:1. No state may do either.
    const motion = await submit.evaluate((e) => ({ filter: getComputedStyle(e).filter, props: getComputedStyle(e).transitionProperty, opacity: getComputedStyle(e).opacity }))
    expect(motion.filter, `${theme} hover filter`).toBe('none')
    expect(motion.opacity, `${theme} opacity`).toBe('1')
    expect(motion.props, `${theme} transition-property`).not.toMatch(/\ball\b|opacity|filter/)
    await page.mouse.move(2, 2)
    await submit.focus()
    await audit('focus')
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true })
      await page.screenshot({ path: `${SHOTS}/revoke-dialog-${theme}.png` })
    }
    await ctx.close()
  }
})

// ---- Agent approvals tab (O5) -----------------------------------------------------------------------------------------------------
// The queue of broad agent shares lives ONLY here (Settings no longer mounts it). The center adds no rule: the decisions are T4's routes.
const AGENT_HASH = 'b'.repeat(64)
const REQ = { id: 5, agentId: 12, agentName: '<i>Weekly</i> report', ownerLabel: 'ana@example.com', version: 2, versionHash: AGENT_HASH, scope: 'account', note: 'Used by sales', createdAt: 1_765_000_000_000, connectors: [{ kind: 'a2a', target: 'crm-agent', sends: true }] }
const AGENT_GRAPH = { nodes: [{ id: 'agent_1', type: 'agent', config: { prompt: 'Ask the CRM agent' } }], edges: [] }

async function routeQueue(page, init = {}) {
  const st = { pending: [REQ, { ...REQ, id: 7, agentName: 'Second agent' }], approved: [{ ...REQ, id: 6, agentName: 'Old shared agent' }], calls: [], decide: null, ...init }
  await page.route('**/api/admin/agent-share-requests**', async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    const path = u.pathname.replace('/api/admin/agent-share-requests', '')
    const send = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (path === '' && req.method() === 'GET') return send(200, { requests: u.searchParams.get('status') === 'approved' ? st.approved : st.pending })
    const one = /^\/(\d+)$/.exec(path)
    if (one && req.method() === 'GET') return send(200, { ...[...st.pending, ...st.approved].find((x) => x.id === Number(one[1])), status: 'pending', graph: AGENT_GRAPH })
    const dec = /^\/(\d+)\/(approve|reject|revoke)$/.exec(path)
    if (dec && req.method() === 'POST') {
      st.calls.push({ id: Number(dec[1]), decision: dec[2], body: req.postDataJSON() })
      if (!st.decide) {
        st.pending = st.pending.filter((x) => x.id !== Number(dec[1]))
        st.approved = st.approved.filter((x) => x.id !== Number(dec[1]))
      }
      if (st.decide) return send(st.decide.status, { error: st.decide.code, code: st.decide.code })
      return send(200, { status: dec[2] === 'approve' ? 'approved' : dec[2] === 'reject' ? 'rejected' : 'revoked' })
    }
    return send(404, { error: 'not_found', code: 'not_found' })
  })
  return st
}
const PENDING_META = { json: { ...META, pendingAgentRequests: 2 } }

test('Agent approvals: the tab and the account menu entry carry the pending count from meta; no count, no badge', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeObs(page, { meta: () => PENDING_META })
  await routeQueue(page)
  await page.goto(`${baseURL}/#/chat`)
  await expect(page.getByTestId('user-menu-pending-dot')).toBeVisible()
  await page.getByTestId('sidebar-account').click()
  await expect(page.locator('#app-sidebar [data-obs-pending-badge]')).toHaveText('2')
  await expect(page.getByRole('menuitem', { name: /^Observability/ })).toHaveAccessibleName('Observability 2 pending approvals')
  await page.getByRole('menuitem', { name: /^Observability/ }).click()
  const tab = page.getByRole('tablist').getByRole('tab', { name: /Agent approvals/ })
  await expect(tab.locator('[data-obs-pending-badge]')).toHaveText('2')
  await ctx.close()

  const second = await open(browser)
  await routeObs(second.page)
  await second.page.goto(`${baseURL}/#/observability`)
  await expect(second.page.getByRole('tab', { name: 'Agent approvals' })).toBeVisible()
  await expect(second.page.locator('[data-obs-pending-badge]')).toHaveCount(0)
  await second.ctx.close()
})

test('Agent approvals: the agents settings off hides the tab and the badge, and the deep link lands on activity', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeObs(page, { meta: () => ({ json: { ...META, tabs: { ...META.tabs, agentApprovals: false }, pendingAgentRequests: null } }) })
  await page.goto(`${baseURL}/#/observability/agentApprovals`)
  await expect(page.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tab', { name: /Agent approvals/ })).toHaveCount(0)
  await expect(page.locator('[data-obs-pending-badge]')).toHaveCount(0)
  await ctx.close()
})

test('Agent approvals: approve sends the hash of the version shown; reject and revoke need a reason (1 to 500) and send it as typed', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeObs(page, { meta: () => PENDING_META })
  const st = await routeQueue(page)
  await page.goto(`${baseURL}/#/observability/agentApprovals`)
  const panel = page.locator('[data-admin-agent-shares]')
  const card = panel.locator('[data-request-id="5"]')
  await expect(card.getByRole('heading')).toHaveText('<i>Weekly</i> report') // text, not markup
  await expect(card.locator('i')).toHaveCount(0)
  await card.getByRole('button', { name: 'Review definition' }).click()
  await card.getByRole('button', { name: 'Reject' }).click()
  await expect(card.getByRole('alert')).toContainText('Write the reason.')
  expect(st.calls).toEqual([])
  await card.getByLabel(/^Reason/).fill('  sends data outside  ')
  await card.getByRole('button', { name: 'Reject' }).click()
  await expect.poll(() => st.calls.length).toBe(1)
  expect(st.calls[0]).toEqual({ id: 5, decision: 'reject', body: { reason: 'sends data outside' } })
  const second = panel.locator('[data-request-id="7"]')
  await second.getByRole('button', { name: 'Review definition' }).click()
  await second.getByRole('button', { name: 'Approve this version' }).click()
  await expect.poll(() => st.calls.length).toBe(2)
  expect(st.calls[1]).toEqual({ id: 7, decision: 'approve', body: { expectedHash: AGENT_HASH } })
  const old = panel.locator('[data-request-id="6"]')
  await old.getByRole('button', { name: 'Revoke' }).click()
  await expect(old.getByRole('alert')).toContainText('Write the reason.')
  await old.getByLabel(/^Reason/).fill('policy changed')
  await old.getByRole('button', { name: 'Revoke' }).click()
  await expect.poll(() => st.calls.length).toBe(3)
  expect(st.calls[2]).toEqual({ id: 6, decision: 'revoke', body: { reason: 'policy changed' } })
  await ctx.close()
})

test('Agent approvals: a reason typed beside Approve is sent with it (gate r2, item 2; an empty box is covered above)', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeObs(page, { meta: () => PENDING_META })
  const st = await routeQueue(page)
  await page.goto(`${baseURL}/#/observability/agentApprovals`)
  const card = page.locator('[data-admin-agent-shares] [data-request-id="5"]')
  await card.getByRole('button', { name: 'Review definition' }).click()
  await expect(card.getByLabel(/^Reason/)).toHaveAccessibleName('Reason (required to reject, optional to approve)')
  await card.getByLabel(/^Reason/).fill('  checked the CRM connector  ')
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true })
    await card.scrollIntoViewIfNeeded()
    await page.screenshot({ path: `${SHOTS}/approval-reason-typed-light.png` })
  }
  await card.getByRole('button', { name: 'Approve this version' }).click()
  await expect.poll(() => st.calls.length).toBe(1)
  expect(st.calls[0]).toEqual({ id: 5, decision: 'approve', body: { expectedHash: AGENT_HASH, reason: 'checked the CRM connector' } })
  await card.getByRole('button', { name: 'Approve this version' }).waitFor({ state: 'detached' }).catch(() => {})
  await ctx.close()
})

test('Agent approvals: deciding your own request shows the own_request message and disables Approve', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeObs(page, { meta: () => PENDING_META })
  const st = await routeQueue(page)
  st.decide = { status: 403, code: 'own_request' }
  await page.goto(`${baseURL}/#/observability/agentApprovals`)
  const card = page.locator('[data-request-id="5"]')
  await card.getByRole('button', { name: 'Review definition' }).click()
  await card.getByRole('button', { name: 'Approve this version' }).click()
  await expect(card.locator('[data-share-decision-error="own_request"]')).toContainText('You own this agent and cannot decide on the request.')
  await expect(card.getByRole('button', { name: 'Approve this version' })).toBeDisabled()
  await ctx.close()
})

test('Agent approvals: the Settings Agents tab shows the queue too, never a blank panel', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await routeObs(page, { meta: () => PENDING_META })
  await routeQueue(page)
  await page.goto(`${baseURL}/#/chat`)
  await clickSettings(page)
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Agents', exact: true }).click()
  await expect(dialog.locator('[data-admin-agent-shares]')).toBeVisible() // the Agents tab is not blank with scheduled agents off (client/e2e/settings-agents-tab.spec.mjs)
  await ctx.close()
})

test('Bell: share.revoked shows the admin reason as text in English, Portuguese and Spanish (an <img onerror> stays text)', async ({ browser, baseURL }) => {
  const reason = '<img src=x onerror="window.__pwned=1">'
  for (const [locale, title] of [['en-US', 'An administrator revoked a share of yours.'], ['pt-BR', 'Um administrador revogou um compartilhamento seu.'], ['es-ES', 'Un administrador revocó un recurso compartido tuyo.']]) {
    const ctx = await browser.newContext({ locale, timezoneId: 'UTC', viewport: { width: 1440, height: 900 } })
    const page = await ctx.newPage()
    await page.route('**/api/notifications?unread=1', (r) => r.fulfill({ json: { notifications: [{ id: 1, kind: 'share.revoked', payload: { shareId: 4, reason }, createdAt: 1, readAt: null }] } }))
    await page.goto(`${baseURL}/#/chat`)
    await page.locator('#app-sidebar [data-notification-trigger]').click()
    const panel = page.locator('[data-notification-panel]')
    await expect(panel).toContainText(title)
    await expect(panel.locator('[data-notification-reason]')).toContainText(reason)
    await expect(panel.locator('img')).toHaveCount(0)
    expect(await page.evaluate(() => globalThis.__pwned)).toBeUndefined()
    await ctx.close()
  }
})

for (const theme of ['light', 'dark']) {
  for (const width of [1280, 1024]) {
    test(`a11y and screenshot: agent approvals at ${width} px (${theme}), definition open`, async ({ browser, baseURL }) => {
      const { ctx, page } = await open(browser, { theme, mobile: false })
      await page.setViewportSize({ width, height: SHOTS ? 1500 : 900 })
      await routeObs(page, { meta: () => PENDING_META })
      await routeQueue(page)
      await page.mouse.move(width - 4, 300) // away from the 1024 px rail: its hover "peek" panel would cover the cards
      await page.goto(`${baseURL}/#/observability/agentApprovals`)
      const card = page.locator('[data-request-id="5"]')
      await expect(card).toBeVisible()
      await page.mouse.move(width - 4, 300)
      await card.getByRole('button', { name: 'Review definition' }).click()
      await expect(card.locator('[data-share-definition]')).toBeVisible()
      await card.getByLabel(/^Reason/).fill('Sends data to an external agent')
      await page.waitForTimeout(400) // transitions finish; bounded on purpose (an endless skeleton pulse elsewhere must not stall the test)
      const res = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
      expect(seriousOrCritical(res)).toEqual([])
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true })
        await page.screenshot({ path: `${SHOTS}/agent-approvals-${theme}-${width}.png` })
      }
      await ctx.close()
    })
  }
}
