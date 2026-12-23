import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'



test.describe("ReasoningCard.qa-cancelled", () => {
  const { ids } = loadFixtures()
  const SESSION = ids.s3
  const RUN_ID = '00000000-0000-4000-8000-000000000027'
  const STOP_STREAM = String.raw`(() => {
    const originalFetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (/\/api\/chat$/.test(url)) {
        let controller
        const encoder = new TextEncoder()
        const body = new ReadableStream({ start(value) { controller = value } })
        window.__qaStream = {
          send: (event) => controller.enqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n')),
          end: () => controller.close(),
        }
        return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
      }
      return originalFetch(input, init)
    }
  })()`

  const cancelledMessages = {
    messages: [
      { id: '9001', role: 'user', content: 'Fetch the page.' },
      {
        id: '9002',
        role: 'assistant',
        content: '{{toolcall:qa-tool}}',
        tool_calls: [{ id: 'qa-tool', name: 'web_fetch', label: 'Web', status: 'running', elapsedMs: 900 }],
      },
    ],
  }

  test('stop mid-tool and reload a cancelled turn without a perpetual spinner', async ({ browser, baseURL, request }) => {
    await request.post(`${baseURL}/__fixtures/turn/reset`, { data: { sessionId: SESSION, status: 'running' } })
    const context = await newVariantContext(browser, { theme: 'dark', mobile: false })
    await context.addInitScript(STOP_STREAM)
    const page = await context.newPage()
    let holdReload = false
    let serveCancelledTurn = false
    let releaseReload
    await page.route(`**/api/sessions/${SESSION}/messages`, async (route) => {
      if (!serveCancelledTurn) return route.continue()
      if (holdReload) await new Promise((resolve) => { releaseReload = resolve })
      return route.fulfill({ json: cancelledMessages })
    })

    await page.goto('/#/chat')
    await sendPrompt(page, 'Fetch the page.')
    await page.waitForFunction(() => !!window.__qaStream)
    await page.evaluate(({ sessionId, runId }) => {
      window.__qaStream.send({ type: 'run', runId, seq: 1 })
      window.__qaStream.send({ type: 'meta', sessionId, isNew: true })
      window.__qaStream.send({ type: 'tool_call', id: 'qa-tool', name: 'web_fetch', label: 'Web', args: { url: 'https://example.test' } })
    }, { sessionId: SESSION, runId: RUN_ID })

    const card = page.locator('[data-msg-role="assistant"]').last().locator('[data-reasoning-card]')
    await expect(card).toHaveAttribute('data-outcome', 'running')
    const cancelResponse = page.waitForResponse((response) => response.url().endsWith(`/api/turns/${RUN_ID}/cancel`))
    await page.locator('button[title="Stop"]').click()
    await expect(card).toHaveAttribute('data-outcome', 'stopped')
    expect((await cancelResponse).status()).toBe(202)
    await request.get(`${baseURL}/__fixtures/turn/state`).then(async (response) => expect((await response.json()).cancels).toBe(1))

    serveCancelledTurn = true
    holdReload = true
    await page.evaluate(() => {
      window.__qaStream.send({ type: 'done' })
      window.__qaStream.end()
    })
    await expect.poll(() => typeof releaseReload === 'function').toBe(true)
    releaseReload()
    holdReload = false
    await expect(card).toHaveAttribute('data-outcome', 'stopped')
    await expect(card.locator('.reason-head [role="img"]')).toHaveAttribute('aria-label', 'Stopped')
    await expect(card.locator('.reason-icon-running')).toHaveCount(0)
    if (process.env.TSI_CANCEL_SHOT) await card.screenshot({ path: `${process.env.TSI_CANCEL_SHOT}-stopped.png` })

    const reloadedCard = page.locator('[data-msg-role="assistant"]').last().locator('[data-reasoning-card]')
    await expect(reloadedCard).toHaveAttribute('data-outcome', 'stopped')
    await page.reload()
    const persistedCard = page.locator('[data-msg-role="assistant"]').last().locator('[data-reasoning-card]')
    await expect(persistedCard).toHaveAttribute('data-outcome', 'stopped')
    await expect(persistedCard.locator('.reason-icon-running')).toHaveCount(0)
    if (process.env.TSI_CANCEL_SHOT) await persistedCard.screenshot({ path: `${process.env.TSI_CANCEL_SHOT}-reloaded.png` })
    await context.close()
  })

  test('stop after the last tool result still shows stopped after reload', async ({ browser, baseURL, request }) => {
    await request.post(`${baseURL}/__fixtures/turn/reset`, { data: { sessionId: SESSION, status: 'running' } })
    const context = await newVariantContext(browser, { theme: 'dark', mobile: false })
    await context.addInitScript(STOP_STREAM)
    const page = await context.newPage()
    let serveCancelledTurn = false
    let holdReload = false
    let releaseReload
    await page.route(`**/api/sessions/${SESSION}/messages`, async (route) => {
      if (!serveCancelledTurn) return route.continue()
      if (holdReload) await new Promise((resolve) => { releaseReload = resolve })
      return route.fulfill({
        json: {
          messages: [
            { id: '9101', role: 'user', content: 'Fetch the page.' },
            {
              id: '9102',
              role: 'assistant',
              content: 'Partial answer.',
              status: 'cancelled',
              tool_calls: [{ id: 'qa-completed', name: 'web_fetch', label: 'Web', status: 'ok', durationMs: 900 }],
            },
          ],
        },
      })
    })

    await page.goto('/#/chat')
    await sendPrompt(page, 'Fetch the page.')
    await page.waitForFunction(() => !!window.__qaStream)
    await page.evaluate(({ sessionId, runId }) => {
      window.__qaStream.send({ type: 'run', runId, seq: 1 })
      window.__qaStream.send({ type: 'meta', sessionId, isNew: true })
      window.__qaStream.send({ type: 'tool_call', id: 'qa-completed', name: 'web_fetch', label: 'Web', args: { url: 'https://example.test' } })
    }, { sessionId: SESSION, runId: RUN_ID })

    const card = page.locator('[data-msg-role="assistant"]').last().locator('[data-reasoning-card]')
    await expect(card).toHaveAttribute('data-outcome', 'running')
    await page.evaluate(() => window.__qaStream.send({ type: 'tool_result', id: 'qa-completed', status: 'ok', result: 'OK', durationMs: 900 }))
    await expect(card.locator('li[data-tool-state="done"]')).toHaveCount(1)

    // every data-outcome the thread renders from the moment Stop is pressed: it must never be `ok` (no window before the reloaded thread arrives)
    await page.evaluate(() => {
      window.__outcomes = []
      const sample = () => document.querySelectorAll('[data-reasoning-card]').forEach((c) => window.__outcomes.push(c.getAttribute('data-outcome')))
      new MutationObserver(sample).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-outcome'] })
    })
    const cancelResponse = page.waitForResponse((response) => response.url().endsWith(`/api/turns/${RUN_ID}/cancel`))
    await page.locator('button[title="Stop"]').click()
    expect((await cancelResponse).status()).toBe(202)
    // Stop is on screen at once: stopped before the stream ends and before any reload
    await expect(card).toHaveAttribute('data-outcome', 'stopped')
    serveCancelledTurn = true
    holdReload = true
    await page.evaluate(() => {
      window.__qaStream.send({ type: 'done' })
      window.__qaStream.end()
    })
    await expect.poll(() => typeof releaseReload === 'function').toBe(true)
    releaseReload()
    holdReload = false
    const lastCard = () => page.locator('[data-msg-role="assistant"]').last().locator('[data-reasoning-card]')
    await expect(lastCard()).toHaveAttribute('data-outcome', 'stopped')
    const outcomes = await page.evaluate(() => window.__outcomes)
    expect(outcomes.length).toBeGreaterThan(0)
    expect(outcomes).not.toContain('ok')
    await page.reload()
    const persistedCard = lastCard()
    await expect(persistedCard).toHaveAttribute('data-outcome', 'stopped')
    await expect(persistedCard.locator('.reason-icon-running')).toHaveCount(0)
    await context.close()
  })

  for (const scenario of ['ok', 'failed']) {
    test(`tool result becomes ${scenario} before the assistant turn ends`, async ({ browser }) => {
      const context = await newVariantContext(browser, { theme: 'dark', mobile: false })
      await context.addInitScript(STOP_STREAM)
      const page = await context.newPage()
      await page.goto('/#/chat')
      await sendPrompt(page, 'Fetch the page.')
      await page.waitForFunction(() => !!window.__qaStream)
      await page.evaluate(({ sessionId, runId }) => {
        window.__qaStream.send({ type: 'run', runId, seq: 1 })
        window.__qaStream.send({ type: 'meta', sessionId, isNew: true })
        window.__qaStream.send({ type: 'tool_call', id: 'qa-result', name: 'web_fetch', label: 'Web', args: { url: 'https://example.test' } })
      }, { sessionId: SESSION, runId: RUN_ID })

      const card = page.locator('[data-msg-role="assistant"]').last().locator('[data-reasoning-card]')
      await expect(card).toHaveAttribute('data-outcome', 'running')
      await page.evaluate((status) => {
        window.__qaStream.send({
          type: 'tool_result',
          id: 'qa-result',
          status: status === 'failed' ? 'error' : 'ok',
          result: status === 'failed' ? 'ERROR: HTTP 403' : 'OK',
          durationMs: 900,
        })
      }, scenario)
      await expect(card.locator(`li[data-tool-state="${scenario === 'failed' ? 'failed' : 'done'}"]`)).toHaveCount(1)
      await expect(card).toHaveAttribute('data-outcome', scenario)
      if (scenario === 'ok') {
        await expect(card.locator('.reason-head [role="img"]')).toHaveAttribute('aria-label', 'Done')
        await expect(card.locator('.reason-head [role="img"]')).toHaveClass(/text-success/)
      } else {
        await expect(card.locator('.reason-head [role="img"]')).toHaveAttribute('aria-label', 'Failed')
        await expect(card.locator('.reason-head')).toContainText('1 failed')
      }
      await context.close()
    })
  }
})
