// w1-tool-timer: while a tool runs, its counter moves every second from the client
// clock (no server pings arrive here), freezes at the final duration, and the rows
// around it are not touched by the tick.
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const { ids } = loadFixtures()

// a /api/chat stream the test feeds by hand
const HELD_STREAM = String.raw`(() => {
  const orig = window.fetch.bind(window)
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (/\/api\/chat$/.test(url)) {
      let ctrl
      const body = new ReadableStream({ start(c) { ctrl = c } })
      const enc = new TextEncoder()
      window.__held = { send: (o) => ctrl.enqueue(enc.encode('data: ' + JSON.stringify(o) + '\n\n')) }
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
    return orig(input, init)
  }
})()`

for (const theme of ['light', 'dark']) {
  test(`tool counter ticks each second without a server ping, then freezes (${theme})`, async ({ browser }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    await ctx.addInitScript(HELD_STREAM)
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    await page.clock.install()
    await page.goto('/#/chat')
    await sendPrompt(page, 'Quanto vendemos?')
    await page.waitForFunction(() => !!window.__held)
    await page.evaluate((sid) => {
      window.__held.send({ type: 'meta', sessionId: sid, isNew: true })
      window.__held.send({ type: 'token', value: 'Vou consultar.' })
      window.__held.send({ type: 'tool_call', id: 't1', name: 'ask_genie_one', label: 'Genie One', args: { question: 'Vendas?' } })
    }, ids.s2)
    const row = page.locator('[data-msg-role="assistant"]').last()
    await expect(row.locator('[data-reasoning-card]')).toHaveAttribute('data-open', 'true')
    const time = row.locator('li[data-tool-state="running"] .step-time')
    await expect(time).toHaveText('0s')
    // watch the whole message: a tick may only rewrite the counter's own text node, nothing around it
    await page.evaluate(() => {
      const p = document.querySelector('[data-msg-role="assistant"] .prose-chat')
      window.__mut = 0
      new MutationObserver((l) => { window.__mut += l.length; window.__what = (window.__what || []).concat(l.map((m) => m.type + ":" + (m.target.nodeName) + ":" + (m.target.textContent || "").slice(0, 30))) }).observe(p, { subtree: true, childList: true, characterData: true, attributes: true })
    })
    for (const n of [1, 2, 3, 4, 5]) {
      await page.clock.runFor(1000)
      await expect(time).toHaveText(`${n}s`)
    }
    const touched = await page.evaluate(() => window.__what || [])
    expect(touched.length).toBe(5)
    for (const m of touched) expect(m).toMatch(/^characterData:#text:\ds$/)
    if (process.env.TT_SHOT) await row.screenshot({ path: `${process.env.TT_SHOT}-${theme}.png` })
    // the result freezes it at the server's final duration; further ticks change nothing
    await page.evaluate(() => window.__held.send({ type: 'tool_result', id: 't1', status: 'ok', result: 'ok', durationMs: 5200 }))
    const done = row.locator('li[data-tool-state="done"] .step-time')
    await expect(done).toHaveText('5.2s')
    await page.clock.runFor(3000)
    await expect(done).toHaveText('5.2s')
    expect(errors).toEqual([])
    await ctx.close()
  })
}
