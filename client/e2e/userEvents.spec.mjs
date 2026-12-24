// F5 (design-2-1 §4.10): the realtime user events. A scheduled run that finishes while the tab is open shows the toast, the unread dot and the new
// chat-list row WITHOUT a reload. A `resync` reloads the lists once. Hidden -> visible reconnects with `?after=<lastSeq>`.
// /api/events is served by page.route (a REAL EventSource parses it) and, where a test must push frames later, by a controllable EventSource in
// an init script. The rest of the server is the recorded fixtures plus the stubs below.
//
//   E2E_PORT=<free port> CI=1 npx playwright test client/e2e/userEvents.spec.mjs
import { test, expect } from '@playwright/test'
import { newVariantContext, loadFixtures } from './lib.mjs'

const FX = loadFixtures()
const NEW_CHAT = '777'
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const baseSessions = JSON.parse(FX.routes['GET /api/sessions'].body).sessions
const frame = (seq, o) => `id: ${seq}\ndata: ${JSON.stringify({ type: 'schedule_run_finished', seq, at: '2026-01-01T00:00:00.000Z', scheduleId: '3', runId: 'run-1', sessionId: NEW_CHAT, status: 'succeeded', ...o })}\n\n`

async function open(browser, { fakeEs = false } = {}) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  await ctx.addInitScript(() => localStorage.setItem('prism-ui-lang', 'en'))
  if (fakeEs) {
    await ctx.addInitScript(() => {
      window.__es = []
      window.EventSource = class {
        constructor(url) { this.url = url; this.closed = false; window.__es.push(this) }
        close() { this.closed = true }
      }
      window.__push = (o) => window.__es.filter((e) => !e.closed).forEach((e) => e.onmessage?.({ data: JSON.stringify(o) }))
    })
  }
  const page = await ctx.newPage()
  const s = { fired: false, sessionsCalls: 0, unreadCalls: 0, eventUrls: [] }
  await page.route('**/api/schedules/unread', (r) => (s.unreadCalls++, json(r, s.fired ? { sessionIds: [NEW_CHAT], count: 1 } : { sessionIds: [], count: 0 })))
  await page.route('**/api/sessions', (r) => {
    if (r.request().method() !== 'GET') return r.fallback()
    s.sessionsCalls++
    const extra = s.fired ? [{ id: NEW_CHAT, title: 'Weekly revenue digest', model: 'databricks-claude-sonnet-5-5', system_prompt: null, enabled_tools: [], created_at: '2026-12-20T10:00:00.000Z', updated_at: '2026-12-20T10:00:00.000Z', attachment_names: [] }] : []
    return json(r, { sessions: [...extra, ...baseSessions] })
  })
  return { ctx, page, s }
}

test('a finished scheduled run shows the unread dot, the bell row and the new chat row with no reload (a replayed frame never toasts)', async ({ browser }) => {
  const { ctx, page, s } = await open(browser)
  await page.route('**/api/events**', (r) => {
    s.eventUrls.push(r.request().url())
    s.fired = true
    return r.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }, body: `retry: 600000\n\n${frame(1)}data: ${JSON.stringify({ type: 'ready', v: 1, head: 1 })}\n\n` })
  })
  await page.goto('/')
  const sidebar = page.locator('#app-sidebar')
  await expect(sidebar.getByText('Weekly revenue digest')).toBeVisible()
  await expect(sidebar.getByTestId('chat-unread-dot')).toBeVisible()
  await expect(page.locator('[data-notification-badge]')).toHaveText('1') // the bell, not a toast: the frame came before `ready`, so it is history
  await expect(page.getByText('A scheduled task finished')).toHaveCount(0)
  expect(s.eventUrls.length).toBeGreaterThan(0)
  await ctx.close()
})

test('a resync reloads the chat list and the unread dots exactly once', async ({ browser }) => {
  const { ctx, page, s } = await open(browser, { fakeEs: true })
  await page.goto('/')
  await page.waitForFunction(() => window.__es.length > 0)
  await expect(page.locator('#app-sidebar')).toBeVisible()
  await page.waitForTimeout(500)
  const before = { sessions: s.sessionsCalls, unread: s.unreadCalls }
  await page.evaluate(() => window.__push({ type: 'resync', reason: 'gap' }))
  await expect.poll(() => s.sessionsCalls - before.sessions).toBe(1)
  expect(s.unreadCalls - before.unread).toBe(1)
  await page.waitForTimeout(500)
  expect(s.sessionsCalls - before.sessions).toBe(1)
  await ctx.close()
})

test('hidden closes the stream; visible reconnects with ?after=<lastSeq>', async ({ browser }) => {
  const { ctx, page } = await open(browser, { fakeEs: true })
  await page.goto('/')
  await page.waitForFunction(() => window.__es.length > 0)
  await page.evaluate(() => window.__push({ type: 'schedule_run_finished', seq: 5, at: 'x', scheduleId: '3', runId: 'r', sessionId: null, status: 'failed' }))
  const vis = (v) => page.evaluate((v) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v }); document.dispatchEvent(new Event('visibilitychange')) }, v)
  await vis('hidden')
  await expect.poll(() => page.evaluate(() => window.__es.filter((e) => !e.closed).length)).toBe(0)
  await vis('visible')
  await expect.poll(() => page.evaluate(() => window.__es.filter((e) => !e.closed).map((e) => e.url))).toEqual(['/api/events?after=5'])
  await ctx.close()
})
