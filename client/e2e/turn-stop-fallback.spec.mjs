import { test, expect } from './isolated.mjs'
import { newVariantContext } from './lib.mjs'

const SESSION = '27'
const fx = (baseURL, path, body) =>
  fetch(`${baseURL}/__fixtures/turn${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then((r) => (r.status === 204 ? null : r.json()))

test('Stop does not detach when the accepted run stays undiscoverable for the 15 second chase window', async ({ browser, baseURL }) => {
  await fx(baseURL, '/reset', { sessionId: SESSION, status: 'finished' })
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.clock.install()

  let failLookups = false
  let failedLookups = 0
  await page.route('**/api/sessions/27/turn', async (route) => {
    if (!failLookups) return route.continue()
    failedLookups++
    return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"temporarily unavailable"}' })
  })
  await page.route('**/api/sessions/27/messages', (route) => route.fulfill({ json: { messages: [] } }))
  const initialProbe = page.waitForResponse((r) => r.url().endsWith(`/api/sessions/${SESSION}/turn`) && r.status() === 204)
  await page.goto(`${baseURL}/#/chat/${SESSION}`)
  await initialProbe

  // The detached server has accepted a run, but its first `run` frame and the
  // discovery endpoint are unavailable to this tab.
  await fx(baseURL, '/reset', { sessionId: SESSION, status: 'running' })
  await page.locator('textarea').first().fill('Another question')
  await page.locator('button[title="Send"]').click()
  await page.waitForFunction(() => !!window.__sse)
  const stop = page.locator('button[title="Stop"]')
  await expect(stop).toBeVisible()
  failLookups = true
  await stop.click()

  // Advance only after observing each failed probe, so every 1s chase delay is
  // exercised without a sleep-based timing assertion.
  for (let i = 1; i <= 15; i++) {
    await expect.poll(() => failedLookups).toBe(i)
    await page.clock.fastForward(1000)
  }
  // The run is still active on the server. Stop must keep the attached client
  // visible instead of aborting its only connection without a successful cancel.
  const state = await fx(baseURL, '/state')
  expect(state).toMatchObject({ cancels: 0, status: 'running' })
  await expect(stop).toBeVisible()
  await ctx.close()
})

test.describe("turn-stop-404-red", () => {
  const SESSION = '27'
  const fx = (baseURL, path, body) =>
    fetch(`${baseURL}/__fixtures/turn${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then((r) => (r.status === 204 ? null : r.json()))

  test('Stop does not treat a 404 chat lookup as confirmation that an accepted run is gone', async ({ browser, baseURL }) => {
    await fx(baseURL, '/reset', { sessionId: SESSION, status: 'finished' })
    const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
    const page = await ctx.newPage()
    await page.clock.install()

    let lookups = 0
    await page.route('**/api/sessions/27/turn', async (route) => {
      lookups++
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"session_not_found"}' })
    })
    await page.route('**/api/sessions/27/messages', (route) => route.fulfill({ json: { messages: [] } }))
    const initialProbe = page.waitForResponse((r) => r.url().endsWith(`/api/sessions/${SESSION}/turn`) && r.status() === 404)
    await page.goto(`${baseURL}/#/chat/${SESSION}`)
    await initialProbe

    // The accepted run remains live, but access to the chat was revoked before its first run frame reached this tab.
    await fx(baseURL, '/reset', { sessionId: SESSION, status: 'running' })
    lookups = 0
    await page.locator('textarea').first().fill('Another question')
    await page.locator('button[title="Send"]').click()
    await page.waitForFunction(() => !!window.__sse)
    const stop = page.locator('button[title="Stop"]')
    await stop.click()

    await expect.poll(() => lookups).toBe(1)
    await expect(page.getByText(/You no longer have access to this chat/)).toBeVisible()
    for (let i = 0; i < 15; i++) {
      await page.clock.fastForward(1000)
      await expect.poll(() => lookups).toBe(1)
    }
    expect(await fx(baseURL, '/state')).toMatchObject({ cancels: 0, status: 'running' })
    await expect(stop).toBeVisible()
    await ctx.close()
  })
})
