// The capability-off matrix, browser rows (D60.4, runner-t7): whatever state GET /api/oauth-connection answers (or if it fails), the shell
// loads, a chat works, and the account menu says explicitly why the budget is not shown. page.route plays each state.
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const reasons = (offline, budget) => ({ offline_schedules: { available: false, reason: offline }, budget_usage: { available: false, reason: budget } })
const view = (org, user, r, over = {}) => ({ org, user, features: reasons(r, r), ...over })

const STATES = {
  'shipped (unsupported)': { body: view('disabled', 'not_consented', 'unsupported'), reason: 'unsupported', hidden: true },
  'admin switch off': { body: view('disabled', 'not_consented', 'disabled'), reason: 'disabled', hidden: true },
  'enabled, feature not chosen': { body: view('ready', 'not_consented', 'feature_off', { orgCode: 'unverified' }), reason: 'feature_off', hidden: true },
  'enabled with no env': { body: view('not_configured', 'not_consented', 'not_configured', { orgCode: 'missing_client_id' }), reason: 'not_configured', hidden: true },
  'token endpoint failing': { body: view('unreachable', 'not_consented', 'unreachable', { orgCode: 'http_5xx' }), reason: 'unreachable', copy: /OAuth connection is not working/ },
  'not authorized yet': { body: view('ready', 'not_consented', 'not_consented'), reason: 'not_consented', copy: /authorize the AI Prism OAuth connection/, action: 'Authorize' },
  'authorization refused': { body: view('ready', 'refused', 'refused', { userCode: 'invalid_grant' }), reason: 'refused', copy: /expired or was revoked/, action: 'Authorize again' },
}

async function open(browser, answer, hash = `/#/chat/${ids.s1}`) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.addInitScript(() => { globalThis.__AI_PRISM_OAUTH_UI__ = true }) // D67: the UI is off by default in 2.0.0
  const errors = []
  let calls = 0
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/api/oauth-connection', (r) => {
    calls++
    return answer === 'http500'
      ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal_error"}' })
      : answer === 'garbage'
        ? r.fulfill({ status: 200, contentType: 'application/json', body: '{"nonsense":true}' })
        : r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) })
  })
  await page.route('**/api/admins', (r) => r.fulfill({ json: { owner: 'owner@example.com', admins: [] } }))
  await page.route('**/api/admins/candidates', (r) => r.fulfill({ json: { candidates: [] } }))
  await page.goto(hash)
  return { ctx, page, errors, calls: () => calls }
}
const menu = async (page) => {
  await page.locator('#app-sidebar [data-user-menu-trigger]').click()
  return page.getByRole('menu', { name: 'Account menu' }).first()
}

for (const [name, s] of Object.entries(STATES)) {
  test(`${name}: the shell loads, the menu names the reason`, async ({ browser }) => {
    const { ctx, page, errors } = await open(browser, s.body)
    await expect(page.locator('#app-sidebar')).toBeVisible()
    await menu(page)
    const notice = page.getByTestId('oauth-budget-notice')
    if (s.hidden) {
      // D63: while the admin has not configured the connection, the user sees no budget element at all
      await expect(page.getByRole('menuitem', { name: 'Settings' })).toBeVisible()
      await expect(notice).toHaveCount(0)
      await expect(page.getByRole('menu', { name: 'Account menu' }).first()).not.toContainText(/budget/i)
      expect(errors).toEqual([])
      await ctx.close()
      return
    }
    await expect(notice).toHaveAttribute('data-reason', s.reason)
    await expect(notice).toContainText(s.copy)
    if (s.action) await expect(notice.getByRole('menuitem', { name: s.action })).toBeVisible()
    else await expect(notice.getByRole('menuitem')).toHaveCount(0)
    expect(errors).toEqual([])
    await ctx.close()
  })
}

for (const answer of ['http500', 'garbage']) {
  test(`a ${answer} answer still renders the shell and the unreachable notice`, async ({ browser }) => {
    const { ctx, page, errors } = await open(browser, answer)
    await expect(page.locator('#app-sidebar')).toBeVisible()
    await menu(page)
    await expect(page.getByTestId('oauth-budget-notice')).toHaveAttribute('data-reason', 'unreachable')
    await expect(page.getByTestId('oauth-budget-notice')).toContainText(/OAuth connection is not working/)
    expect(errors).toEqual([])
    await ctx.close()
  })
}

test('a chat works while the connection is broken, and nothing asked for the connection before the menu opened', async ({ browser }) => {
  const { ctx, page, calls } = await open(browser, STATES['token endpoint failing'].body, '/#/chat')
  await sendPrompt(page, 'Revenue by region?')
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate((sid) => window.__sse.push({ type: 'meta', sessionId: sid, isNew: true }), ids.s2)
  await page.evaluate(() => window.__sse.push({ type: 'token', value: 'Resposta do chat sem conexão.' }))
  await expect(page.locator('[data-msg-role="assistant"] .prose-chat').last()).toContainText('Resposta do chat sem conexão.')
  expect(calls(), 'login and chat never ask for the OAuth connection').toBe(0)
  await ctx.close()
})

test('no polling: opening the menu asks once, and waiting asks no more', async ({ browser }) => {
  const { ctx, page, calls } = await open(browser, STATES['token endpoint failing'].body)
  await expect(page.locator('#app-sidebar')).toBeVisible()
  expect(calls()).toBe(0)
  await menu(page)
  await expect(page.getByTestId('oauth-budget-notice')).toBeVisible()
  await page.waitForTimeout(2500)
  expect(calls()).toBe(1)
  await ctx.close()
})

test('an admin sees the "not working" line with a way to the admin panel; the line is absent while the connection is off', async ({ browser }) => {
  const broken = await open(browser, STATES['token endpoint failing'].body)
  await menu(broken.page)
  await expect(broken.page.getByTestId('oauth-admin-line')).toContainText(/enabled but not working/)
  await broken.page.getByTestId('oauth-admin-line').getByRole('menuitem').click()
  await expect(broken.page.getByRole('dialog')).toBeVisible()
  await expect(broken.page.getByTestId('oauth-connection-card')).toBeVisible()
  await broken.ctx.close()
  const off = await open(browser, STATES['shipped (unsupported)'].body)
  await menu(off.page)
  await expect(off.page.getByTestId('oauth-admin-line')).toHaveCount(0)
  await off.ctx.close()
})
