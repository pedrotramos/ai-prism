// sched-resume-grant: resuming a paused schedule with no usable authorization asks for it. "Turn off" deletes the grant; the next "Resume" of a schedule the user had paused
// must open the same authorization window (cancel or failure keeps it paused and says why; success resumes it), and a stale client view is caught by the server's
// 409 grant_required. With an active grant Resume is one click and no window. The routes are stubbed (the server rule is proven in server/domains/schedules/routes/schedulesOwner.test.ts).
//
//   E2E_PORT=<free port, never 4173> CI=1 npx playwright test client/e2e/schedules-resume-grant.spec.mjs
//   SCHED_RESUME_SHOTS=<dir> also writes the pt light/dark screenshots
import { test, expect } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import AxeBuilder from '@axe-core/playwright'
import { newVariantContext, AXE_TAGS } from './lib.mjs'

const SHOTS = process.env.SCHED_RESUME_SHOTS || ''
const GRANT = (over = {}) => ({ state: 'none', capability: 'ok', ...over })
const sched = (id, over = {}) => ({
  id, name: `Bitcoin ${id}`, prompt: 'Price?', language: null, cadence: { freq: 'hourly', minute: 0, tz: 'America/Sao_Paulo' }, status: 'active', disabledReason: null,
  nextRunAt: '2026-12-21T18:00:00.000Z', lastRunAt: null, lastRunStatus: null, runCount: 0, unread: 0, ...over,
})
const windowPage = (tab, how) => {
  const msg = how.startsWith('fail:') ? { ok: false, code: how.slice(5) } : { ok: true, code: null }
  const body =
    how === 'close'
      ? '<script>window.close()</script>'
      : `<p>Connecting…</p><script>try{var c=new BroadcastChannel('aiprism-grant');c.postMessage(${JSON.stringify({ type: 'aiprism-grant', tabId: tab, ...msg })});c.close()}catch(e){};window.close()</script>`
  return `<!doctype html><title>stub</title>${body}`
}

async function open(browser, { theme = 'light', uiLang = 'pt', grant = GRANT({ state: 'active' }), schedules = [], window: how = 'ok', blockWindow = false, staleView = false, holdResume = false } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.addInitScript((l) => localStorage.setItem('prism-ui-lang', l), uiLang)
  if (blockWindow) await ctx.addInitScript(() => (window.open = () => null))
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const s = { grant, starts: 0, resumes: [], resumeReleases: [], deletes: 0, schedules: structuredClone(schedules), window: how }
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  await page.route('**/api/me', (r) => json(r, { email: 'ceo@example.com', isAdmin: false }))
  await ctx.route('**/api/schedules/grant**', async (r) => {
    const req = r.request()
    const u = new URL(req.url())
    if (u.pathname === '/api/schedules/grant/start') {
      s.starts++
      if (s.window === 'ok') s.grant = GRANT({ state: 'active' })
      return r.fulfill({ status: 200, contentType: 'text/html', body: windowPage(u.searchParams.get('tab') ?? '', s.window) })
    }
    if (req.method() === 'DELETE') {
      s.deletes++
      s.grant = GRANT()
      return json(r, s.grant) // the paused_user ones stay paused_user; only the active ones would pause as the system's
    }
    return json(r, staleView ? GRANT({ state: 'active' }) : s.grant)
  })
  await page.route(/\/api\/schedules(\/(?!grant|proposals).*)?$/, async (r) => {
    const req = r.request()
    const path = new URL(req.url()).pathname
    if (req.method() === 'GET') {
      if (path === '/api/schedules') return json(r, { schedules: s.schedules })
      if (path === '/api/schedules/unread') return json(r, { sessionIds: [], count: 0 })
      return json(r, { runs: [] })
    }
    const m = path.match(/^\/api\/schedules\/(\d+)\/resume$/)
    if (m) {
      s.resumes.push({ id: m[1], grant: s.grant.state })
      if (holdResume) await new Promise((resolve) => s.resumeReleases.push(resolve))
      if (s.grant.state !== 'active') return json(r, { error: 'grant_required', code: 'grant_required' }, 409) // what the server answers
      Object.assign(s.schedules.find((x) => x.id === m[1]), { status: 'active', nextRunAt: '2026-12-21T18:00:00.000Z' })
    }
    return json(r, { ok: true })
  })
  await page.goto('/#/schedules')
  await expect(page.getByTestId('schedule-row').first()).toBeVisible()
  return { ctx, page, s, errors }
}
const shot = async (page, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.waitForTimeout(700)
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}
async function axeClean(page, label) {
  await page.waitForTimeout(400)
  const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
  expect(r.violations.map((v) => v.id), label).toEqual([])
}
const PAUSED = () => [sched('1', { status: 'paused_user', nextRunAt: null }), sched('2')]
const turnOff = async (page, uiLang = 'pt') => {
  await page.getByRole('button', { name: uiLang === 'pt' ? 'Desativar agendamentos' : 'Turn off schedules' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: uiLang === 'pt' ? 'Desativar' : 'Turn off', exact: true }).click()
}
const row = (page) => page.getByTestId('schedule-row').first()

test('Turn off, then Resume: the authorization opens; Cancel keeps it paused with a reason; then it succeeds and the schedule resumes (pt, light and dark, axe clean)', async ({ browser }) => {
  for (const theme of ['light', 'dark']) {
    const { ctx, page, s, errors } = await open(browser, { theme, schedules: PAUSED(), window: 'close' })
    await expect(row(page).getByTestId('schedule-resume-hint')).toHaveCount(0) // active grant: nothing to warn about yet
    await turnOff(page)
    await expect.poll(() => s.deletes).toBe(1)
    await expect(row(page).getByTestId('schedule-resume-hint')).toContainText('vamos pedir sua autorização de novo')
    await shot(page, `pt-${theme}-1-after-turn-off-hint`)
    await axeClean(page, `${theme} hint`)

    // Cancel (the window closes with no answer): the schedule stays paused and the row says why
    const popup = page.waitForEvent('popup')
    await row(page).getByTestId('schedule-resume').click()
    await popup
    expect(s.resumes).toHaveLength(0) // no resume request before the authorization
    await expect(row(page).getByTestId('schedule-resume-auth')).toContainText('continua pausada')
    await expect(row(page).getByTestId('schedule-state')).toContainText('Pausad')
    await shot(page, `pt-${theme}-2-cancelled-stays-paused`)
    await axeClean(page, `${theme} cancelled`)

    // success: the window answers, THEN the resume goes out and the row is active
    s.window = 'ok'
    const popup2 = page.waitForEvent('popup')
    await row(page).getByTestId('schedule-resume').click()
    await popup2
    await expect.poll(() => s.resumes.length).toBe(1)
    expect(s.resumes[0]).toEqual({ id: '1', grant: 'active' })
    await expect(row(page).getByTestId('schedule-state')).toContainText('Ativ')
    await expect(row(page).getByTestId('schedule-resume-auth')).toHaveCount(0)
    await shot(page, `pt-${theme}-3-resumed`)
    expect(errors).toEqual([])
    await ctx.close()
  }
})

test('with an active grant Resume is one click: no window, one request', async ({ browser }) => {
  const { ctx, page, s } = await open(browser, { schedules: PAUSED() })
  let popups = 0
  ctx.on('page', () => popups++)
  await row(page).getByTestId('schedule-resume').click()
  await expect.poll(() => s.resumes.length).toBe(1)
  await expect(row(page).getByTestId('schedule-state')).toContainText('Ativ')
  expect(s.starts).toBe(0)
  expect(popups).toBe(0)
  await ctx.close()
})

test('after authorization succeeds, a pending resume cannot be triggered twice', async ({ browser }) => {
  const { ctx, page, s } = await open(browser, { schedules: PAUSED(), grant: GRANT(), window: 'ok', holdResume: true })
  try {
    const button = row(page).getByTestId('schedule-resume')
    const popup = page.waitForEvent('popup')
    await button.click()
    await popup
    await expect.poll(() => s.resumes.length).toBe(1)
    await expect(page.getByTestId('grant-banner')).toHaveCount(0)
    if (await button.isEnabled()) await button.click()
    await expect.poll(() => s.resumes.length).toBe(1)
  } finally {
    for (const release of s.resumeReleases) release()
    await ctx.close()
  }
})

test('a stale view (the page thinks the grant is active, the server says grant_required): the authorization starts and the schedule stays paused if the window is blocked', async ({ browser }) => {
  const { ctx, page, s } = await open(browser, { schedules: PAUSED(), grant: GRANT(), staleView: true, blockWindow: true })
  await row(page).getByTestId('schedule-resume').click()
  await expect.poll(() => s.resumes.length).toBe(1)
  await expect(row(page).getByTestId('schedule-resume-auth')).toContainText('bloqueou')
  await expect(row(page).getByTestId('schedule-state')).toContainText('Pausad')
  await ctx.close()
})

test('a blocked stale-view authorization returns and resumes the pending schedule after same-tab authorization', async ({ browser }) => {
  const { ctx, page, s } = await open(browser, { schedules: PAUSED(), grant: GRANT(), staleView: true, blockWindow: true })
  try {
    await page.route('**/api/schedules/grant/start**', async (route) => {
      s.starts++
      s.grant = GRANT({ state: 'active' })
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><script>location.replace("/#/schedules")</script>' })
    })
    const button = row(page).getByTestId('schedule-resume')
    await button.click()
    await expect.poll(() => s.resumes.length).toBe(1)
    await expect(row(page).getByTestId('schedule-resume-auth')).toContainText('bloqueou')
    const returned = page.waitForURL('**/#/schedules')
    await button.click()
    await returned
    await expect.poll(() => s.starts).toBe(1)
    await expect(row(page).getByTestId('schedule-state')).toContainText('Ativ')
  } finally {
    await ctx.close()
  }
})

test('an authorization the provider refuses keeps the schedule paused, says why, and sends no resume (denied, then a mismatch)', async ({ browser }) => {
  for (const [how, want] of [['fail:denied', 'continua pausada'], ['fail:grant_identity_mismatch', 'não é a mesma']]) {
    const { ctx, page, s } = await open(browser, { schedules: PAUSED(), grant: GRANT(), window: how })
    const popup = page.waitForEvent('popup')
    await row(page).getByTestId('schedule-resume').click()
    await popup
    await expect(row(page).getByTestId('schedule-resume-auth')).toContainText(want)
    await expect(row(page).getByTestId('schedule-state')).toContainText('Pausad')
    expect(s.resumes).toHaveLength(0)
    expect(s.starts).toBe(1)
    await ctx.close()
  }
})

test('the hint and the messages exist in en and es too', async ({ browser }) => {
  for (const [uiLang, hint] of [['en', 'Resuming will ask for your authorization again.'], ['es', 'te pediremos de nuevo tu autorización']]) {
    const { ctx, page } = await open(browser, { uiLang, schedules: PAUSED(), grant: GRANT() })
    await expect(row(page).getByTestId('schedule-resume-hint')).toContainText(hint)
    await ctx.close()
  }
})
