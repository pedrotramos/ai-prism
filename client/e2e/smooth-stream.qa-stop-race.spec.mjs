import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const { ids } = loadFixtures()

const STOP_RACE = String.raw`(() => {
  const orig = window.fetch.bind(window)
  window.__stopRace = { lookups: 0, cancels: 0, serverRun: 'idle', expected: 'ANSWER_AFTER_STOP' }
  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url
    if (/\/api\/chat$/.test(url)) {
      let controller
      const body = new ReadableStream({ start(c) { controller = c } })
      init.signal?.addEventListener('abort', () => {
        window.__stopRace.serverRun = 'running'
        try { controller.error(new DOMException('aborted', 'AbortError')) } catch {}
      }, { once: true })
      window.__stopRace.serverRun = 'starting'
      window.__held = { send: (event) => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n')) }
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
    if (/\/api\/sessions\/[^/]+\/turn$/.test(url)) {
      window.__stopRace.lookups++
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    if (/\/api\/turns\/[^/]+\/cancel$/.test(url)) {
      window.__stopRace.cancels++
      window.__stopRace.serverRun = 'cancelled'
      return Promise.resolve(new Response(JSON.stringify({ state: 'cancelling' }), { status: 202 }))
    }
    return orig(input, init)
  }
})()`

test('Stop before run id: repeated no-run lookups do not abandon a detached server turn or lose its final answer', async ({ browser }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  await ctx.addInitScript(STOP_RACE)
  const page = await ctx.newPage()
  await page.goto(`/#/chat/${ids.s2}`)
  await page.locator('textarea').first().waitFor()
  await page.evaluate(() => {
    window.__stopRace.lookups = 0
    const nativeSetTimeout = window.setTimeout.bind(window)
    window.setTimeout = (callback, delay, ...args) => nativeSetTimeout(callback, delay === 1000 ? 0 : delay, ...args)
  })
  await sendPrompt(page, 'Stop during slow run admission')
  await page.waitForFunction(() => !!window.__held)
  await page.locator('button[title="Stop"]').click()
  await page.waitForFunction(() => window.__stopRace.serverRun === 'running' || window.__stopRace.serverRun === 'cancelled')
  const result = await page.evaluate(() => ({
    run: window.__stopRace.serverRun,
    lookups: window.__stopRace.lookups,
    cancels: window.__stopRace.cancels,
    finalAnswerVisible: document.body.innerText.includes(window.__stopRace.expected),
  }))
  expect(result).toEqual({ run: 'cancelled', lookups: 15, cancels: 1, finalAnswerVisible: true })
  await ctx.close()
})
