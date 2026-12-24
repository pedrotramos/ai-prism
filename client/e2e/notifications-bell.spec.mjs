// Completion notifications live in the sidebar bell, not in a pile of toasts (release 2.1.0 feedback, items 1 and 2).
//  - a reload replays the retained user events (frames BEFORE `ready`): they never toast; the bell shows what is still unread
//  - a live event for a chat that is not open: the bell gets the row (unread badge) and ONE brief toast, top-right, at most 3 stacked
//  - clicking a bell row goes to the chat and marks it read; opening the chat by any other way marks it read too
//  - two tabs of one browser: the same live event toasts once
// /api/events is a controllable EventSource (init script); the unread lists are stateful stubs, like the server's.
//
//   E2E_PORT=<free port> CI=1 npx playwright test client/e2e/notifications-bell.spec.mjs
import { test, expect } from '@playwright/test'
import { newVariantContext, loadFixtures } from './lib.mjs'

const FX = loadFixtures()
const A = String(FX.ids.s1)
const B = String(FX.ids.s2)
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const turnFrame = (seq, sessionId, o = {}) => ({ type: 'turn_finished', seq, at: '2026-12-24T10:00:00.000Z', runId: `run-${seq}`, sessionId, status: 'succeeded', ...o })
const schedFrame = (seq, sessionId, o = {}) => ({ type: 'schedule_run_finished', seq, at: '2026-12-24T10:00:00.000Z', scheduleId: '3', runId: `run-${seq}`, sessionId, status: 'succeeded', ...o })
const TOAST = /A chat reply is ready|A scheduled task finished|A scheduled task failed|A chat reply failed/

async function stubs(ctx, s) {
  await ctx.addInitScript(() => {
    localStorage.setItem('prism-ui-lang', 'en')
    window.__es = []
    window.EventSource = class {
      constructor(url) { this.url = url; this.closed = false; window.__es.push(this) }
      close() { this.closed = true }
    }
    window.__push = (o) => window.__es.filter((e) => !e.closed).forEach((e) => e.onmessage?.({ data: JSON.stringify(o) }))
  })
  await ctx.route('**/api/turns/unread', (r) => json(r, { unread: s.unread, running: [] }))
  await ctx.route('**/api/schedules/unread', (r) => json(r, { sessionIds: s.sched, count: s.sched.length }))
  await ctx.route('**/api/notifications?unread=1', (r) => json(r, { notifications: [] }))
  await ctx.route(/\/api\/sessions\/\d+\/turn\/opened$/, (r) => {
    const id = r.request().url().split('/').slice(-3)[0]
    s.opened.push(id)
    s.unread = s.unread.filter((u) => u.sessionId !== id)
    return r.fulfill({ status: 204 })
  })
  await ctx.route('**/api/schedules/opened', (r) => {
    const id = JSON.parse(r.request().postData() ?? '{}').sessionId
    s.opened.push(id)
    s.sched = s.sched.filter((x) => x !== id)
    return json(r, { ok: true })
  })
}
const state = () => ({ unread: [], sched: [], opened: [] })

// two animation frames: React has committed whatever the pushed frames caused (no guess about time)
const settled = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
const push = (page, frames) => page.evaluate((fs) => fs.forEach((f) => window.__push(f)), frames)
const ready = (head) => ({ type: 'ready', v: 1, head })
const bell = (page) => page.locator('[data-notification-trigger]')
const badge = (page) => page.locator('[data-notification-badge]')
const rows = (page) => page.locator('[data-notification-activity]')

async function openApp(browser, s, hash = `/#/chat/${A}`) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  await stubs(ctx, s)
  const page = await ctx.newPage()
  await page.goto(hash)
  await page.waitForFunction(() => window.__es.length > 0)
  return { ctx, page }
}

test('a reload with past events shows no toast; the bell still lists what was not seen', async ({ browser }) => {
  const s = state()
  s.unread = [{ sessionId: B, status: 'succeeded' }]
  const { ctx, page } = await openApp(browser, s)
  // the server's replay: past events, then `ready`
  await push(page, [turnFrame(1, B), schedFrame(2, B), turnFrame(3, B, { status: 'failed' }), ready(3)])
  await settled(page)
  await expect(page.getByText(TOAST)).toHaveCount(0)
  await expect(badge(page)).toHaveText('1')
  await bell(page).click()
  await expect(rows(page)).toHaveCount(1)
  await ctx.close()
})

test('an event for another chat while she is elsewhere: bell unread + one brief top-right toast; at most 3 stack', async ({ browser }) => {
  const s = state()
  const { ctx, page } = await openApp(browser, s)
  await push(page, [ready(0)])
  s.unread = [{ sessionId: B, status: 'succeeded' }]
  await push(page, [turnFrame(1, B)])
  await expect(badge(page)).toHaveText('1')
  const toast = page.getByText('A chat reply is ready')
  await expect(toast).toBeVisible()
  const vp = page.viewportSize()
  const box = await toast.boundingBox()
  expect(box.x + box.width).toBeGreaterThan(vp.width - 80) // right edge
  expect(box.y).toBeLessThan(140) // top
  // header controls (share / cost) are not covered
  const header = page.locator('header').first()
  if (await header.count()) {
    const hb = await header.boundingBox()
    expect(box.y).toBeGreaterThanOrEqual(hb.y + hb.height - 2)
  }
  await push(page, [turnFrame(2, B), turnFrame(3, B), turnFrame(4, B), turnFrame(5, B)])
  await expect(page.getByText('A chat reply is ready')).toHaveCount(3)
  await ctx.close()
})

test('clicking a bell row goes to its chat and marks it read', async ({ browser }) => {
  const s = state()
  s.unread = [{ sessionId: B, status: 'succeeded' }]
  const { ctx, page } = await openApp(browser, s)
  await push(page, [ready(0)])
  await bell(page).click()
  const row = rows(page).first()
  await expect(row).toBeVisible()
  await row.getByRole('link').or(row.getByRole('button').first()).first().click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${B}`))
  await expect.poll(() => s.opened).toContain(B)
  await expect(badge(page)).toHaveCount(0)
  await ctx.close()
})

test('navigating to the chat by the sidebar marks its notification read', async ({ browser }) => {
  const s = state()
  s.sched = [B]
  const { ctx, page } = await openApp(browser, s)
  await push(page, [ready(0)])
  await expect(badge(page)).toHaveText('1')
  await page.goto(`/#/chat/${B}`)
  await expect.poll(() => s.opened).toContain(B)
  await expect(badge(page)).toHaveCount(0)
  await ctx.close()
})

test('two tabs of one browser: the same live event toasts once', async ({ browser }) => {
  const s = state()
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  await stubs(ctx, s)
  const p1 = await ctx.newPage()
  const p2 = await ctx.newPage()
  await p1.goto(`/#/chat/${A}`)
  await p2.goto(`/#/chat/${A}`)
  for (const p of [p1, p2]) await p.waitForFunction(() => window.__es.length > 0)
  for (const p of [p1, p2]) await push(p, [ready(0)])
  s.unread = [{ sessionId: B, status: 'succeeded' }]
  for (const p of [p1, p2]) await push(p, [turnFrame(1, B)])
  await expect.poll(async () => (await p1.getByText('A chat reply is ready').count()) + (await p2.getByText('A chat reply is ready').count())).toBeGreaterThan(0)
  await settled(p1)
  await settled(p2)
  const count = (await p1.getByText('A chat reply is ready').count()) + (await p2.getByText('A chat reply is ready').count())
  expect(count).toBe(1)
  await ctx.close()
})
