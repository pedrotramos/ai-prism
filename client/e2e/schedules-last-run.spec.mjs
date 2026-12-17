// "Meus agendamentos": the last run next to the next one, with a status you can read without color (sched-last-run-status). One schedule that last FAILED (with a reason code and a
// chat), one that last SUCCEEDED, one that never ran; the history of the first lists a failure and a success with the same dot, label, time and chat link. The dot is
// decorative (aria-hidden) and always paired with its text; its color is a theme token. pt, light and dark screenshots when SCHED_LAST_RUN_SHOTS is set.
//
//   E2E_PORT=<free port, never 4173> CI=1 npx playwright test client/e2e/schedules-last-run.spec.mjs
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { AXE_TAGS, newVariantContext, loadFixtures } from './lib.mjs'

const SESSION = loadFixtures().ids.s1
const SHOTS = process.env.SCHED_LAST_RUN_SHOTS || ''
const CAD = { freq: 'daily', hour: 8, minute: 0, tz: 'America/Sao_Paulo' }
const sched = (id, over = {}) => ({
  id, name: `Resumo ${id}`, prompt: 'p', language: null, cadence: CAD, status: 'active', disabledReason: null, nextRunAt: '2026-12-15T11:00:00.000Z',
  lastRunAt: null, lastRunStatus: null, lastRunErrorCode: null, lastRunSessionId: null, runCount: 0, unread: 0, ...over,
})
const run = (id, over = {}) => ({ id, slotAt: '2026-12-14T11:00:00.000Z', trigger: 'schedule', status: 'succeeded', errorCode: null, sessionId: null, finishedAt: '2026-12-14T11:02:00.000Z', unread: false, ...over })
const SCHEDULES = [
  sched('1', { name: 'Resumo de vendas', lastRunAt: '2026-12-14T11:00:00.000Z', lastRunStatus: 'failed', lastRunErrorCode: 'cost_cap', lastRunSessionId: SESSION, runCount: 2 }),
  sched('2', { name: 'Resumo da semana', lastRunAt: '2026-12-13T11:00:00.000Z', lastRunStatus: 'succeeded', lastRunSessionId: SESSION, runCount: 1 }),
  sched('3', { name: 'Ainda não rodou' }),
]
const RUNS = { 1: [run('a', { status: 'failed', errorCode: 'cost_cap', sessionId: SESSION }), run('b', { slotAt: '2026-12-13T11:00:00.000Z', sessionId: SESSION })] }

async function open(browser, { lang = 'en', theme = 'dark' } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.addInitScript((l) => localStorage.setItem('prism-ui-lang', l), lang)
  const page = await ctx.newPage()
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  await page.route('**/api/schedules/grant', (r) => json(r, { state: 'active', capability: 'ok' }))
  await page.route(/\/api\/schedules(\/.*)?$/, (r) => {
    const path = new URL(r.request().url()).pathname
    if (path === '/api/schedules/grant') return r.fallback()
    if (path === '/api/schedules') return json(r, { schedules: SCHEDULES })
    if (path === '/api/schedules/unread') return json(r, { sessionIds: [], count: 0 })
    const m = /^\/api\/schedules\/(\d+)\/runs$/.exec(path)
    if (m) return json(r, { runs: RUNS[m[1]] ?? [] })
    return json(r, { ok: true })
  })
  await page.goto('/#/schedules')
  await expect(page.getByTestId('schedule-row')).toHaveCount(3)
  return { ctx, page, rows: page.getByTestId('schedule-row') }
}

const toneColor = (page, token) => page.evaluate((t) => { const e = document.createElement('i'); e.style.color = `var(${t})`; document.body.appendChild(e); const c = getComputedStyle(e).color; e.remove(); return c }, token)
const dotColor = (loc) => loc.evaluate((e) => getComputedStyle(e).backgroundColor)

test('the card: next run and last run on two aligned lines; the status is a dot AND a word, red for a failure with its reason and chat, green for a success, none when it never ran', async ({ browser }) => {
  const { ctx, page, rows } = await open(browser)
  const failed = rows.nth(0)
  await expect(failed.getByTestId('schedule-next-run')).toContainText('Next run:')
  const last = failed.getByTestId('schedule-last-run')
  await expect(last).toContainText('Last run:')
  await expect(last.locator('time')).toHaveAttribute('datetime', '2026-12-14T11:00:00.000Z')
  await expect(last.locator('time')).toHaveText(/Dec/)
  // the same date format as the next run
  const shape = (s) => s.replace(/^\p{L}+\.?,/u, 'W,').replace(/\d+/g, '#')
  expect(shape(await last.locator('time').innerText())).toBe(shape(await failed.getByTestId('schedule-next-run').locator('time').innerText()))
  const status = failed.getByTestId('schedule-last-status')
  await expect(status).toHaveText(/Failed/)
  await expect(status.getByTestId('run-dot')).toHaveAttribute('data-tone', 'failed')
  await expect(status.getByTestId('run-dot')).toHaveAttribute('aria-hidden', 'true')
  expect(await dotColor(status.getByTestId('run-dot'))).toBe(await toneColor(page, '--danger'))
  await expect(failed.getByTestId('schedule-last-reason')).toHaveText('It reached the cost limit for one run.')
  expect(await failed.innerText()).not.toContain('cost_cap')
  const ok = rows.nth(1)
  await expect(ok.getByTestId('schedule-last-status')).toHaveText(/Success/)
  await expect(ok.getByTestId('schedule-last-status').getByTestId('run-dot')).toHaveAttribute('data-tone', 'success')
  expect(await dotColor(ok.getByTestId('run-dot'))).toBe(await toneColor(page, '--success'))
  await expect(ok.getByTestId('schedule-last-reason')).toHaveCount(0)
  const never = rows.nth(2)
  await expect(never.getByTestId('schedule-last-run')).toContainText('Last run:')
  await expect(never.getByTestId('schedule-last-run')).toContainText('Has not run yet')
  await expect(never.getByTestId('run-dot')).toHaveCount(0)
  // the chat of the last run
  await failed.getByTestId('schedule-last-run').getByRole('button', { name: 'Open chat' }).click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${SESSION}$`))
  await ctx.close()
})

test('the history: one failure and one success, each with the dot, the word, the time and the chat link; axe clean', async ({ browser }) => {
  const { ctx, page, rows } = await open(browser)
  const row = rows.first()
  await row.getByRole('button', { name: 'History' }).click()
  const items = row.getByTestId('run-item')
  await expect(items).toHaveCount(2)
  const [bad, good] = [items.nth(0), items.nth(1)]
  await expect(bad.getByTestId('run-dot')).toHaveAttribute('data-tone', 'failed')
  await expect(bad).toContainText('Failed')
  await expect(bad.getByTestId('run-reason')).toHaveText('It reached the cost limit for one run.')
  await expect(bad.locator('time')).toHaveAttribute('datetime', '2026-12-14T11:00:00.000Z')
  await expect(bad.getByRole('button', { name: 'Open chat' })).toBeVisible()
  await expect(good.getByTestId('run-dot')).toHaveAttribute('data-tone', 'success')
  await expect(good).toContainText('Success')
  await expect(good.getByTestId('run-reason')).toHaveCount(0)
  await expect(good.getByRole('button', { name: 'Open chat' })).toBeVisible()
  const res = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
  expect(res.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([])
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`pt (${theme}): the same card and history in Portuguese`, async ({ browser }) => {
    const { ctx, page, rows } = await open(browser, { lang: 'pt', theme })
    await expect(rows.first().getByTestId('schedule-next-run')).toContainText('Próxima execução:')
    await expect(rows.first().getByTestId('schedule-last-run')).toContainText('Última execução:')
    await expect(rows.first().getByTestId('schedule-last-status')).toHaveText(/Falhou/)
    await expect(rows.nth(1).getByTestId('schedule-last-status')).toHaveText(/Sucesso/)
    await expect(rows.first().getByTestId('schedule-last-reason')).toHaveText('Atingiu o limite de custo de uma execução.')
    await expect(rows.nth(2).getByTestId('schedule-last-run')).toContainText('Ainda não executou')
    await rows.first().getByRole('button', { name: 'Histórico' }).click()
    await expect(rows.first().getByTestId('run-item')).toHaveCount(2)
    const res = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(res.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([])
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true })
      await page.setViewportSize({ width: 1100, height: 900 })
      await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
      await page.screenshot({ path: `${SHOTS}/schedules-last-run-${theme}-pt.png` })
    }
    await ctx.close()
  })
}
