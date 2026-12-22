// Stop before the run id exists, with the lookup answering "no run" for the whole chase (the request is still being admitted): the Stop stays pending and
// the cancel goes out the moment the run is announced; the client never drops its only connection to a run it could not cancel. (QA r1 #1)
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
// what the server persisted for the cancelled run: the partial answer and the stop notice
const FINAL = 'Resposta parcial guardada pelo servidor.\n\nℹ️ You stopped this reply; the text above is partial.'
const RUN_ID = '00000000-0000-4000-8000-0000000000aa'

const STOP_RACE = String.raw`(() => {
  const orig = window.fetch.bind(window)
  window.__stopRace = { lookups: 0, cancels: [], aborted: false }
  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url
    if (/\/api\/chat$/.test(url)) {
      let controller
      const enc = new TextEncoder()
      const body = new ReadableStream({ start(c) { controller = c } })
      init.signal?.addEventListener('abort', () => { window.__stopRace.aborted = true }, { once: true })
      window.__held = {
        send: (e) => controller.enqueue(enc.encode('data: ' + JSON.stringify(e) + '\n\n')),
        end: () => controller.close(),
      }
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
    if (/\/api\/sessions\/[^/]+\/turn$/.test(url)) {
      window.__stopRace.lookups++
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    const m = /\/api\/turns\/([^/]+)\/cancel$/.exec(url)
    if (m) {
      window.__stopRace.cancels.push(m[1])
      orig('/__stopmark')
      // the server ends the run: the notice it persists, then the end of the stream
      window.__held.send({ type: 'notice', message: 'ℹ️ You stopped this reply; the text above is partial.' })
      window.__held.send({ type: 'done' })
      window.__held.end()
      return Promise.resolve(new Response(JSON.stringify({ state: 'cancelling' }), { status: 202 }))
    }
    return orig(input, init)
  }
})()`

test('Stop before the run id: after 15 "no run" lookups the connection is kept, and the run, once announced, is cancelled', async ({ browser }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  await ctx.addInitScript(STOP_RACE)
  const page = await ctx.newPage()
  let cancelled = false
  await page.route(`**/api/sessions/${ids.s2}/messages`, (route) => {
    const body = JSON.parse(JSON.stringify(sessionBody(ids.s2)))
    if (cancelled) body.messages = [body.messages[0], { ...body.messages[1], id: '9500', role: 'assistant', content: FINAL, blocks: null, tool_calls: null, reasoning: null, error: null }]
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
  await page.route('**/__stopmark', (route) => { cancelled = true; return route.fulfill({ status: 204 }) }) // the shim tells the test the server cancelled
  await page.goto(`/#/chat/${ids.s2}`)
  await page.locator('textarea').first().waitFor()
  await page.evaluate(() => {
    window.__stopRace.lookups = 0
    const nativeSetTimeout = window.setTimeout.bind(window)
    window.setTimeout = (callback, delay, ...args) => nativeSetTimeout(callback, delay === 1000 && window.__stopRace.lookups < 16 ? 0 : delay, ...args) // the 1 s chase delay, skipped for the first 15 lookups only (the 30 s bound must not be reached)
  })
  await sendPrompt(page, 'Stop during slow run admission')
  await page.waitForFunction(() => !!window.__held)
  const stop = page.locator('button[title="Stop"]')
  await stop.click()
  await expect.poll(() => page.evaluate(() => window.__stopRace.lookups)).toBeGreaterThanOrEqual(15)
  // the chase gave up on the 1 s cadence: nothing was dropped, nothing cancelled (there is no run id to cancel)
  expect(await page.evaluate(() => ({ aborted: window.__stopRace.aborted, cancels: window.__stopRace.cancels.length }))).toEqual({ aborted: false, cancels: 0 })
  await expect(stop).toBeVisible()
  // the server admits the run: the pending Stop is sent at once
  await page.evaluate((runId) => window.__held.send({ type: 'run', runId, seq: 1 }), RUN_ID)
  await expect.poll(() => page.evaluate(() => window.__stopRace.cancels)).toEqual([RUN_ID])
  await expect(stop).toBeHidden()
  // the thread ends on what the server persisted (the reload after the turn), not on the half-typed buffer
  const row = page.locator('[data-msg-role="assistant"]').last()
  await expect(row).toContainText('Resposta parcial guardada pelo servidor.')
  await expect(row).toContainText('You stopped this reply')
  await ctx.close()
})

test.describe("smooth-stream-stop-bounded.qa", () => {
  const { ids } = loadFixtures()

  const NO_RUN = String.raw`(() => {
    const orig = window.fetch.bind(window)
    window.__noRun = { lookups: 0, cancels: 0, aborted: false }
    window.fetch = (input, init = {}) => {
      const url = typeof input === 'string' ? input : input.url
      if (/\/api\/chat$/.test(url)) {
        let controller
        const body = new ReadableStream({ start(c) { controller = c } })
        init.signal?.addEventListener('abort', () => { window.__noRun.aborted = true }, { once: true })
        window.__held = { send: (event) => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n')) }
        return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
      }
      if (/\/api\/sessions\/[^/]+\/turn$/.test(url)) {
        window.__noRun.lookups++
        return Promise.resolve(new Response(null, { status: 204 }))
      }
      if (/\/api\/turns\/[^/]+\/cancel$/.test(url)) {
        window.__noRun.cancels++
        return Promise.resolve(new Response(JSON.stringify({ state: 'cancelling' }), { status: 202 }))
      }
      return orig(input, init)
    }
  })()`

  test('a Stop with no run frame reaches a bounded, honest unconfirmed state', async ({ browser }) => {
    const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
    await ctx.addInitScript(NO_RUN)
    const page = await ctx.newPage()
    await page.goto(`/#/chat/${ids.s2}`)
    await page.locator('textarea').first().waitFor()
    await page.evaluate(() => {
      const nativeSetTimeout = window.setTimeout.bind(window)
      window.setTimeout = (callback, delay, ...args) => nativeSetTimeout(callback, delay === 1000 || delay === 5000 ? 0 : delay, ...args)
    })
    await sendPrompt(page, 'Stop with no admitted run')
    await page.waitForFunction(() => !!window.__held)
    const stop = page.locator('button[title="Stop"]')
    await stop.click()
    await page.waitForFunction(() => window.__noRun.lookups >= 26, null, { timeout: 10_000 })

    await expect(stop).toBeHidden()
    await expect(page.getByRole('alert').filter({ hasText: /(?:cannot|can't|unable to) confirm/i })).toBeVisible()
    expect(await page.evaluate(() => window.__noRun.cancels)).toBe(0)
    expect(await page.evaluate(() => window.__noRun.aborted)).toBe(false)
    await ctx.close()
  })
})
