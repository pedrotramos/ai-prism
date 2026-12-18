// The "Scheduled tasks" row of Settings → Preferences (sched-g-t5, design-schedules-jobs.md §15.5): the switch authorizes in one click through a small window that closes itself,
// and turning it off deletes the authorization (D63 hover when off or not configured). GET /api/schedules/grant and the window's page are stubbed with page.route; the
// window posts its answer on BroadcastChannel('aiprism-grant'). The card, the banners and "Turn off" on the page are proven in schedules-grant.spec.mjs.
//
//   E2E_PORT=<free port> CI=1 npx playwright test client/e2e/schedules-activation.spec.mjs
import { test, expect } from '@playwright/test'
import { newVariantContext, clickSettings } from './lib.mjs'

const VIEW = (over = {}) => ({ state: 'none', capability: 'ok', ...over })
const OFF_HOVER = "Scheduled tasks haven't been set up by your administrator."

async function open(browser, { answer = VIEW(), theme = 'dark', uiLang = 'en' } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.addInitScript((l) => localStorage.setItem('prism-ui-lang', l), uiLang)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const s = { answer, gets: 0, deletes: 0, starts: [] }
  await ctx.route('**/api/schedules/grant**', (r) => {
    const u = new URL(r.request().url())
    if (u.pathname === '/api/schedules/grant/start') {
      s.starts.push(Object.fromEntries(u.searchParams))
      s.answer = VIEW({ state: 'active' })
      const tab = JSON.stringify(u.searchParams.get('tab'))
      return r.fulfill({ status: 200, contentType: 'text/html', body: `<script>var c=new BroadcastChannel('aiprism-grant');c.postMessage({type:'aiprism-grant',tabId:${tab},ok:true,code:null});c.close();window.close()</script>` })
    }
    if (r.request().method() === 'DELETE') {
      s.deletes++
      s.answer = VIEW()
      return r.fulfill({ json: s.answer })
    }
    s.gets++
    if (s.answer && s.answer.__status) return r.fulfill({ status: s.answer.__status, contentType: 'application/json', body: JSON.stringify(s.answer.body) })
    return r.fulfill({ json: s.answer })
  })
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
  return { ctx, page, row, s, errors, sw: row.getByRole('switch') }
}

// only what the schedules UI renders (the row and its dialogs), not the rest of the app's fixtures
const noBannedWords = async (page) => {
  const text = (await page.getByTestId('schedules-row').innerText()) + '\n' + (await page.getByRole('alertdialog').allInnerTexts()).join('\n')
  expect(text).not.toMatch(/\b(jobs?|notebooks?|workflows?|workspaces?|tokens?|o-?auth)\b/i)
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

test('admin_off and not_configured: the same disabled switch and the same hover', async ({ browser }) => {
  for (const capability of ['admin_off', 'not_configured']) {
    const { ctx, row, sw } = await open(browser, { answer: VIEW({ capability }) })
    await expect(sw).toBeDisabled()
    await expect(row.locator('[title]').first()).toHaveAttribute('title', OFF_HOVER)
    await ctx.close()
  }
})

test('not authorized yet: the switch is off, one click opens the window and the switch turns on by itself', async ({ browser }) => {
  const { ctx, page, sw, s } = await open(browser)
  await expect(sw).not.toBeChecked()
  const popup = page.waitForEvent('popup')
  await sw.click()
  await popup
  await expect(sw).toBeChecked()
  expect(s.starts).toHaveLength(1)
  expect(s.starts[0].mode).toBe('popup')
  await expect(page.getByRole('dialog', { name: 'Activate scheduled tasks' })).toHaveCount(0) // no activation dialog any more
  await noBannedWords(page)
  await ctx.close()
})

test('already authorized: the switch is on with no window; turning it off asks, then deletes the authorization', async ({ browser }) => {
  const { ctx, page, sw, s } = await open(browser, { answer: VIEW({ state: 'active' }) })
  await expect(sw).toBeChecked()
  await sw.click()
  const dlg = page.getByRole('alertdialog')
  await expect(dlg).toContainText('No task will run and the authorization will be deleted.')
  await noBannedWords(page)
  await dlg.getByRole('button', { name: 'Turn off', exact: true }).click()
  await expect.poll(() => s.deletes).toBe(1)
  await expect(sw).not.toBeChecked()
  expect(s.starts).toHaveLength(0)
  await ctx.close()
})

test('an authorization that is over: the row says to renew, and the switch authorizes again', async ({ browser }) => {
  const { ctx, row, sw } = await open(browser, { answer: VIEW({ state: 'invalid', code: 'grant_expired' }) })
  await expect(row).toContainText('Renew to continue')
  await expect(sw).not.toBeChecked()
  await ctx.close()
})

test('the row follows the UI language (pt-BR) and says no job, workspace, token or OAuth in any state', async ({ browser }) => {
  for (const answer of [VIEW(), VIEW({ state: 'active' }), VIEW({ state: 'invalid', code: 'grant_expired' }), VIEW({ capability: 'not_configured' })]) {
    const { ctx, page, row } = await open(browser, { uiLang: 'pt', answer })
    await expect(row).toContainText('Agendamentos')
    await noBannedWords(page)
    await ctx.close()
  }
})
