// Scheduled tasks, activation UX (design-schedules-jobs.md 7.1 D60/D63, 14.2): one test per state, the deep link in a new tab, and
// polling that stops when the dialog closes (counted as requests, not wall time). GET /api/schedules/bridge is stubbed with
// page.route; page.clock drives the 5 s poll and the 5 min timeout. The row lives in Settings → Preferences.
//
//   E2E_PORT=<free port> CI=1 npx playwright test client/e2e/schedules-activation.spec.mjs
import { test, expect } from '@playwright/test'
import { newVariantContext, clickSettings } from './lib.mjs'

const URL_ACTIVATE = 'https://adb-1.example.net/#workspace/Workspace/Users/dep@example.com/.bundle/ai-prism/dev/files/schedules/activate'
const VIEW = (over = {}) => ({ state: 'none', capability: 'ok', degraded: false, activateUrl: URL_ACTIVATE, jobTags: {}, minVersion: 1, appName: 'ai-prism', ...over })
// The poll chains each request after the previous answer, so virtual time is advanced in 5 s steps with a real pause for the
// stubbed fetch to answer; one runFor(60 s) would fire one tick only.
const advance = async (page, ms) => {
  for (let left = ms; left > 0; left -= 5000) {
    await page.clock.runFor(Math.min(5000, left))
    await page.waitForTimeout(40)
  }
}
const OFF_HOVER = "Scheduled tasks haven't been set up by your administrator."

async function open(browser, { answer = VIEW(), theme = 'dark', uiLang = 'en', clock = false } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.addInitScript((l) => localStorage.setItem('prism-ui-lang', l), uiLang)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const s = { answer, gets: 0, deletes: 0 }
  await page.route('**/api/schedules/bridge', (r) => {
    if (r.request().method() === 'DELETE') {
      s.deletes++
      s.answer = VIEW()
      return r.fulfill({ json: s.answer })
    }
    s.gets++
    if (s.hang && s.gets > 1) return // a request that never settles
    const a = typeof s.answer === 'function' ? s.answer(s.gets) : s.answer
    if (a && a.__status) return r.fulfill({ status: a.__status, contentType: 'application/json', body: JSON.stringify(a.body) })
    return r.fulfill({ json: a })
  })
  await ctx.route('https://adb-1.example.net/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>stub</title>' }))
  if (clock) await page.clock.install()
  await page.goto('/#/chat')
  if (uiLang === 'en') {
    await clickSettings(page)
    await page.getByRole('button', { name: 'Preferences', exact: true }).first().click()
  } else {
    await page.locator('#app-sidebar [data-user-menu-trigger]').click()
    await page.getByRole('menuitem', { name: 'Configurações', exact: true }).click()
    await page.getByRole('button', { name: 'Preferências', exact: true }).first().click()
  }
  const row = page.getByTestId('schedules-row')
  await expect(row).toBeVisible()
  return { ctx, page, row, s, errors, sw: row.getByRole('switch'), dialog: page.getByRole('dialog', { name: 'Activate scheduled tasks' }) }
}

// only what the schedules UI renders (the row and its dialogs), not the rest of the app's fixtures
const noJobWords = async (page) => {
  const text = (await page.getByTestId('schedules-row').innerText()) + '\n' + (await page.getByRole('dialog').allInnerTexts()).join('\n')
  expect(text).not.toMatch(/\b(jobs?|notebooks?|workflows?)\b/i)
}

test('feature_off: the switch is disabled and the hover says the admin has not set it up (D63)', async ({ browser }) => {
  const { ctx, row, sw, errors } = await open(browser, { answer: VIEW({ capability: 'feature_off' }) })
  await expect(sw).toBeDisabled()
  await expect(row.locator('[title]').first()).toHaveAttribute('title', OFF_HOVER)
  await expect(row).toContainText(OFF_HOVER)
  expect(errors).toEqual([])
  await ctx.close()
})

test('feature_off also when the route answers 404 schedules_disabled', async ({ browser }) => {
  const { ctx, row, sw } = await open(browser, { answer: { __status: 404, body: { error: 'schedules_disabled', code: 'schedules_disabled' } } })
  await expect(sw).toBeDisabled()
  await expect(row).toContainText(OFF_HOVER)
  await ctx.close()
})

test('admin_off: the same disabled switch and the same hover', async ({ browser }) => {
  const { ctx, row, sw } = await open(browser, { answer: VIEW({ capability: 'admin_off' }) })
  await expect(sw).toBeDisabled()
  await expect(row.locator('[title]').first()).toHaveAttribute('title', OFF_HOVER)
  await ctx.close()
})

test('not_activated: the switch is off and opens the dialog; the disclosure and the buttons show', async ({ browser }) => {
  const { ctx, page, sw, dialog } = await open(browser)
  await expect(sw).not.toBeChecked()
  await sw.click()
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Run all')
  await expect(dialog).toContainText('at most once an hour per task')
  await expect(dialog.getByRole('link', { name: 'Open and activate' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Not now' })).toBeVisible()
  await noJobWords(page)
  await ctx.close()
})

test('the deep link opens in a new tab, with noopener noreferrer', async ({ browser }) => {
  const { ctx, sw, dialog } = await open(browser)
  await sw.click()
  const link = dialog.getByRole('link', { name: 'Open and activate' })
  await expect(link).toHaveAttribute('href', URL_ACTIVATE)
  await expect(link).toHaveAttribute('target', '_blank')
  expect(await link.getAttribute('rel')).toMatch(/noopener/)
  expect(await link.getAttribute('rel')).toMatch(/noreferrer/)
  const [tab] = await Promise.all([ctx.waitForEvent('page'), link.click()])
  expect(tab.url()).toBe(URL_ACTIVATE)
  await ctx.close()
})

test('no activate link in the answer: fail closed, no link and the ask-your-admin copy', async ({ browser }) => {
  const { ctx, dialog, sw } = await open(browser, { answer: VIEW({ activateUrl: null }) })
  await sw.click()
  await expect(dialog.getByRole('link')).toHaveCount(0)
  await expect(dialog).toContainText('ask your administrator')
  await ctx.close()
})

test('waiting: after the click the dialog says it is waiting and polls every 5 s', async ({ browser }) => {
  const { ctx, page, s, sw, dialog } = await open(browser, { clock: true })
  await sw.click()
  const before = s.gets
  await dialog.getByRole('link', { name: 'Open and activate' }).click()
  await expect(dialog).toContainText('Waiting for activation')
  await advance(page, 5000)
  expect(s.gets).toBeGreaterThan(before)
  const mid = s.gets
  await advance(page, 10_000)
  expect(s.gets).toBeGreaterThanOrEqual(mid + 2)
  await ctx.close()
})

test('timeout: after 5 min with no activation the dialog offers to try again, and the polling stops', async ({ browser }) => {
  const { ctx, page, s, sw, dialog } = await open(browser, { clock: true })
  await sw.click()
  await dialog.getByRole('link', { name: 'Open and activate' }).click()
  await expect(dialog).toContainText('Waiting for activation')
  await advance(page, 5 * 60_000 + 6000)
  await expect(dialog).toContainText("We didn't get the confirmation")
  const after = s.gets
  await advance(page, 60_000)
  expect(s.gets).toBe(after)
  await expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Try again' }).click()
  await expect(dialog).toContainText('Waiting for activation')
  await ctx.close()
})

test('active (detected while waiting): the dialog says activated, the switch turns on, and the polling stops', async ({ browser }) => {
  const { ctx, page, row, s, sw, dialog } = await open(browser, { clock: true, answer: () => VIEW() })
  s.answer = (n) => (n >= 3 ? VIEW({ state: 'active', jobId: 7 }) : VIEW())
  await sw.click()
  await dialog.getByRole('link', { name: 'Open and activate' }).click()
  await advance(page, 15_000)
  await expect(dialog).toContainText('Scheduled tasks activated')
  const done = s.gets
  await advance(page, 60_000)
  expect(s.gets).toBe(done)
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(sw).toBeChecked()
  await expect(row).not.toContainText('unstable')
  await ctx.close()
})

test('active already: the switch is on with no dialog', async ({ browser }) => {
  const { ctx, sw, dialog } = await open(browser, { answer: VIEW({ state: 'active', jobId: 7 }) })
  await expect(sw).toBeChecked()
  await expect(dialog).toHaveCount(0)
  await ctx.close()
})

test('broken (authorization removed): the banner says so and one click reopens the activation', async ({ browser }) => {
  const { ctx, page, row, dialog } = await open(browser, { answer: VIEW({ state: 'broken', code: 'bridge_missing', jobId: 7 }) })
  await expect(row.getByRole('alert')).toContainText('Your scheduled tasks stopped because the authorization was removed. Activate again to continue.')
  await row.getByRole('button', { name: 'Activate scheduled tasks' }).click()
  await expect(dialog).toBeVisible()
  await noJobWords(page)
  await ctx.close()
})

test('broken with a configuration code: asks for the administrator and offers no activation', async ({ browser }) => {
  const { ctx, row } = await open(browser, { answer: VIEW({ state: 'broken', code: 'sp_permission_too_broad' }) })
  await expect(row.getByRole('alert')).toContainText('administrator')
  await expect(row.getByRole('button', { name: 'Activate scheduled tasks' })).toHaveCount(0)
  await ctx.close()
})

test('degraded: an unstable-service banner shows on top of the active state', async ({ browser }) => {
  const { ctx, row, sw } = await open(browser, { answer: VIEW({ state: 'active', jobId: 7, degraded: true }) })
  await expect(sw).toBeChecked()
  await expect(row.getByRole('status').filter({ hasText: 'Scheduled tasks are unstable' })).toBeVisible()
  await ctx.close()
})

test('polling stops when the dialog closes (counted as requests)', async ({ browser }) => {
  const { ctx, page, s, sw, dialog } = await open(browser, { clock: true })
  await sw.click()
  await dialog.getByRole('link', { name: 'Open and activate' }).click()
  await advance(page, 10_000)
  await dialog.getByRole('button', { name: 'Not now' }).click()
  await expect(dialog).toHaveCount(0)
  const closed = s.gets
  await advance(page, 120_000)
  expect(s.gets).toBe(closed)
  await ctx.close()
})

test('the row follows the UI language (pt-BR) and says no job, notebook or workflow in any state', async ({ browser }) => {
  const { ctx, page, row, sw } = await open(browser, { uiLang: 'pt' })
  await expect(row).toContainText('Agendamentos')
  await sw.click()
  await expect(page.getByRole('dialog', { name: 'Ativar agendamentos' })).toContainText('Executar tudo')
  await noJobWords(page)
  await ctx.close()
})

test('timeout at 5 min even when the bridge request never answers', async ({ browser }) => {
  const { ctx, page, s, sw, dialog } = await open(browser, { clock: true })
  s.hang = true
  await sw.click()
  await dialog.getByRole('link', { name: 'Open and activate' }).click()
  await expect(dialog).toContainText('Waiting for activation')
  await advance(page, 5 * 60_000 + 1000)
  await expect(dialog).toContainText("We didn't get the confirmation")
  await ctx.close()
})
