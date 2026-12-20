// F4: the reasoning card's header icon says how the steps ended: animated while a step runs,
// a success check when all ended ok, an alert plus "N failed" when any failed.
// Screenshots go to TSI_SHOT (a path prefix) when set.
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const { ids } = loadFixtures()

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
  for (const scenario of ['ok', 'failed']) {
    test(`header icon: running, then ${scenario} (${theme})`, async ({ browser }) => {
      const ctx = await newVariantContext(browser, { theme, mobile: false })
      await ctx.addInitScript(HELD_STREAM)
      const page = await ctx.newPage()
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.goto('/#/chat')
      await sendPrompt(page, 'Quanto vendemos?')
      await page.waitForFunction(() => !!window.__held)
      await page.evaluate((sid) => {
        window.__held.send({ type: 'meta', sessionId: sid, isNew: true })
        window.__held.send({ type: 'tool_call', id: 't1', name: 'ask_genie_one', label: 'Genie One', args: { question: 'Vendas?' } })
      }, ids.s2)
      const card = page.locator('[data-msg-role="assistant"]').last().locator('[data-reasoning-card]')
      await expect(card).toHaveAttribute('data-outcome', 'running')
      await expect(card.locator('.reason-icon-running')).toBeVisible()
      await page.evaluate((sc) => {
        window.__held.send({ type: 'tool_result', id: 't1', status: 'ok', result: 'ok', durationMs: 1200 })
        if (sc === 'failed') {
          window.__held.send({ type: 'tool_call', id: 't2', name: 'web_fetch', label: 'Web', args: { url: 'https://x.test' } })
          window.__held.send({ type: 'tool_result', id: 't2', status: 'error', result: 'ERROR: página respondeu HTTP 403', durationMs: 800 })
        }
        window.__held.send({ type: 'token', value: 'Pronto.' })
        window.__held.send({ type: 'done' })
      }, scenario)
      await expect(card).toHaveAttribute('data-outcome', scenario)
      const icon = card.locator('.reason-head [role="img"]').first()
      if (scenario === 'ok') {
        await expect(icon).toHaveAttribute('aria-label', /./)
        await expect(icon).toHaveClass(/text-success/)
        await expect(card.locator('.reason-head')).not.toContainText(/fail|falh|fall/i)
      } else {
        await expect(icon).toHaveClass(/text-danger/)
        await expect(card.locator('.reason-head')).toContainText(/1 (failed|falhou|falló)/)
      }
      if (process.env.TSI_SHOT) await card.screenshot({ path: `${process.env.TSI_SHOT}-${scenario}-${theme}.png` })
      expect(errors).toEqual([])
      await ctx.close()
    })
  }
}
