// v2-scope runner-t3 (item 27): the chat re-attaches to a turn that keeps running on the server.
// The fixture server plays the detached run (client/e2e/fixture-server.mjs `/__fixtures/turn*`): it holds
// `GET /api/turns/:id/events` open with `id:` on every frame until /__fixtures/turn/release, and records every attach
// (`after`) and cancel. The FETCH_SHIM of newVariantContext only fakes the three POST routes: nothing here uses them.
// Reads /__fixtures/*, so it runs against its own fixture server (isolated.mjs).
import { test, expect } from './isolated.mjs'
import { newVariantContext } from './lib.mjs'

const SESSION = '27'
const RUN_ID = '00000000-0000-4000-8000-000000000027'
const COMMITTED = [
  { id: '65', role: 'user', content: 'Draft a friendly onboarding email for new workspace users.' },
  { id: '66', role: 'assistant', content: 'Hello world', model: 'databricks-claude-sonnet-5-5' },
]

const fx = (baseURL, path, body) => fetch(`${baseURL}/__fixtures/turn${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }).then((r) => (r.status === 204 ? null : r.json()))

async function open(browser, baseURL, scenario) {
  await fx(baseURL, '/reset', { sessionId: SESSION, status: scenario })
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const state = { committed: false }
  await page.route('**/api/sessions/27/messages', (route) =>
    route.fulfill({ json: { messages: state.committed ? COMMITTED : COMMITTED.slice(0, 1) } })
  )
  await page.goto(`${baseURL}/#/chat/${SESSION}`)
  return { ctx, page, state }
}

const answer = (page, text) => page.getByText(text, { exact: true })

test('reload mid-turn: the answer re-appears once and completes', async ({ browser, baseURL }) => {
  const { ctx, page, state } = await open(browser, baseURL, 'running')
  await expect(answer(page, 'Hello wor')).toBeVisible()
  await page.reload()
  await expect(answer(page, 'Hello wor')).toBeVisible() // replayed from seq 0, not appended to anything
  await expect(page.getByText('Hello worHello wor')).toHaveCount(0)
  state.committed = true
  await fx(baseURL, '/release', {})
  await expect(answer(page, 'Hello world')).toBeVisible()
  await expect(page.getByText(/Hello wor(?!ld)/)).toHaveCount(0)
  await expect(page.locator('button[title="Stop"]')).toHaveCount(0)
  await ctx.close()
})

test('close and reopen: the committed answer is shown, nothing to attach to', async ({ browser, baseURL }) => {
  const { ctx, page, state } = await open(browser, baseURL, 'running')
  await expect(answer(page, 'Hello wor')).toBeVisible()
  state.committed = true
  await fx(baseURL, '/release', {})
  await ctx.close()
  const again = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const p2 = await again.newPage()
  await p2.route('**/api/sessions/27/messages', (route) => route.fulfill({ json: { messages: COMMITTED } }))
  const before = (await fx(baseURL, '/state')).attaches.length
  await p2.goto(`${baseURL}/#/chat/${SESSION}`)
  await expect(answer(p2, 'Hello world')).toBeVisible()
  expect((await fx(baseURL, '/state')).attaches.length).toBe(before)
  await again.close()
})

test('network blip: re-attaches with after=lastSeq and the text is not duplicated', async ({ browser, baseURL }) => {
  const { ctx, page, state } = await open(browser, baseURL, 'running')
  await expect(answer(page, 'Hello wor')).toBeVisible()
  await fx(baseURL, '/drop', {})
  await expect.poll(async () => (await fx(baseURL, '/state')).attaches.length).toBe(2)
  expect((await fx(baseURL, '/state')).attaches).toEqual([0, 3])
  state.committed = true
  await fx(baseURL, '/release', {})
  await expect(answer(page, 'Hello world')).toBeVisible()
  await ctx.close()
})

test('visibilitychange to visible re-attaches from lastSeq', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL, 'running')
  await expect(answer(page, 'Hello wor')).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect.poll(async () => (await fx(baseURL, '/state')).attaches.length).toBe(2)
  expect((await fx(baseURL, '/state')).attaches[1]).toBe(3)
  await expect(page.getByText('Hello worHello wor')).toHaveCount(0)
  await ctx.close()
})

test('the stop button posts /cancel and the run ends with the partial', async ({ browser, baseURL }) => {
  const { ctx, page, state } = await open(browser, baseURL, 'running')
  await expect(answer(page, 'Hello wor')).toBeVisible()
  state.committed = true
  await page.locator('button[title="Stop"]').click()
  await expect.poll(async () => (await fx(baseURL, '/state')).cancels).toBe(1)
  await expect(page.locator('button[title="Stop"]')).toHaveCount(0)
  await ctx.close()
})

test('an interrupted run shows the banner with Continue, and Continue runs the continue route', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL, 'interrupted')
  const banner = page.locator('[data-turn-interrupted]')
  await expect(banner).toBeVisible()
  await expect(banner).toContainText(/interrupted/i)
  await banner.getByRole('button', { name: 'Continue' }).click()
  // the fetch shim of newVariantContext answers the continue route with a stream the test owns: it exists only once the route was called
  await page.waitForFunction(() => !!window.__sse)
  await expect(banner).toHaveCount(0) // a turn is streaming now
  await ctx.close()
})

test('stop before the first run frame still cancels the accepted server turn', async ({ browser, baseURL }) => {
  await fx(baseURL, '/reset', { sessionId: SESSION, status: 'finished' })
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/sessions/27/messages', (route) => route.fulfill({ json: { messages: COMMITTED.slice(0, 1) } }))
  const noRunProbe = page.waitForResponse((r) => r.url().endsWith(`/api/sessions/${SESSION}/turn`) && r.status() === 204)
  await page.goto(`${baseURL}/#/chat/${SESSION}`)
  await noRunProbe

  // The server has accepted a detached run, but its run frame has not reached this client yet.
  const send = page.locator('button[title="Send"]')
  await page.locator('textarea').first().fill('Another question')
  await expect(send).toBeEnabled()
  await fx(baseURL, '/reset', { sessionId: SESSION, status: 'running' })
  await send.click()
  await page.waitForFunction(() => !!window.__sse)
  const stop = page.locator('button[title="Stop"]')
  await expect(stop).toBeVisible()
  await stop.click()
  await expect.poll(async () => (await fx(baseURL, '/state')).cancels).toBe(1)
  await expect.poll(async () => (await fx(baseURL, '/state')).status).toBe('cancelled')
  await ctx.close()
})

test('failed /cancel keeps the active run visible instead of dropping its only client connection', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL, 'running')
  let attempts = 0
  await page.route('**/api/turns/*/cancel', async (route) => {
    attempts++
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'temporarily unavailable' }) })
  })
  const stop = page.locator('button[title="Stop"]')
  await expect(stop).toBeVisible()
  const response = page.waitForResponse((r) => r.url().endsWith(`/api/turns/${RUN_ID}/cancel`))
  await stop.click()
  await expect.poll(() => attempts).toBe(1)
  await response
  // Flush the paint after the failed response so the assertion observes the post-catch UI.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())))
  await expect.poll(async () => (await fx(baseURL, '/state')).status).toBe('running')
  await expect(page.locator('button[title="Stop"]')).toBeVisible()
  await ctx.close()
})
