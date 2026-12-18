import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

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
