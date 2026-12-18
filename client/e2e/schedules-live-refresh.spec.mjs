// live-refresh: a scheduled run that ends while the tab stays open and focused shows up with NO navigation and no reload: the nav dot, the chat row's
// dot, the card's last run (time + status), its next run and the history. Time is a fake clock; the server is stubbed and counted. Before the run is due
// the page makes no request at all.
//
//   E2E_PORT=<free port, never 4173> CI=1 npx playwright test client/e2e/schedules-live-refresh.spec.mjs
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { AXE_TAGS, newVariantContext, loadFixtures } from './lib.mjs'

const SESSION = loadFixtures().ids.s1
const T0 = Date.parse('2026-12-18T12:00:00.000Z')
const DUE = new Date(T0 + 60_000).toISOString()
const NEXT = new Date(T0 + 86_400_000 + 60_000).toISOString()
const CAD = { freq: 'daily', hour: 9, minute: 0, tz: 'America/Sao_Paulo' }
const before = { id: '1', name: 'Resumo diário', prompt: 'p', language: null, cadence: CAD, status: 'active', disabledReason: null, nextRunAt: DUE, lastRunAt: null, lastRunStatus: null, lastRunErrorCode: null, lastRunSessionId: null, runCount: 0, unread: 0 }
const after = { ...before, nextRunAt: NEXT, lastRunAt: DUE, lastRunStatus: 'succeeded', lastRunSessionId: SESSION, runCount: 1, unread: 1 }
const newRun = { id: 'r1', slotAt: DUE, trigger: 'schedule', status: 'succeeded', errorCode: null, sessionId: SESSION, finishedAt: new Date(T0 + 100_000).toISOString(), unread: true }

async function open(browser, hash) {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  await ctx.addInitScript(() => localStorage.setItem('prism-ui-lang', 'en'))
  const page = await ctx.newPage()
  const st = { ended: false, calls: [] }
  const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  await page.route('**/api/schedules/grant', (r) => json(r, { state: 'active', capability: 'ok' }))
  await page.route(/\/api\/schedules(\/.*)?$/, (r) => {
    const path = new URL(r.request().url()).pathname
    if (path === '/api/schedules/grant') return r.fallback()
    st.calls.push(`${r.request().method()} ${path}`)
    if (path === '/api/schedules') return json(r, { schedules: [st.ended ? after : before] })
    if (path === '/api/schedules/unread') return json(r, st.ended ? { sessionIds: [SESSION], count: 1 } : { sessionIds: [], count: 0 })
    if (/\/runs$/.test(path)) return json(r, { runs: st.ended ? [newRun] : [] })
    return json(r, { ok: true })
  })
  await page.clock.install({ time: T0 })
  await page.goto(hash)
  return { ctx, page, st }
}
const count = (st, re) => st.calls.filter((c) => re.test(c)).length

test('chat list: the dot appears on the nav and on the chat row when the run ends, with no navigation and no checks before it is due', async ({ browser }) => {
  const { ctx, page, st } = await open(browser, '/#/chat')
  const side = page.locator('#app-sidebar')
  await expect(side.getByRole('button', { name: /Scheduled tasks/i }).first()).toBeVisible()
  await expect(side.getByTestId('nav-unread-dot')).toHaveCount(0)
  await expect.poll(() => count(st, /GET \/api\/schedules\/unread$/)).toBeGreaterThan(0)
  const settled = st.calls.length
  await page.clock.runFor(30_000)
  expect(st.calls.length, 'nothing is due: no request').toBe(settled)
  st.ended = true
  await page.clock.runFor(60_000) // 90 s: the run was due at 60 s, the look is at 80 s
  await expect(side.getByTestId('nav-unread-dot')).toHaveCount(1)
  await expect(side.getByTestId('chat-unread-dot')).toHaveCount(1)
  await expect(page).toHaveURL(/#\/chat/)
  const looks = st.calls.length - settled
  expect(looks, 'one look (schedules + unread), not a poll').toBeLessThanOrEqual(2)
  await page.clock.runFor(5 * 60_000)
  expect(st.calls.length - settled, 'the run ended: no more looks').toBe(looks)
  const axe = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
  expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([])
  await ctx.close()
})

test('schedules page: the card (last run, status, next run) and the open history update by themselves', async ({ browser }) => {
  const { ctx, page, st } = await open(browser, '/#/schedules')
  const row = page.getByTestId('schedule-row')
  await expect(row).toHaveCount(1)
  await expect(row.getByTestId('schedule-last-status')).toHaveText('Has not run yet')
  await expect(row.getByTestId('schedule-next-run').locator('time')).toHaveAttribute('datetime', DUE)
  await row.getByRole('button', { name: 'History' }).click()
  await expect(row.getByText('No runs yet').or(row.getByTestId('run-item'))).toBeVisible()
  await expect(row.getByTestId('run-item')).toHaveCount(0)
  st.ended = true
  await page.clock.runFor(95_000)
  await expect(row.getByTestId('schedule-last-status')).toHaveText(/Success/)
  await expect(row.getByTestId('schedule-last-status').getByTestId('run-dot')).toHaveAttribute('data-tone', 'success')
  await expect(row.getByTestId('schedule-last-run').locator('time')).toHaveAttribute('datetime', DUE)
  await expect(row.getByTestId('schedule-next-run').locator('time')).toHaveAttribute('datetime', NEXT)
  await expect(row.getByTestId('run-item')).toHaveCount(1)
  await expect(row.getByTestId('unread-dot').first()).toBeVisible()
  await expect(page.locator('#app-sidebar').getByTestId('chat-unread-dot')).toHaveCount(1)
  await ctx.close()
})

test('hidden tab: nothing is requested while hidden, and it catches up when the tab is visible again', async ({ browser }) => {
  const { ctx, page, st } = await open(browser, '/#/chat')
  await expect.poll(() => count(st, /unread$/)).toBeGreaterThan(0)
  const setHidden = (h) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') })
      document.dispatchEvent(new Event('visibilitychange'))
    }, h)
  await setHidden(true)
  const settled = st.calls.length
  st.ended = true
  await page.clock.runFor(5 * 60_000)
  expect(st.calls.length).toBe(settled)
  await setHidden(false)
  await expect(page.locator('#app-sidebar').getByTestId('nav-unread-dot')).toHaveCount(1)
  await ctx.close()
})
