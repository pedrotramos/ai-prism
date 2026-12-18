// bg-turns: a turn keeps running when the user leaves the chat. Send in chat A, open chat B mid-turn (the navigation is no longer blocked),
// send there too (two chats stream at once), and when A's turn ends in the background A's sidebar row gets the unread dot (the same
// `chat-unread-dot` of a finished scheduled run). Opening A shows the full answer and clears the dot. No bell row: the dot is the only signal.
// The server is a stateful stub (page.route) and the shim of newVariantContext plays the POST /api/chat stream.
//
//   E2E_PORT=<free port> CI=1 npx playwright test client/e2e/bg-turns.spec.mjs
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { AXE_TAGS, newVariantContext, loadFixtures, sendPrompt } from './lib.mjs'

const FX = loadFixtures()
const A = FX.ids.s1 // 25
const B = FX.ids.s2 // 26
const RUN_A = '00000000-0000-4000-8000-0000000000a1'
const EVIDENCE = new URL('../../.kilobrain/v2-scope/evidence/bg-turns/', import.meta.url).pathname

const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

async function open(browser, { theme = 'dark', uiLang = 'en', initScript } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.addInitScript((l) => localStorage.setItem('prism-ui-lang', l), uiLang)
  if (initScript) await ctx.addInitScript(initScript)
  const page = await ctx.newPage()
  const s = { calls: [], unread: [], running: [], committedA: false }
  await page.route('**/api/turns/unread', (r) => json(r, { unread: s.unread, running: s.running }))
  await page.route(/\/api\/turns\/[^/]+\/background$/, (r) => (s.calls.push(`background ${r.request().url().split('/').slice(-2)[0]}`), r.fulfill({ status: 204 })))
  await page.route(/\/api\/sessions\/\d+\/turn\/opened$/, (r) => {
    const id = r.request().url().split('/').slice(-3)[0]
    s.calls.push(`opened ${id}`)
    s.unread = s.unread.filter((u) => u.sessionId !== id)
    return r.fulfill({ status: 204 })
  })
  // chat A finishes in the background: its stored thread holds the full answer once committed
  await page.route(`**/api/sessions/${A}/messages`, (r) =>
    json(r, { messages: [{ id: '501', role: 'user', content: 'Question for A' }, ...(s.committedA ? [{ id: '502', role: 'assistant', content: 'Full answer of A', model: 'databricks-claude-sonnet-5-5' }] : [])] })
  )
  await page.route(`**/api/sessions/${A}/turn`, (r) => (s.committedA ? r.fulfill({ status: 204 }) : json(r, { runId: RUN_A, status: 'running', lastSeq: 2, route: 'send', startedAt: new Date().toISOString() })))
  await page.goto(`/#/chat/${A}`)
  return { ctx, page, s }
}

test('leave a streaming chat, stream in another, then the unread dot appears on the first and clears when it is opened (no bell)', async ({ browser }) => {
  const { ctx, page, s } = await open(browser)
  const sidebar = page.locator('#app-sidebar')
  await sendPrompt(page, 'Question for A')
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate((run) => {
    window.__sse.push({ type: 'run', runId: run, seq: 1 })
    window.__sse.push({ type: 'token', value: 'Partial answer of A' })
  }, RUN_A)
  await expect(page.getByText('Partial answer of A')).toBeVisible()

  // the sidebar is not locked while A streams: B opens, and A is told it is in the background
  await sidebar.getByText('Fix flaky pytest in ingestion job').first().click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${B}$`))
  await expect.poll(() => s.calls.includes(`background ${RUN_A}`)).toBe(true)
  await expect(page.getByText('Partial answer of A')).toHaveCount(0)

  // B streams on its own while A is still running on the server
  await page.evaluate(() => { window.__sse = null })
  await sendPrompt(page, 'Question for B')
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate(() => {
    window.__sse.push({ type: 'run', runId: '00000000-0000-4000-8000-0000000000b1', seq: 1 })
    window.__sse.push({ type: 'token', value: 'Answer of B in progress' })
  })
  await expect(page.getByText('Answer of B in progress')).toBeVisible()
  await expect(sidebar.getByTestId('chat-unread-dot')).toHaveCount(0)

  // A ends in the background: the dot shows on its row (the list is re-read), and there is no bell row
  s.committedA = true
  s.running = []
  s.unread = [{ sessionId: A, status: 'succeeded' }]
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(sidebar.getByTestId('chat-unread-dot')).toHaveCount(1)
  await expect(page.locator('button[title="Notifications"]')).toHaveAttribute('aria-label', 'Notifications') // the bell stays as it was: no new row, no unread count

  // opening A shows the whole answer once, and clears the dot
  await sidebar.getByText('Q3 revenue by region — analysis').first().click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${A}$`))
  await expect(page.getByText('Full answer of A')).toHaveCount(1)
  await expect.poll(() => s.calls.includes(`opened ${A}`)).toBe(true)
  await expect(sidebar.getByTestId('chat-unread-dot')).toHaveCount(0)
  await ctx.close()
})

test('a turn that ends while the user is looking at the chat leaves no dot; a failed background turn says it failed', async ({ browser }) => {
  const { ctx, page, s } = await open(browser)
  const sidebar = page.locator('#app-sidebar')
  await sendPrompt(page, 'Question for A')
  await page.waitForFunction(() => !!window.__sse)
  s.committedA = true // the thread the reload at the end of the turn reads
  await page.evaluate((run) => {
    window.__sse.push({ type: 'run', runId: run, seq: 1 })
    window.__sse.push({ type: 'token', value: 'Done soon' })
    window.__sse.push({ type: 'done' })
    window.__sse.end()
  }, RUN_A)
  await expect(page.getByText('Full answer of A')).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(sidebar.getByTestId('chat-unread-dot')).toHaveCount(0)
  expect(s.calls.filter((c) => c.startsWith('background'))).toEqual([])
  // a failed turn of another chat that ended while away
  s.unread = [{ sessionId: B, status: 'failed' }]
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const dot = sidebar.getByTestId('chat-unread-dot')
  await expect(dot).toHaveCount(1)
  await expect(dot).toHaveAttribute('aria-label', /fail/i)
  await ctx.close()
})

test('QA regression: a backgrounded turn still sends the opt-in desktop alert when the tab hides before completion', async ({ browser }) => {
  const { ctx, page } = await open(browser, { initScript: () => {
    localStorage.setItem('prism-notify', '1')
    window.__visibilityState = 'visible'
    window.__desktopAlerts = []
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__visibilityState })
    class TestNotification {
      static permission = 'granted'
      constructor(title, options) { window.__desktopAlerts.push({ title, options }) }
    }
    Object.defineProperty(window, 'Notification', { configurable: true, value: TestNotification })
  } })
  const sidebar = page.locator('#app-sidebar')
  await sendPrompt(page, 'Question for A')
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate((run) => {
    window.__sse.push({ type: 'run', runId: run, seq: 1 })
    window.__sse.push({ type: 'token', value: 'Partial answer of A' })
  }, RUN_A)
  await expect(page.getByText('Partial answer of A')).toBeVisible()
  await sidebar.getByText('Fix flaky pytest in ingestion job').first().click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${B}$`))
  await page.evaluate(() => { window.__visibilityState = 'hidden' })
  await page.evaluate(() => {
    window.__sse.push({ type: 'done' })
    window.__sse.end()
  })
  await expect.poll(() => page.evaluate(() => window.__desktopAlerts.length)).toBe(1)
  await ctx.close()
})

test('QA regression: failed background turn keeps failure state beside scheduled unread', async ({ browser }) => {
  const { ctx, page, s } = await open(browser)
  await page.locator('#app-sidebar').getByText('Fix flaky pytest in ingestion job').first().click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${B}$`))
  await page.route('**/api/schedules/unread', (r) => json(r, { sessionIds: [A], count: 1 }))
  s.unread = [{ sessionId: A, status: 'failed' }]
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const dot = page.locator('#app-sidebar').getByTestId('chat-unread-dot')
  await expect(dot).toHaveCount(1)
  await expect(dot).toHaveAttribute('data-failed', '')
  await ctx.close()
})

// The notification of a turn that ended in the background. In production the stream is dropped when the user leaves (an aborted fetch delivers no
// more frames), so the end is learned from the unread list (the poll); the shim of these tests keeps the stream open, so it can deliver `done` too.
// Either way: one desktop alert per turn, only for an opted-in user with the tab hidden, never for a chat the user is watching again.
const alertInit = () => {
  localStorage.setItem('prism-notify', '1')
  window.__visibilityState = 'visible'
  window.__desktopAlerts = []
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__visibilityState })
  class TestNotification {
    static permission = 'granted'
    constructor(title, options) { window.__desktopAlerts.push({ title, options }) }
  }
  Object.defineProperty(window, 'Notification', { configurable: true, value: TestNotification })
}
const alerts = (page) => page.evaluate(() => window.__desktopAlerts.length)

async function leaveStreamingA(page) {
  await sendPrompt(page, 'Question for A')
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate((run) => {
    window.__sse.push({ type: 'run', runId: run, seq: 1 })
    window.__sse.push({ type: 'token', value: 'Partial answer of A' })
  }, RUN_A)
  await expect(page.getByText('Partial answer of A')).toBeVisible()
  await page.locator('#app-sidebar').getByText('Fix flaky pytest in ingestion job').first().click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${B}$`))
}

test('desktop alert, poll path: the unread list reporting the end of the left turn sends one alert, and the stream delivering done as well does not send a second', async ({ browser }) => {
  const { ctx, page, s } = await open(browser, { initScript: alertInit })
  await leaveStreamingA(page)
  await page.evaluate(() => { window.__visibilityState = 'hidden' })
  s.committedA = true
  s.unread = [{ sessionId: A, status: 'succeeded' }]
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => alerts(page)).toBe(1)
  await page.evaluate(() => { window.__sse.push({ type: 'done' }); window.__sse.end() })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.locator('#app-sidebar').getByTestId('chat-unread-dot')).toHaveCount(1)
  expect(await alerts(page)).toBe(1)
  await ctx.close()
})

test('desktop alert: a visible tab gets the dot only, and a failed turn alerts like a finished one', async ({ browser }) => {
  const { ctx, page, s } = await open(browser, { initScript: alertInit })
  await leaveStreamingA(page)
  s.unread = [{ sessionId: A, status: 'failed' }]
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.locator('#app-sidebar').getByTestId('chat-unread-dot')).toHaveCount(1)
  expect(await alerts(page)).toBe(0) // the tab is visible: the user sees the dot
  await ctx.close()
  const second = await open(browser, { initScript: alertInit })
  await leaveStreamingA(second.page)
  await second.page.evaluate(() => { window.__visibilityState = 'hidden' })
  second.s.unread = [{ sessionId: A, status: 'failed' }]
  await second.page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => alerts(second.page)).toBe(1)
  await second.ctx.close()
})

test('desktop alert: no alert from the background path for a chat the user opened again before the turn ended', async ({ browser }) => {
  const { ctx, page, s } = await open(browser, { initScript: alertInit })
  await leaveStreamingA(page)
  await page.route('**/api/turns/*/events*', () => {}) // the run of A is still going when it is opened again: its re-attach stays open and the watching path owns its end
  await page.evaluate(() => { window.__visibilityState = 'hidden' })
  await page.locator('#app-sidebar').getByText('Q3 revenue by region — analysis').first().click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${A}$`))
  await expect.poll(() => s.calls.includes(`opened ${A}`)).toBe(true)
  s.unread = [{ sessionId: A, status: 'succeeded' }]
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.waitForTimeout(500)
  expect(await alerts(page)).toBe(0)
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`evidence (${theme}, pt-BR): the dot on the chat row, axe clean`, async ({ browser }) => {
    const { ctx, page, s } = await open(browser, { theme, uiLang: 'pt-BR' })
    s.unread = [{ sessionId: B, status: 'succeeded' }]
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.locator('#app-sidebar').getByTestId('chat-unread-dot')).toHaveCount(1)
    mkdirSync(EVIDENCE, { recursive: true })
    await page.screenshot({ path: `${EVIDENCE}bg-turns-dot-pt-${theme}.png` })
    const res = await new AxeBuilder({ page }).include('#app-sidebar').withTags(AXE_TAGS).analyze()
    expect(res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([])
    await ctx.close()
  })
}
