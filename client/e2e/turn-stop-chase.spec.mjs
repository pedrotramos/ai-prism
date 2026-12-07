// Stop before the run id is known (runner-t3, QA r3): the stream stays attached until the server's own word.
//   - a new chat whose `meta` (chat id) arrives before any `run` frame: the lookup finds the running run and cancels it;
//   - a lookup that finds an ENDED run (interrupted) stops chasing and leaves the stream alone, so the end of the run (and Continue) still reaches the UI.
import { test, expect } from './isolated.mjs'
import { newVariantContext } from './lib.mjs'

const SESSION = '27'
const fx = (baseURL, path, body) =>
  fetch(`${baseURL}/__fixtures/turn${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then((r) => (r.status === 204 ? null : r.json()))

test('new chat: Stop then `meta` (no run frame) looks the run up by the new chat id and cancels it', async ({ browser, baseURL }) => {
  await fx(baseURL, '/reset', { sessionId: SESSION, status: 'running' })
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/sessions/27/messages', (route) => route.fulfill({ json: { messages: [] } }))
  await page.goto(`${baseURL}/#/chat`)
  await page.locator('textarea').first().fill('Another question')
  await page.locator('button[title="Send"]').click()
  await page.waitForFunction(() => !!window.__sse)
  const stop = page.locator('button[title="Stop"]')
  await stop.click()
  await expect(stop).toBeVisible()
  expect((await fx(baseURL, '/state')).cancels).toBe(0)
  // the chat id arrives (a server whose run frame was lost): the lookup now has something to ask
  await page.evaluate((id) => window.__sse.push({ type: 'meta', sessionId: id, isNew: true, title: 'Another question' }), SESSION)
  await expect.poll(async () => (await fx(baseURL, '/state')).cancels).toBe(1)
  await ctx.close()
})

test('a lookup that finds an interrupted run does not drop the stream', async ({ browser, baseURL }) => {
  await fx(baseURL, '/reset', { sessionId: SESSION, status: 'finished' })
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.clock.install()
  await page.route('**/api/sessions/27/messages', (route) => route.fulfill({ json: { messages: [{ id: '65', role: 'user', content: 'Another question' }] } }))
  const probe = page.waitForResponse((r) => r.url().endsWith(`/api/sessions/${SESSION}/turn`) && r.status() === 204)
  await page.goto(`${baseURL}/#/chat/${SESSION}`)
  await probe
  await fx(baseURL, '/reset', { sessionId: SESSION, status: 'interrupted' })
  await page.locator('textarea').first().fill('Another question')
  await page.locator('button[title="Send"]').click()
  await page.waitForFunction(() => !!window.__sse)
  const stop = page.locator('button[title="Stop"]')
  const lookup = page.waitForResponse((r) => r.url().endsWith(`/api/sessions/${SESSION}/turn`) && r.status() === 200)
  await stop.click()
  await lookup
  for (let i = 0; i < 20; i++) await page.clock.fastForward(1000) // far past the 15-answer cutoff
  await expect(stop).toBeVisible() // still attached: nothing was dropped on the strength of an ended run
  expect((await fx(baseURL, '/state')).cancels).toBe(0)
  // the stream still open carries the run to its end: Continue is offered through this same Stop path
  await page.evaluate(() => { window.__sse.push({ type: 'run', runId: '00000000-0000-4000-8000-000000000027', seq: 1 }); window.__sse.end() })
  const banner = page.locator('[data-turn-interrupted]')
  await expect(banner).toBeVisible()
  await expect(banner.getByRole('button', { name: 'Continue' })).toBeVisible()
  await ctx.close()
})
