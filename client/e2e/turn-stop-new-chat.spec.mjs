import { test, expect } from './isolated.mjs'
import { newVariantContext } from './lib.mjs'

const SESSION = '27'
const RUN_ID = '00000000-0000-4000-8000-000000000027'
const fx = (baseURL, path, body) =>
  fetch(`${baseURL}/__fixtures/turn${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then((r) => (r.status === 204 ? null : r.json()))

test('Stop on a new chat waits for the first run frame and cancels the accepted detached run', async ({ browser, baseURL }) => {
  await fx(baseURL, '/reset', { sessionId: SESSION, status: 'running' })
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.goto(`${baseURL}/#/chat`)
  await page.locator('textarea').first().fill('Another question')
  await page.locator('button[title="Send"]').click()
  await page.waitForFunction(() => !!window.__sse)

  const stop = page.locator('button[title="Stop"]')
  await expect(stop).toBeVisible()
  await stop.click()

  // The server may already have accepted the detached run, but neither its first run frame nor the later meta frame has reached this tab.
  expect(await fx(baseURL, '/state')).toMatchObject({ cancels: 0, status: 'running' })
  await expect(stop).toBeVisible()
  await page.evaluate((runId) => window.__sse.push({ type: 'run', runId, seq: 1 }), RUN_ID)
  await expect.poll(async () => (await fx(baseURL, '/state')).cancels).toBe(1)
  await expect.poll(async () => (await fx(baseURL, '/state')).status).toBe('cancelled')
  await ctx.close()
})
