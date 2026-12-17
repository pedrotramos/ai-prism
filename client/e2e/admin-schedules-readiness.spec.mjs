// sched-k4 D2: the admin's panel says WHY schedules cannot run yet (the deploy did not configure the integration and/or the key store) and what to do, and it never blocks
// the switch: an admin may pre-enable. pt and en, light and dark; screenshots when SCHED_K4_SHOTS_DIR is set.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { AXE_TAGS, newVariantContext } from './lib.mjs'

const SHOTS = process.env.SCHED_K4_SHOTS_DIR || ''
const SETTINGS = { enabled: false, maxRunCostUsd: 1, maxPerUser: 10, minFrequency: 'hourly', ranges: { maxRunCostUsd: [0.05, 50], maxPerUser: [1, 50] }, frequencies: ['hourly', 'daily', 'weekly', 'monthly'], featureFlag: true }
const NAMES = { en: { settings: 'Settings', org: 'Organization', agents: 'Agents', title: 'Scheduled tasks' }, pt: { settings: 'Configurações', org: 'Organização', agents: 'Agentes', title: 'Agendamentos' } }

async function open(browser, { lang = 'en', theme = 'dark', readiness, readinessSlow = false }) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.addInitScript((l) => localStorage.setItem('prism-ui-lang', l), lang)
  const page = await ctx.newPage()
  const server = { settings: { ...SETTINGS, readiness, ...(readinessSlow ? { readinessSlow: true } : {}) }, bodies: [] }
  const json = (route, body) => route.fulfill({ status: 200, json: body })
  await page.route('**/api/agents/status', (r) => json(r, { enabled: false, reason: 'admin_off' }))
  await page.route('**/api/admin/schedules/settings', (r) => {
    const req = r.request()
    if (req.method() === 'PUT') {
      server.bodies.push(req.postDataJSON())
      Object.assign(server.settings, req.postDataJSON())
    }
    return json(r, server.settings)
  })
  await page.route(/\/api\/admin\/schedules(\?.*)?$/, (r) => json(r, { items: [], nextCursor: null }))
  await page.route('**/api/skills', (r) => json(r, { skills: [] }))
  await page.route('**/api/mcp/connections**', (r) => json(r, { connections: [] }))
  await page.goto('/#/chat')
  await page.locator('#app-sidebar [data-user-menu-trigger]').click()
  await page.getByRole('menuitem', { name: NAMES[lang].settings, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: NAMES[lang].agents, exact: true }).click()
  await expect(dialog.getByRole('heading', { name: NAMES[lang].title }).first()).toBeVisible()
  return { ctx, page, dialog, server }
}

async function shot(page, dialog, name, lang) {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.setViewportSize({ width: 1440, height: 1500 })
  await dialog.getByRole('heading', { name: NAMES[lang].title }).first().evaluate((h) => h.scrollIntoView({ block: 'start' }))
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

test('not ready: both reasons and the action are shown, and the switch still saves (pre-enable)', async ({ browser }) => {
  const { ctx, dialog, server } = await open(browser, { readiness: { integration: false, keyStore: false, ready: false } })
  const box = dialog.getByTestId('schedules-readiness')
  await expect(box).toContainText('Why schedules cannot run yet')
  await expect(box).toContainText('sign-in integration')
  await expect(box).toContainText('key store')
  await expect(box).toContainText('--account-profile')
  await dialog.getByRole('switch').first().click()
  await expect.poll(() => server.bodies.length).toBe(1)
  expect(server.bodies[0]).toEqual({ enabled: true })
  await expect(box).toBeVisible()
  await ctx.close()
})

test('only the missing piece is listed; ready shows the ready line and no warning', async ({ browser }) => {
  const a = await open(browser, { readiness: { integration: true, keyStore: false, ready: false } })
  await expect(a.dialog.getByTestId('schedules-readiness')).toContainText('key store')
  await expect(a.dialog.getByTestId('schedules-readiness')).not.toContainText('sign-in integration')
  await a.ctx.close()
  const b = await open(browser, { readiness: { integration: true, keyStore: true, ready: true } })
  await expect(b.dialog.getByTestId('schedules-readiness')).toHaveCount(0)
  await expect(b.dialog.getByTestId('schedules-readiness-ok')).toBeVisible()
  await b.ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`pt, ${theme}: the readiness card is accessible`, async ({ browser }) => {
    const { ctx, page, dialog } = await open(browser, { lang: 'pt', theme, readiness: { integration: false, keyStore: false, ready: false } })
    await expect(dialog.getByTestId('schedules-readiness')).toContainText('Por que os agendamentos ainda não rodam')
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
    const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(r.violations.map((v) => `${v.id} ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([])
    await shot(page, dialog, `admin-panel-${theme}-pt`, 'pt')
    await ctx.close()
  })
}

// sched-k6 (4): a slow key-store probe is a neutral "still checking" note, never a silent green
test('slow probe: the neutral note replaces the ready line', async ({ browser }) => {
  const { ctx, dialog } = await open(browser, { readiness: { integration: true, keyStore: true, ready: true }, readinessSlow: true })
  await expect(dialog.getByTestId('schedules-readiness-slow')).toContainText('still checking the key store')
  await expect(dialog.getByTestId('schedules-readiness-ok')).toHaveCount(0)
  await expect(dialog.getByTestId('schedules-readiness')).toHaveCount(0)
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`sched-k6: pt, ${theme}: the slow note is accessible`, async ({ browser }) => {
    const { ctx, page, dialog } = await open(browser, { lang: 'pt', theme, readiness: { integration: true, keyStore: true, ready: true }, readinessSlow: true })
    await expect(dialog.getByTestId('schedules-readiness-slow')).toContainText('Ainda verificando')
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
    const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(r.violations.map((v) => `${v.id} ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([])
    await shot(page, dialog, `admin-panel-slow-${theme}-pt`, 'pt')
    await ctx.close()
  })
}
