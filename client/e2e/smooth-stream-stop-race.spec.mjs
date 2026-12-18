// Stop before the run id exists, with the lookup answering "no run" for the whole chase (the request is still being admitted): the Stop stays pending and
// the cancel goes out the moment the run is announced; the client never drops its only connection to a run it could not cancel. (QA r1 #1)
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const { ids } = loadFixtures()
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
  await page.goto(`/#/chat/${ids.s2}`)
  await page.locator('textarea').first().waitFor()
  await page.evaluate(() => {
    window.__stopRace.lookups = 0
    const nativeSetTimeout = window.setTimeout.bind(window)
    window.setTimeout = (callback, delay, ...args) => nativeSetTimeout(callback, delay === 1000 ? 0 : delay, ...args) // the 1 s chase delay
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
  await ctx.close()
})
