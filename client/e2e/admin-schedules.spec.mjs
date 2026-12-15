// Settings → Agents → scheduled tasks, the administrator's side (sched-t7): the envelope, the metadata list, pause and resume.
// Every /api/admin/schedules* request is answered with page.route (no backend); the mock applies the same rules as the real routes.
//
// AC1 the envelope saves only the fields that changed meaning (the switch alone; the numbers and the floor together) and the prerequisites line is there
// AC2 the list shows owner, cadence, status and bridge state, and nothing of what a schedule says
// AC3 a pause asks for a reason and sends it; a resume needs none; the error comes from the catalogs by code, never the server text
// AC4 axe is clean, light and dark, desktop and phone (screenshots when ADMIN_SCHED_SHOTS_DIR is set)
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { AXE_TAGS, VARIANTS, clickSettings, newVariantContext, variantName } from './lib.mjs'

const SHOTS = process.env.ADMIN_SCHED_SHOTS_DIR || ''
const row = (over = {}) => ({
  id: '12', ownerEmail: 'ana@example.com', frequency: 'weekly', cadenceLabel: 'weekly · America/Sao_Paulo', status: 'active', pausedBy: null, pausedReason: null, pausedAt: null, disabledReason: null,
  toolNames: ['web_search'], model: null, createdAt: '2026-12-01T10:00:00.000Z', nextRunAt: '2026-12-21T11:00:00.000Z', lastRunAt: null, lastRunStatus: null, lastErrorCode: null, runCount: 3, avgCostUsd: 0.042,
  totalCostUsd: 0.126, consecutiveFailures: 0, ownerLastAccessedAt: null, bridgeState: 'active', bridgeCode: null, ...over,
})
const SETTINGS = { enabled: true, maxRunCostUsd: 1, maxPerUser: 10, minFrequency: 'hourly', ranges: { maxRunCostUsd: [0.05, 50], maxPerUser: [1, 50] }, frequencies: ['hourly', 'daily', 'weekly', 'monthly'], featureFlag: true }

function makeServer(rows = [row()], settings = SETTINGS) {
  return { rows, settings: { ...settings }, calls: [], bodies: [], refuse: null }
}

async function install(page, server) {
  const json = (route, body, status = 200) => route.fulfill({ status, json: body })
  await page.route('**/api/agents/status', (r) => json(r, { enabled: false, reason: 'admin_off' }))
  await page.route('**/api/admin/schedules/settings', async (r) => {
    const req = r.request()
    server.calls.push(`${req.method()} settings`)
    if (req.method() === 'PUT') {
      server.bodies.push(req.postDataJSON())
      Object.assign(server.settings, req.postDataJSON())
    }
    return json(r, server.settings)
  })
  await page.route(/\/api\/admin\/schedules\/\d+\/(pause|resume)$/, async (r) => {
    const req = r.request()
    const [, id, act] = new URL(req.url()).pathname.match(/schedules\/(\d+)\/(pause|resume)/)
    server.calls.push(`${act} ${id}`)
    if (server.refuse) {
      const f = server.refuse
      server.refuse = null
      return json(r, { error: f.code, code: f.code, message: 'SECRET SERVER TEXT' }, f.status)
    }
    const x = server.rows.find((y) => y.id === id)
    if (act === 'pause') {
      server.bodies.push(req.postDataJSON())
      Object.assign(x, { status: 'paused_admin', pausedBy: 'admin', pausedReason: req.postDataJSON().reason, nextRunAt: null })
    } else Object.assign(x, { status: 'active', pausedBy: null, pausedReason: null, nextRunAt: '2026-12-21T11:00:00.000Z' })
    return json(r, { ok: true })
  })
  await page.route(/\/api\/admin\/schedules(\?.*)?$/, (r) => json(r, { items: server.rows, nextCursor: null }))
  await page.route('**/api/skills', (r) => json(r, { skills: [] }))
  await page.route('**/api/mcp/connections**', (r) => json(r, { connections: [] }))
}

async function open(browser, server, variant = { theme: 'dark', mobile: false }) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  await install(page, server)
  await page.goto('/#/chat')
  await clickSettings(page)
  const dialog = page.getByRole('dialog')
  if (variant.mobile) await dialog.getByRole('button', { name: 'Organization', exact: true }).click()
  await dialog.getByRole('button', { name: 'Agents', exact: true }).click()
  await expect(dialog.getByRole('heading', { name: 'Scheduled tasks' })).toBeVisible()
  return { ctx, page, dialog }
}

async function shoot(page, dialog, name) {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  if ((page.viewportSize()?.width ?? 1440) >= 768) await page.setViewportSize({ width: 1440, height: 1500 })
  await dialog.getByRole('heading', { name: 'Scheduled tasks' }).evaluate((h) => h.scrollIntoView({ block: 'start' }))
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

test('AC1: the switch saves alone, the numbers and the floor save together, and the prerequisites are on screen', async ({ browser }) => {
  const server = makeServer()
  const { ctx, dialog } = await open(browser, server)
  await expect(dialog.getByText('Serverless jobs and serverless notebooks are enabled')).toBeVisible()
  await dialog.getByRole('switch', { name: 'Allow scheduled tasks' }).click()
  await expect.poll(() => server.bodies.length).toBe(1)
  expect(server.bodies[0]).toEqual({ enabled: false })
  await dialog.getByLabel('Schedules per user').fill('4')
  await dialog.getByLabel('Shortest interval').selectOption('daily')
  await dialog.getByRole('button', { name: 'Save', exact: true }).first().click()
  await expect.poll(() => server.bodies.length).toBe(2)
  expect(server.bodies[1]).toEqual({ maxRunCostUsd: 1, maxPerUser: 4, minFrequency: 'daily' })
  await ctx.close()
})

test('AC1: with the deployment flag off the admin reads how to switch the feature on', async ({ browser }) => {
  const server = makeServer([], { ...SETTINGS, enabled: false, featureFlag: false })
  const { ctx, dialog } = await open(browser, server)
  await expect(dialog.getByText(/SCHEDULES_ENABLED=1 in app\.yaml/)).toBeVisible()
  await expect(dialog.getByText('No schedules yet.')).toBeVisible()
  await ctx.close()
})

test('AC2: the list shows who, when, status and bridge state, never what a schedule says', async ({ browser }) => {
  const server = makeServer([row(), row({ id: '13', ownerEmail: 'bob@example.com', status: 'paused_system', pausedBy: 'system', disabledReason: 'bridge_missing', lastErrorCode: 'dispatch_timeout', bridgeState: 'broken', bridgeCode: 'bridge_missing', frequency: 'daily', cadenceLabel: 'daily · UTC' })])
  const { ctx, dialog } = await open(browser, server)
  const item = dialog.getByRole('listitem').filter({ hasText: 'ana@example.com' })
  await expect(item.getByText('Schedule #12')).toBeVisible()
  await expect(item.getByText('Active', { exact: true })).toBeVisible()
  await expect(item.getByText('Activated', { exact: true })).toBeVisible()
  await expect(item.getByText('avg $0.042 per run')).toBeVisible()
  const other = dialog.getByRole('listitem').filter({ hasText: 'bob@example.com' })
  await expect(other.getByText('Needs attention')).toBeVisible()
  await expect(other.getByText('Reason: bridge_missing')).toBeVisible()
  await expect(other.getByText('Last run error: dispatch_timeout')).toBeVisible()
  await ctx.close()
})

test('AC3: a pause needs a reason and sends it, a resume needs none, and an error shows the catalog text by code', async ({ browser }) => {
  const server = makeServer()
  const { ctx, dialog } = await open(browser, server)
  const item = dialog.getByRole('listitem').filter({ hasText: 'ana@example.com' })
  await item.getByRole('button', { name: 'Pause', exact: true }).click()
  await item.getByRole('button', { name: 'Pause', exact: true }).last().click()
  await expect(item.getByText('Write a reason first.')).toBeVisible()
  expect(server.calls.filter((c) => c.startsWith('pause')).length).toBe(0)
  await item.getByLabel(/Why are you pausing it/).fill('Review the cost')
  server.refuse = { status: 409, code: 'not_active' }
  await item.getByRole('button', { name: 'Pause', exact: true }).last().click()
  await expect(dialog.getByText('SECRET SERVER TEXT')).toHaveCount(0)
  await expect.poll(() => server.calls.filter((c) => c.startsWith('pause')).length).toBe(1)
  // a refusal reloads the list but leaves the reason form open: confirm again, now the mock accepts
  await expect(item.getByText('That schedule is not active, so it cannot be paused.')).toBeVisible()
  await item.getByRole('button', { name: 'Pause', exact: true }).last().click()
  await expect(item.getByText('Paused by an admin')).toBeVisible()
  expect(server.bodies.at(-1)).toEqual({ reason: 'Review the cost' })
  await expect(item.getByText('Your note: Review the cost')).toBeVisible()
  await item.getByRole('button', { name: 'Resume', exact: true }).click()
  await expect(item.getByText('Active', { exact: true })).toBeVisible()
  await ctx.close()
})

for (const variant of VARIANTS) {
  test(`AC4: axe is clean on the scheduled-tasks panel (${variantName(variant)})`, async ({ browser }) => {
    const server = makeServer([row(), row({ id: '13', ownerEmail: 'bob@example.com', status: 'paused_admin', pausedBy: 'admin', pausedReason: 'Review the cost', nextRunAt: null, bridgeState: 'none' })])
    const { ctx, page, dialog } = await open(browser, server, variant)
    await expect(dialog.getByText('Schedule #13')).toBeVisible()
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
    const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(r.violations.map((v) => `${v.id} ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([])
    await shoot(page, dialog, `admin-schedules-${variantName(variant)}`)
    await ctx.close()
  })
}
