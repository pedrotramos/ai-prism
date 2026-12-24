// "Meus agendamentos" (#/schedules), sched-t5 (design-schedules-jobs.md 14.3 T5): one test per action and per state. The schedules API is a stateful stub
// (page.route), so each click is proven by the request it sends and by what the page then shows. The route tests and the PG test prove the server side.
//
//   E2E_PORT=<free port> CI=1 npx playwright test client/e2e/schedules-page.spec.mjs
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { AXE_TAGS, newVariantContext, loadFixtures } from './lib.mjs'

const FX = loadFixtures()
const SESSION = FX.ids.s1 // an existing chat of the fixtures: the chat a run opens
const GRANT = (over = {}) => ({ state: 'active', capability: 'ok', ...over }) // the user's offline grant (sched-g-t5); the grant banners are proven in schedules-grant.spec.mjs
const sched = (id, over = {}) => ({
  id, name: `Resumo ${id}`, prompt: 'Resuma as vendas de ontem', language: null, cadence: { freq: 'daily', hour: 8, minute: 0, tz: 'America/Sao_Paulo' }, status: 'active', disabledReason: null,
  nextRunAt: '2026-12-15T11:00:00.000Z', lastRunAt: '2026-12-14T11:00:00.000Z', lastRunStatus: 'succeeded', runCount: 2, unread: 0, ...over,
})
const run = (id, over = {}) => ({ id, slotAt: '2026-12-14T11:00:00.000Z', trigger: 'schedule', status: 'succeeded', errorCode: null, sessionId: null, finishedAt: '2026-12-14T11:02:00.000Z', unread: false, ...over })

async function open(browser, { grant = GRANT(), schedules = [sched('1')], runs = {}, unread = [], runNow = 'queued', theme = 'dark', uiLang = 'en', mobile = false, hash = '#/schedules', me = null } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile })
  await ctx.addInitScript((l) => localStorage.setItem('prism-ui-lang', l), uiLang)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const s = { schedules: structuredClone(schedules), runs: structuredClone(runs), unread: [...unread], calls: [], bodies: [], runNow }
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  if (me) await page.route('**/api/me', (r) => json(r, me))
  await page.route('**/api/schedules/grant', (r) => json(r, grant))
  await page.route(/\/api\/schedules(\/.*)?$/, (r) => {
    const req = r.request()
    const path = new URL(req.url()).pathname
    if (path === '/api/schedules/grant') return r.fallback()
    const m = req.method()
    s.calls.push(`${m} ${path.replace('/api/schedules', '') || '/'}`)
    if (m === 'GET' && path === '/api/schedules') return json(r, { schedules: s.schedules })
    if (m === 'GET' && path === '/api/schedules/unread') return json(r, { sessionIds: s.unread, count: s.unread.length })
    if (m === 'POST' && path === '/api/schedules/opened') {
      const sid = req.postDataJSON().sessionId
      s.unread = s.unread.filter((x) => x !== sid)
      for (const list of Object.values(s.runs)) for (const x of list) if (x.sessionId === sid) x.unread = false
      for (const x of s.schedules) x.unread = Object.values(s.runs[x.id] ?? []).filter((y) => y.unread).length
      return json(r, { ok: true })
    }
    const id = path.split('/')[3]
    const row = s.schedules.find((x) => x.id === id)
    if (!row) return json(r, { error: 'not_found', code: 'not_found' }, 404)
    const tail = path.split('/')[4]
    if (m === 'GET' && tail === 'runs') {
      const all = s.runs[id] ?? []
      const q = new URL(req.url()).searchParams
      const limit = Number(q.get('limit') ?? 10)
      const offset = Number(q.get('offset') ?? 0)
      s.runQueries = [...(s.runQueries ?? []), `${limit}:${offset}`]
      return json(r, { runs: all.slice(offset, offset + limit), total: all.length, limit, offset })
    }
    if (m === 'POST' && tail === 'pause') return (row.status = 'paused_user'), (row.nextRunAt = null), json(r, { ok: true })
    if (m === 'POST' && tail === 'resume') return (row.status = 'active'), (row.nextRunAt = '2026-12-15T11:00:00.000Z'), json(r, { ok: true })
    if (m === 'POST' && tail === 'run') {
      if (s.runNow === 'run_pending') return json(r, { error: 'run_pending', code: 'run_pending' }, 409)
      s.runs[id] = [run('r-new', { slotAt: '2026-12-24T12:34:00.000Z', status: 'queued' }), ...(s.runs[id] ?? [])]
      return json(r, { status: 'queued', runId: 'r-new' }, 202)
    }
    if (m === 'PATCH') {
      const b = req.postDataJSON()
      s.bodies.push(b)
      if (b.cadence?.freq === 'hourly' && s.cap) return json(r, { error: 'frequency_too_high', code: 'frequency_too_high' }, 422)
      Object.assign(row, b)
      return json(r, { schedule: row })
    }
    if (m === 'DELETE') return (s.schedules = s.schedules.filter((x) => x.id !== id)), json(r, { ok: true })
    return r.fallback()
  })
  await ctx.route('https://adb-1.example.net/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>stub</title>' }))
  await page.goto('/' + hash)
  const h1 = page.getByRole('heading', { level: 1, name: uiLang === 'en' ? 'My scheduled tasks' : 'Meus agendamentos' })
  return { ctx, page, s, errors, h1, rows: page.getByTestId('schedule-row') }
}

test('list: name, cadence in words, next run, last run status and state', async ({ browser }) => {
  const { ctx, h1, rows, errors } = await open(browser, { schedules: [sched('1'), sched('2', { name: 'Semanal', status: 'paused_user', nextRunAt: null, lastRunStatus: 'failed', cadence: { freq: 'weekly', weekday: 1, hour: 8, minute: 0, tz: 'America/Sao_Paulo' } })] })
  await expect(h1).toBeVisible()
  await expect(rows).toHaveCount(2)
  const a = rows.nth(0)
  await expect(a).toContainText('Resumo 1')
  await expect(a).toContainText('Every day at 08:00')
  await expect(a).toContainText('Next run')
  await expect(a.getByTestId('schedule-last-run')).toContainText('Last run:')
  await expect(a.getByTestId('schedule-last-status')).toHaveText('Success')
  await expect(a.getByTestId('schedule-state')).toHaveText('Active')
  const b = rows.nth(1)
  await expect(b).toContainText('Every Monday at 08:00')
  await expect(b.getByTestId('schedule-state')).toHaveText('Paused')
  await expect(b.getByTestId('schedule-last-status')).toHaveText('Failed')
  expect(errors).toEqual([])
  await ctx.close()
})

test('pause then resume', async ({ browser }) => {
  const { ctx, s, rows } = await open(browser)
  const row = rows.first()
  await row.getByRole('button', { name: 'Pause' }).click()
  await expect(row.getByTestId('schedule-state')).toHaveText('Paused')
  expect(s.calls).toContain('POST /1/pause')
  await row.getByRole('button', { name: 'Resume' }).click()
  await expect(row.getByTestId('schedule-state')).toHaveText('Active')
  expect(s.calls).toContain('POST /1/resume')
  await ctx.close()
})

test('edit: prompt and cadence are sent, and the list shows them', async ({ browser }) => {
  const { ctx, page, s, rows } = await open(browser)
  await rows.first().getByRole('button', { name: 'Edit' }).click()
  const dlg = page.getByRole('dialog', { name: 'Edit task' })
  await expect(dlg).toBeVisible()
  await dlg.getByLabel('Instructions').fill('Novo texto da tarefa')
  await dlg.getByLabel('Frequency', { exact: true }).selectOption('weekdays')
  await dlg.getByLabel('Hour', { exact: true }).selectOption('9')
  await dlg.getByRole('button', { name: 'Save' }).click()
  await expect(dlg).toBeHidden()
  expect(s.bodies).toEqual([{ prompt: 'Novo texto da tarefa', cadence: { freq: 'weekdays', hour: 9, minute: 0, tz: 'America/Sao_Paulo' } }])
  await expect(rows.first()).toContainText('Every weekday at 09:00')
  await ctx.close()
})

test('edit: no sub-hour choice exists, and a refused cadence (frequency_too_high) shows its message and keeps the dialog open', async ({ browser }) => {
  const { ctx, page, s, rows } = await open(browser)
  s.cap = true
  await rows.first().getByRole('button', { name: 'Edit' }).click()
  const dlg = page.getByRole('dialog', { name: 'Edit task' })
  const freqs = await dlg.getByLabel('Frequency', { exact: true }).locator('option').allInnerTexts()
  expect(freqs).toEqual(['Every hour', 'Every day', 'Weekdays', 'Every week', 'Every month'])
  await dlg.getByLabel('Frequency', { exact: true }).selectOption('hourly')
  await dlg.getByRole('button', { name: 'Save' }).click()
  await expect(dlg.getByRole('alert')).toContainText('once an hour')
  await expect(dlg).toBeVisible()
  await ctx.close()
})

test('delete asks first; Cancel keeps it, Delete removes it', async ({ browser }) => {
  const { ctx, page, s, rows } = await open(browser)
  await rows.first().getByRole('button', { name: 'Delete' }).click()
  const dlg = page.getByRole('alertdialog', { name: 'Delete this task?' })
  await dlg.getByRole('button', { name: 'Cancel' }).click()
  await expect(rows).toHaveCount(1)
  expect(s.calls).not.toContain('DELETE /1')
  await rows.first().getByRole('button', { name: 'Delete' }).click()
  await dlg.getByRole('button', { name: 'Delete' }).click()
  await expect(rows).toHaveCount(0)
  expect(s.calls).toContain('DELETE /1')
  await expect(page.getByText('No scheduled tasks yet')).toBeVisible()
  await ctx.close()
})

test('"Run now": a request goes out and the page says it was requested', async ({ browser }) => {
  const { ctx, page, s, rows } = await open(browser)
  await rows.first().getByRole('button', { name: 'Run now' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Run requested' })).toBeVisible()
  expect(s.calls).toContain('POST /1/run')
  await ctx.close()
})

test('"Run now" while a run is pending: 409 run_pending says so, and nothing else changes', async ({ browser }) => {
  const { ctx, page, rows } = await open(browser, { runNow: 'run_pending' })
  await rows.first().getByRole('button', { name: 'Run now' }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'already waiting' })).toBeVisible()
  await expect(rows.first().getByTestId('schedule-state')).toHaveText('Active')
  await ctx.close()
})

test('history: 10 runs per page, a Previous/Next pager, no pager for a short list', async ({ browser }) => {
  const runs = { 1: Array.from({ length: 23 }, (_, i) => run(`r${i}`, { slotAt: new Date(Date.UTC(2026, 11, 14, 11) - i * 3600_000).toISOString() })), 2: [run('x')] }
  const { ctx, s, rows } = await open(browser, { schedules: [sched('1'), sched('2')], runs })
  await rows.nth(1).getByRole('button', { name: 'History' }).click()
  await expect(rows.nth(1).getByTestId('run-item')).toHaveCount(1)
  await expect(rows.nth(1).getByTestId('runs-pager')).toHaveCount(0)
  await rows.nth(0).getByRole('button', { name: 'History' }).click()
  const items = rows.nth(0).getByTestId('run-item')
  const pager = rows.nth(0).getByTestId('runs-pager')
  await expect(items).toHaveCount(10)
  await expect(pager.getByTestId('runs-pager-status')).toHaveText('Page 1 of 3')
  await expect(pager.getByRole('button', { name: 'Previous page' })).toBeDisabled()
  await pager.getByRole('button', { name: 'Next page' }).click()
  await expect(pager.getByTestId('runs-pager-status')).toHaveText('Page 2 of 3')
  await expect(items).toHaveCount(10)
  await pager.getByRole('button', { name: 'Next page' }).click()
  await expect(pager.getByTestId('runs-pager-status')).toHaveText('Page 3 of 3')
  await expect(items).toHaveCount(3)
  await expect(pager.getByRole('button', { name: 'Next page' })).toBeDisabled()
  await pager.getByRole('button', { name: 'Previous page' }).click()
  await expect(items).toHaveCount(10)
  expect(s.runQueries).toEqual(['10:0', '10:0', '10:10', '10:20', '10:10'])
  await ctx.close()
})

test('Run now returns open history to page 1 and shows the new run', async ({ browser }) => {
  const runs = { 1: Array.from({ length: 23 }, (_, i) => run(`r${i}`, { slotAt: new Date(Date.UTC(2026, 11, 14, 11) - i * 3600_000).toISOString() })) }
  const { ctx, page, s, rows } = await open(browser, { runs })
  const row = rows.first()
  await row.getByRole('button', { name: 'History' }).click()
  const items = row.getByTestId('run-item')
  const pager = row.getByTestId('runs-pager')
  await pager.getByRole('button', { name: 'Next page' }).click()
  await expect(pager.getByTestId('runs-pager-status')).toHaveText('Page 2 of 3')
  await row.getByRole('button', { name: 'Run now' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Run requested' })).toBeVisible()
  await expect(pager.getByTestId('runs-pager-status')).toHaveText('Page 1 of 3')
  await expect(items.first().locator('time')).toHaveAttribute('datetime', '2026-12-24T12:34:00.000Z')
  expect(s.runQueries.at(-1)).toBe('10:0')
  await ctx.close()
})

test('history: each run opens its chat, and the unread dots (page, run, chat row) clear once it is opened', async ({ browser }) => {
  const runs = { 1: [run('a', { sessionId: SESSION, unread: true }), run('b', { status: 'failed', errorCode: 'dispatch_timeout' })] }
  const { ctx, page, s, rows } = await open(browser, { schedules: [sched('1', { unread: 1 })], runs, unread: [SESSION] })
  const row = rows.first()
  await expect(row.getByTestId('unread-dot')).toBeVisible()
  await row.getByRole('button', { name: 'History' }).click()
  const items = row.getByTestId('run-item')
  await expect(items).toHaveCount(2)
  await expect(items.first().getByTestId('unread-dot')).toBeVisible()
  await expect(items.nth(1)).toContainText('Failed')
  await expect(items.nth(1).getByRole('button', { name: 'Open chat' })).toHaveCount(0)
  // the chat row of the sidebar carries the dot too
  await expect(page.locator('#app-sidebar').getByTestId('chat-unread-dot')).toHaveCount(1)
  await items.first().getByRole('button', { name: 'Open chat' }).click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${SESSION}$`))
  await expect.poll(() => s.calls.includes('POST /opened')).toBe(true)
  await expect(page.locator('#app-sidebar').getByTestId('chat-unread-dot')).toHaveCount(0)
  await page.goBack()
  await expect(page.getByRole('heading', { level: 1, name: 'My scheduled tasks' })).toBeVisible()
  await expect(page.getByTestId('schedule-row').first().getByTestId('unread-dot')).toHaveCount(0)
  await ctx.close()
})

test('admin_paused is read-only: the state is shown, there is no edit, resume or run, and delete stays', async ({ browser }) => {
  const { ctx, rows } = await open(browser, { schedules: [sched('1', { status: 'paused_admin', nextRunAt: null })] })
  const row = rows.first()
  await expect(row.getByTestId('schedule-state')).toHaveText('Paused by your administrator')
  for (const n of ['Edit', 'Resume', 'Pause', 'Run now']) await expect(row.getByRole('button', { name: n })).toHaveCount(0)
  await expect(row.getByRole('button', { name: 'Delete' })).toBeVisible()
  await ctx.close()
})

test('grant states: feature_off, admin_off and not_configured (the D63 hover), none (empty state, no activation card), invalid (renew banner)', async ({ browser }) => {
  const OFF = "Scheduled tasks haven't been set up by your administrator."
  for (const over of [{ capability: 'feature_off', state: 'none' }, { capability: 'admin_off', state: 'none' }, { capability: 'not_configured', state: 'none' }]) {
    const { ctx, page, rows } = await open(browser, { grant: GRANT(over) })
    await expect(page.getByRole('heading', { level: 1, name: 'My scheduled tasks' })).toBeVisible()
    // one card per state (sched-k4 D3): the fixture user is an administrator, so "not configured" is HER setup note, never the hover as well
    const card = page.getByTestId('schedules-off')
    await expect(card).toHaveCount(1)
    if (over.capability === 'not_configured') {
      await expect(card).toContainText('the schedules setup is not finished')
      await expect(card).not.toContainText(OFF)
    } else await expect(card).toContainText(OFF)
    await expect(rows).toHaveCount(0)
    await ctx.close()
  }
  {
    const { ctx, page, rows } = await open(browser, { grant: GRANT({ state: 'none' }), schedules: [] })
    await expect(page.getByText('No scheduled tasks yet')).toBeVisible()
    await expect(page.getByTestId('schedules-activate')).toHaveCount(0)
    await expect(rows).toHaveCount(0)
    await ctx.close()
  }
  {
    const { ctx, page } = await open(browser, { grant: GRANT({ state: 'invalid', code: 'grant_expired' }) })
    await expect(page.getByRole('alert').filter({ hasText: 'the authorization expired' })).toBeVisible()
    await ctx.close()
  }
})

test('no schedules string says job, notebook or workflow, and the page is in pt', async ({ browser }) => {
  const { ctx, page, rows } = await open(browser, { uiLang: 'pt', schedules: [sched('1', { status: 'paused_admin', nextRunAt: null }), sched('2')] })
  await expect(page.getByRole('heading', { level: 1, name: 'Meus agendamentos' })).toBeVisible()
  await expect(rows.nth(1).getByRole('button', { name: 'Executar agora' })).toBeVisible()
  const text = await page.locator('main').innerText()
  expect(text).not.toMatch(/\b(jobs?|notebooks?|workflows?)\b/i)
  await ctx.close()
})

// sched-k4 D3: one card per state, in pt, light and dark (the administrator's setup note; "not paused" only with schedules); screenshots when SCHED_K4_SHOTS_DIR is set
for (const theme of ['light', 'dark']) {
  test(`sched-k4 D3: not configured, administrator, pt, ${theme}: ONE card, the "not paused" sentence only with schedules, axe clean`, async ({ browser }) => {
    for (const [name, schedules] of [['without-schedules', []], ['with-schedules', [sched('1')]]]) {
      const { ctx, page } = await open(browser, { uiLang: 'pt', theme, grant: GRANT({ capability: 'not_configured', state: 'none' }), schedules })
      const card = page.getByTestId('schedules-off')
      await expect(card).toHaveCount(1)
      await expect(card).toContainText('Para administradores')
      await expect(card).not.toContainText('Agendamentos não foram configurados pelo administrador')
      if (schedules.length) await expect(card).toContainText('não foram pausados')
      else await expect(card).not.toContainText('pausados')
      await expect(page.getByTestId('grant-admin-note')).toHaveCount(0)
      await page.waitForTimeout(400)
      const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
      expect(r.violations.map((v) => v.id)).toEqual([])
      if (process.env.SCHED_K4_SHOTS_DIR) {
        mkdirSync(process.env.SCHED_K4_SHOTS_DIR, { recursive: true })
        await page.screenshot({ path: `${process.env.SCHED_K4_SHOTS_DIR}/page-not-configured-admin-${name}-${theme}-pt.png` })
      }
      await ctx.close()
    }
    // a person (not an administrator) keeps the hover, alone
    const me = await open(browser, { uiLang: 'pt', theme, grant: GRANT({ capability: 'not_configured', state: 'none' }), schedules: [], me: { email: 'ceo@example.com', isAdmin: false } })
    await expect(me.page.getByTestId('schedules-off')).toContainText('Agendamentos não foram configurados pelo administrador.')
    if (process.env.SCHED_K4_SHOTS_DIR) await me.page.screenshot({ path: `${process.env.SCHED_K4_SHOTS_DIR}/page-not-configured-user-${theme}-pt.png` })
    await me.ctx.close()
  })
}
