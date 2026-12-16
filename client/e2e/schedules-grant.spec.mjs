// The offline grant in the browser (sched-g-t5, design-schedules-jobs.md §15.5, §15.8, §15.15): the first "Schedule" authorizes in one click through a small window that
// closes itself, a blocked or closed window is explained, the banners (expired, expiring, turned off) say what to do, "Turn off" deletes the grant, and nobody reads
// "job", "workspace", "token" or "OAuth". The server's routes are stubbed with page.route; the window's page is the stub that a real callback replaces
// (it posts {tabId, ok, code} on BroadcastChannel('aiprism-grant'), then closes). The routes' own behavior is proven in server/routes/schedulesGrant*.test.ts.
//
//   E2E_PORT=<free port, never 4173> CI=1 npx playwright test client/e2e/schedules-grant.spec.mjs
import { test, expect } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import AxeBuilder from '@axe-core/playwright'
import { loadFixtures, newVariantContext, AXE_TAGS } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const MODEL = sessionBody(ids.s1).messages[1].model
const SHOTS = process.env.SCHED_G_T5_SHOTS || ''

const GRANT = (over = {}) => ({ state: 'none', capability: 'ok', ...over })
const PROPOSAL = (over = {}) => ({
  type: 'schedule-proposal',
  proposalId: '11111111-1111-4111-8111-111111111111',
  name: 'Bitcoin price',
  prompt: 'What is the price of bitcoin now? Should I buy or sell?',
  cadence: { freq: 'hourly', minute: 0, tz: 'America/Sao_Paulo' },
  cadenceLabel: 'Every hour',
  nextRunAt: '2026-12-21T18:00:00.000Z',
  language: 'en',
  ...over,
})
const assistant = (id, content, more = {}) => ({
  id: String(id), role: 'assistant', content, attachments: null, model: MODEL, prompt_tokens: 120, completion_tokens: 80, blocks: null, tool_calls: null,
  created_at: '2026-11-17T07:09:00.000Z', media_processing: null, intent_classify: null, reasoning: null, ...more,
})
const BANNED = /\b(jobs?|notebooks?|workflows?|workspaces?|tokens?|o-?auth)\b/i

// What the window shows, per behavior: ok / fail:<code> / close (closes with no answer) / hang (stays open, as a consent page would)
const windowPage = (tab, how) => {
  const msg = how.startsWith('fail:') ? { ok: false, code: how.slice(5) } : { ok: true, code: null }
  const body =
    how === 'hang'
      ? '<p>Allow</p>'
      : how === 'close'
        ? '<script>window.close()</script>'
        : `<p>Connecting to your account…</p><script>try{var c=new BroadcastChannel('aiprism-grant');c.postMessage(${JSON.stringify({ type: 'aiprism-grant', tabId: tab, ...msg })});c.close()}catch(e){};window.close()</script>`
  return `<!doctype html><title>stub</title>${body}`
}

async function wire(ctx, page, { grant = GRANT(), window: how = 'ok', accept = { status: 201, body: { id: '5', status: 'paused_system', needsActivation: true } }, schedules = [], me = { email: 'ceo@example.com', isAdmin: false } } = {}) {
  const s = { grant, accepts: [], starts: [], deletes: 0, grantGets: 0, window: how, writes: 0, schedules: structuredClone(schedules) }
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  await ctx.route('**/api/schedules/grant**', async (r) => {
    const req = r.request()
    const u = new URL(req.url())
    if (u.pathname === '/api/schedules/grant/start') {
      s.starts.push(Object.fromEntries(u.searchParams))
      if (u.searchParams.get('mode') === 'redirect') {
        s.grant = GRANT({ state: 'active' })
        return r.fulfill({ status: 302, headers: { location: `/?schedules_grant=ok${u.searchParams.get('return') ?? ''}` }, body: '' })
      }
      if (s.window === 'ok') {
        s.grant = GRANT({ state: 'active' })
        // what the real callback does: the schedules the lack of a grant paused resume
        for (const x of s.schedules) if (x.status === 'paused_system' && x.disabledReason === 'not_authorized') Object.assign(x, { status: 'active', disabledReason: null, nextRunAt: '2026-12-21T18:00:00.000Z' })
      }
      return r.fulfill({ status: 200, contentType: 'text/html', body: windowPage(u.searchParams.get('tab') ?? '', s.window) })
    }
    if (req.method() === 'DELETE') {
      s.deletes++
      s.grant = GRANT()
      for (const x of s.schedules) if (x.status === 'active') Object.assign(x, { status: 'paused_system', disabledReason: 'not_authorized', nextRunAt: null })
      return json(r, s.grant)
    }
    s.grantGets++
    if (s.grant === 'fail') return json(r, { error: 'internal_error', code: 'internal_error' }, 500)
    return json(r, s.grant)
  })
  await page.route('**/api/schedules/proposals/accept', (r) => {
    s.accepts.push(JSON.parse(r.request().postData() || '{}'))
    // what the server saves: active with a grant, else paused for lack of one
    if (accept.status === 201) s.schedules.push(sched('9', s.grant.state === 'active' ? {} : { status: 'paused_system', disabledReason: 'not_authorized', nextRunAt: null }))
    return json(r, accept.body, accept.status)
  })
  await page.route('**/api/me', (r) => json(r, me))
  await page.route(/\/api\/schedules(\/(?!grant|proposals).*)?$/, (r) => {
    const req = r.request()
    const path = new URL(req.url()).pathname
    if (req.method() !== 'GET') {
      s.writes++
      return json(r, { ok: true })
    }
    if (path === '/api/schedules') return json(r, { schedules: s.schedules })
    if (path === '/api/schedules/unread') return json(r, { sessionIds: [], count: 0 })
    return json(r, { runs: [] })
  })
  return s
}

async function openCard(browser, opts = {}) {
  const { theme = 'dark', uiLang = 'en', blockWindow = false, block = PROPOSAL(), ...wireOpts } = opts
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.addInitScript((l) => localStorage.setItem('prism-ui-lang', l), uiLang)
  if (blockWindow) await ctx.addInitScript(() => (window.open = () => null))
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const s = await wire(ctx, page, wireOpts)
  const body = sessionBody(ids.s3)
  body.messages = [body.messages[0], assistant(920, 'Here is the proposal.\n\n{{block:0}}', { blocks: [block] })]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  await page.goto(`/#/chat/${ids.s3}`)
  const card = page.getByTestId('schedule-proposal')
  await expect(card).toBeVisible()
  return { ctx, page, card, s, errors }
}
const shot = async (page, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.waitForTimeout(700)
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}
const SCHEDULE = /^Schedule$/
const AUTHORIZE = /^Authorize$/

test('the first "Schedule" opens one window inside the click, the window answers, and the card says Scheduled', async ({ browser }) => {
  const { ctx, page, card, s, errors } = await openCard(browser)
  await expect(card.getByTestId('schedule-grant-consent')).toContainText('you let')
  expect(s.accepts).toHaveLength(0)
  const popup = page.waitForEvent('popup')
  await card.getByRole('button', { name: SCHEDULE }).click()
  const win = await popup
  expect(win.url()).toContain('/api/schedules/grant/start')
  await expect(card.getByRole('status')).toContainText(/Scheduled\./)
  await expect(card).toContainText('My scheduled tasks')
  await expect(card.getByRole('button', { name: 'View schedules' })).toBeVisible()
  expect(s.accepts).toHaveLength(1)
  expect(s.starts).toHaveLength(1)
  expect(s.starts[0].mode).toBe('popup')
  expect(s.starts[0].return).toMatch(/^#\/chat\//)
  expect(s.starts[0].tab).toMatch(/^[A-Za-z0-9_-]{6,40}$/)
  expect(errors).toEqual([])
  await ctx.close()
})

test('an active grant: no window, no small print, "Scheduled" at once', async ({ browser }) => {
  const { ctx, page, card, s } = await openCard(browser, { grant: GRANT({ state: 'active' }), accept: { status: 201, body: { id: '6', status: 'active', needsActivation: false } } })
  await expect(card.getByRole('button', { name: SCHEDULE })).toBeEnabled()
  await expect(card.getByTestId('schedule-grant-consent')).toHaveCount(0)
  let popups = 0
  page.on('popup', () => popups++)
  await card.getByRole('button', { name: SCHEDULE }).click()
  await expect(card.getByRole('status')).toContainText(/Scheduled\./)
  expect(popups).toBe(0)
  expect(s.starts).toHaveLength(0)
  await ctx.close()
})

test('the window is blocked: it says so, [Authorize] opens it again, and then goes back and forth in this tab to the same chat with the schedule saved', async ({ browser }) => {
  const { ctx, page, card, s } = await openCard(browser, { blockWindow: true })
  await card.getByRole('button', { name: SCHEDULE }).click()
  await expect(card.getByRole('alert').or(card.getByRole('status')).first()).toContainText('Your browser blocked the authorization window.')
  expect(s.accepts).toHaveLength(1)
  await card.getByRole('button', { name: AUTHORIZE }).click() // still blocked: the same tab, redirect mode
  await expect.poll(() => s.starts.map((x) => x.mode)).toEqual(['redirect'])
  expect(s.starts[0].return).toMatch(/^#\/chat\//)
  await expect(page).toHaveURL(new RegExp(`#/chat/${ids.s3}`))
  await expect(page.getByTestId('schedule-proposal').getByRole('status')).toContainText(/Scheduled\./)
  expect(s.accepts).toHaveLength(1) // it was saved before the trip and not again after
  await ctx.close()
})

test('the window is closed by the user: the saved-and-waiting copy, and [Authorize] finishes it without a second schedule', async ({ browser }) => {
  const { ctx, page, card, s } = await openCard(browser, { window: 'close' })
  await card.getByRole('button', { name: SCHEDULE }).click()
  await expect(card).toContainText("We didn't finish the authorization. The schedule is saved and starts as soon as you authorize.", { timeout: 15_000 })
  s.window = 'ok'
  const popup = page.waitForEvent('popup')
  await card.getByRole('button', { name: AUTHORIZE }).click()
  await popup
  await expect(card.getByRole('status')).toContainText(/Scheduled\./)
  expect(s.accepts).toHaveLength(1)
  await ctx.close()
})

test('a window that stays open (a consent page) says "Confirm in the window that opened."', async ({ browser }) => {
  const { ctx, card } = await openCard(browser, { window: 'hang' })
  await card.getByRole('button', { name: SCHEDULE }).click()
  await expect(card).toContainText('Authorizing…')
  await expect(card).toContainText('Confirm in the window that opened.', { timeout: 20_000 })
  await ctx.close()
})

test('the window refuses (another account): the card explains and offers [Authorize]', async ({ browser }) => {
  const { ctx, card } = await openCard(browser, { window: 'fail:grant_identity_mismatch' })
  await card.getByRole('button', { name: SCHEDULE }).click()
  await expect(card).toContainText('is not the one signed in', { timeout: 15_000 })
  await expect(card.getByRole('button', { name: AUTHORIZE })).toBeVisible()
  await ctx.close()
})

test('the card says what a scheduled run does not do, before "Schedule"', async ({ browser }) => {
  const { ctx, card } = await openCard(browser)
  await expect(card.getByTestId('schedule-grant-scope')).toContainText('do not generate images')
  await ctx.close()
})

test('the card and its copy have no job, notebook, workflow, workspace, token or OAuth word, in pt, en and es', async ({ browser }) => {
  for (const uiLang of ['pt', 'en', 'es']) {
    const { ctx, page, card } = await openCard(browser, { uiLang, window: 'close', blockWindow: false })
    await card.getByRole('button').last().click()
    await expect(card.getByRole('button').first()).toBeVisible()
    await page.waitForTimeout(300)
    expect(await card.innerText(), uiLang).not.toMatch(BANNED)
    await ctx.close()
  }
})

test('the card has no accessibility violations before and after, in dark and light', async ({ browser }) => {
  for (const theme of ['dark', 'light']) {
    const { ctx, page, card } = await openCard(browser, { theme })
    await page.waitForTimeout(700)
    const before = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(before.violations.map((v) => v.id), `${theme} before`).toEqual([])
    await shot(page, `card-${theme}-en-before`)
    await card.getByRole('button', { name: SCHEDULE }).click()
    await expect(card.getByRole('status')).toContainText(/Scheduled\./)
    const after = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(after.violations.map((v) => v.id), `${theme} after`).toEqual([])
    await ctx.close()
  }
})

// ---- the page: banners per state, and "Turn off" -----------------------------------------------------------------------------------------------------
const sched = (id, over = {}) => ({
  id, name: `Bitcoin ${id}`, prompt: 'Price?', language: null, cadence: { freq: 'hourly', minute: 0, tz: 'America/Sao_Paulo' }, status: 'active', disabledReason: null,
  nextRunAt: '2026-12-21T18:00:00.000Z', lastRunAt: null, lastRunStatus: null, runCount: 0, unread: 0, ...over,
})
async function openPage(browser, { theme = 'dark', uiLang = 'en', schedules = [sched('1')], ...wireOpts } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.addInitScript((l) => localStorage.setItem('prism-ui-lang', l), uiLang)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const s = await wire(ctx, page, { schedules, ...wireOpts })
  await page.goto('/#/schedules')
  await expect(page.getByTestId('schedules-page')).toBeVisible()
  return { ctx, page, s, errors, banner: page.getByTestId('grant-banner') }
}
const PAUSED = [sched('1', { status: 'paused_system', disabledReason: 'grant_expired', nextRunAt: null })]

test('first confirm ends with the schedule ACTIVE: saved paused for lack of a grant, resumed by the window\'s callback, listed as active', async ({ browser }) => {
  const { ctx, page, card, s } = await openCard(browser)
  const popup = page.waitForEvent('popup')
  await card.getByRole('button', { name: SCHEDULE }).click()
  await popup
  await expect(card.getByRole('status')).toContainText(/Scheduled\./)
  expect(s.schedules.map((x) => x.status)).toEqual(['active'])
  await card.getByRole('button', { name: 'View schedules' }).click()
  await expect(page.getByTestId('schedule-row')).toHaveCount(1)
  await expect(page.getByTestId('schedule-state')).toContainText('Active')
  await ctx.close()
})

test('a system-paused row while the authorization is not active offers [Authorize], not Resume', async ({ browser }) => {
  for (const grant of [GRANT(), GRANT({ state: 'invalid', code: 'grant_expired' })]) {
    const { ctx, page, s } = await openPage(browser, { grant, schedules: [sched('1', { status: 'paused_system', disabledReason: 'not_authorized', nextRunAt: null }), sched('2', { status: 'paused_user', nextRunAt: null })] })
    const rows = page.getByTestId('schedule-row')
    await expect(rows.nth(0).getByRole('button', { name: 'Resume' })).toHaveCount(0)
    await expect(rows.nth(0).getByRole('button', { name: 'Authorize' })).toBeVisible()
    await expect(rows.nth(0)).toContainText('Waiting for your authorization')
    await expect(rows.nth(0)).not.toContainText('Resume it')
    await expect(rows.nth(1).getByRole('button', { name: 'Resume' })).toBeVisible() // her own pause is hers to undo
    const popup = page.waitForEvent('popup')
    await rows.nth(0).getByRole('button', { name: 'Authorize' }).click()
    await popup
    await expect(rows.nth(0).getByTestId('schedule-state')).toContainText('Active')
    expect(s.starts).toHaveLength(1)
    await ctx.close()
  }
})

test('with an active grant a system-paused row (the failure threshold) can still be resumed', async ({ browser }) => {
  const { ctx, page } = await openPage(browser, { grant: GRANT({ state: 'active' }), schedules: [sched('1', { status: 'paused_system', disabledReason: 'consecutive_failures', nextRunAt: null })] })
  await expect(page.getByTestId('schedule-row').getByRole('button', { name: 'Resume' })).toBeVisible()
  await expect(page.getByTestId('schedule-row').getByRole('button', { name: 'Authorize' })).toHaveCount(0)
  await ctx.close()
})

test('banner: expired, revoked, or a changed integration pauses the schedules and offers [Renew], which opens the window', async ({ browser }) => {
  for (const code of ['grant_expired', 'grant_revoked', 'grant_undecryptable', 'grant_identity_mismatch']) {
    const { ctx, page, s, banner } = await openPage(browser, { grant: GRANT({ state: 'invalid', code }), schedules: PAUSED })
    await expect(banner).toContainText('Your schedules are paused because the authorization expired. Renew to continue.')
    await expect(banner).toHaveAttribute('data-kind', 'renew')
    const popup = page.waitForEvent('popup')
    await banner.getByRole('button', { name: 'Renew', exact: true }).click()
    await popup
    await expect(banner).toHaveCount(0)
    expect(s.starts[0].mode).toBe('popup')
    expect(s.starts[0].return).toBe('#/schedules')
    await ctx.close()
  }
})

test('banner: expiring shows only for a known sessionExpiresAt, with the days left', async ({ browser }) => {
  const soon = new Date(Date.now() + 9.5 * 86_400_000).toISOString()
  const a = await openPage(browser, { grant: GRANT({ state: 'expiring', sessionExpiresAt: soon }) })
  await expect(a.banner).toContainText('Your authorization for schedules expires in 10 days.')
  await expect(a.banner.getByRole('button', { name: 'Renew now' })).toBeVisible()
  await a.ctx.close()
  const b = await openPage(browser, { grant: GRANT({ state: 'expiring' }) })
  await expect(b.page.getByTestId('schedule-row')).toBeVisible()
  await expect(b.banner).toHaveCount(0) // D-6: no cap by default, so no yearly warning
  await b.ctx.close()
})

test('banner: owner_inactive and app_access_revoked show no banner (nobody to click it); an active grant shows none either', async ({ browser }) => {
  for (const grant of [GRANT({ state: 'invalid', code: 'owner_inactive' }), GRANT({ state: 'invalid', code: 'app_access_revoked' }), GRANT({ state: 'active' })]) {
    const { ctx, page, banner } = await openPage(browser, { grant })
    await expect(page.getByTestId('schedule-row')).toBeVisible()
    await expect(banner).toHaveCount(0)
    await ctx.close()
  }
})

test('not configured: the page is disabled with the administrator hover, and nothing blames the user', async ({ browser }) => {
  for (const grant of [GRANT({ capability: 'not_configured' }), GRANT({ state: 'invalid', code: 'oauth_not_configured' })]) {
    const { ctx, page, banner } = await openPage(browser, { grant, schedules: [] })
    await expect(page.getByTestId('schedules-off')).toContainText("Scheduled tasks haven't been set up by your administrator.")
    await expect(banner).toHaveCount(0)
    await expect(page.getByTestId('schedules-page').getByRole('button', { name: /Renew|Authorize/ })).toHaveCount(0)
    await ctx.close()
  }
})

test('not configured, for an administrator: one note about the setup, and still no banner and no pause for the user', async ({ browser }) => {
  const { ctx, page } = await openPage(browser, { grant: GRANT({ state: 'invalid', code: 'oauth_not_configured' }), schedules: [], me: { email: 'admin@example.com', isAdmin: true } })
  await expect(page.getByTestId('grant-admin-note')).toContainText('administrator')
  await expect(page.getByTestId('grant-banner')).toHaveCount(0)
  await ctx.close()
})

test('"Turn off": confirm, DELETE, the schedules show as paused and the page offers to authorize again', async ({ browser }) => {
  const { ctx, page, s, banner } = await openPage(browser, { grant: GRANT({ state: 'active' }) })
  await page.getByRole('button', { name: 'Turn off schedules' }).click()
  const dlg = page.getByRole('alertdialog')
  await expect(dlg).toContainText('No task will run and the authorization will be deleted.')
  await dlg.getByRole('button', { name: 'Turn off', exact: true }).click()
  await expect.poll(() => s.deletes).toBe(1)
  await expect(banner).toHaveAttribute('data-kind', 'off')
  await expect(banner).toContainText('Your tasks start again when you authorize.')
  await expect(page.getByTestId('schedule-state').first()).toContainText('Paused')
  await expect(page.getByRole('button', { name: 'Turn off schedules' })).toHaveCount(0)
  await ctx.close()
})

test('the page copy has no job, notebook, workflow, workspace, token or OAuth word; banners in pt, en and es', async ({ browser }) => {
  for (const uiLang of ['pt', 'en', 'es']) {
    for (const grant of [GRANT({ state: 'invalid', code: 'grant_expired' }), GRANT({ state: 'expiring', sessionExpiresAt: new Date(Date.now() + 5 * 86_400_000).toISOString() }), GRANT()]) {
      const { ctx, page } = await openPage(browser, { uiLang, grant, schedules: PAUSED })
      await expect(page.getByTestId('grant-banner')).toBeVisible()
      expect(await page.getByTestId('schedules-page').innerText(), `${uiLang} ${grant.state}`).not.toMatch(BANNED)
      await ctx.close()
    }
  }
})

test('banners, light and dark, are accessible; pt screenshots when SCHED_G_T5_SHOTS is set', async ({ browser }) => {
  const cases = [
    ['expired', GRANT({ state: 'invalid', code: 'grant_expired' }), PAUSED],
    ['expiring', GRANT({ state: 'expiring', sessionExpiresAt: new Date(Date.now() + 9.5 * 86_400_000).toISOString() }), [sched('1')]],
    ['off', GRANT(), [sched('1', { status: 'paused_system', disabledReason: 'not_authorized', nextRunAt: null })]],
    ['not-configured', GRANT({ capability: 'not_configured' }), []],
  ]
  for (const theme of ['dark', 'light']) {
    for (const [name, grant, schedules] of cases) {
      const { ctx, page } = await openPage(browser, { theme, uiLang: 'pt', grant, schedules })
      await expect(page.getByTestId(name === 'not-configured' ? 'schedules-off' : 'grant-banner')).toBeVisible()
      await page.waitForTimeout(400)
      const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
      expect(r.violations.map((v) => v.id), `${theme} ${name}`).toEqual([])
      await shot(page, `banner-${name}-${theme}-pt`)
      await ctx.close()
    }
    const pr = await openPage(browser, { theme, uiLang: 'pt', grant: GRANT({ state: 'invalid', code: 'grant_expired' }), schedules: [sched('1', { status: 'paused_system', disabledReason: 'not_authorized', nextRunAt: null })] })
    await expect(pr.page.getByTestId('schedule-row').getByRole('button', { name: 'Autorizar' })).toBeVisible()
    await shot(pr.page, `row-authorize-${theme}-pt`)
    await pr.ctx.close()
    const c = await openCard(browser, { theme, uiLang: 'pt' })
    await shot(c.page, `card-before-${theme}-pt`)
    await c.card.getByRole('button', { name: 'Agendar', exact: true }).click()
    await expect(c.card.getByRole('status')).toContainText('Agendado.')
    await shot(c.page, `card-after-${theme}-pt`)
    await c.ctx.close()
  }
})
