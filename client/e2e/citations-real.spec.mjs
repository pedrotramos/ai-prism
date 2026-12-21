// Citations against the REAL server frames (ui-polish-r2 C4 ⇄ C2). client/e2e/fixtures/real-turn.json is recorded
// from a real turn through the real Express app (fake gateway, tool stubbed with Genie / Vector Search / web /
// uncited sources) by server/domains/chat/turnSources.client.test.ts, which fails if the fixture drifts from what the server
// emits. Here the recorded SSE frames are fed byte by byte (UTF-8 offsets included) to the built client and the
// persisted message.sources is served on reload: the chips, the strip, "+N consulted" and the reload all run on
// the server's own field names, not on hand-written mocks.
import { readFileSync } from 'node:fs'
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const real = JSON.parse(readFileSync(new URL('./fixtures/real-turn.json', import.meta.url), 'utf8'))
const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const MODEL = sessionBody(ids.s1).messages[1].model
// the answer text, without the reasoning card the live row shows for its tool call (the fixture row has no trace)
const answerOf = (t) => t.replace('Thinking…', '').replace(/\s+/g, ' ').trim().replace(/^.*?consulted(?=The tool)/, '')
const prose = (page) => page.locator('[data-msg-role="assistant"] .prose-chat').first()

const RAW_STREAM = String.raw`(() => {
  const orig = window.fetch.bind(window)
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (/\/api\/chat$/.test(url)) {
      let ctrl
      const body = new ReadableStream({ start(c) { ctrl = c } })
      window.__raw = { push: (bytes) => ctrl.enqueue(new Uint8Array(bytes)), end: () => ctrl.close() }
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
    return orig(input, init)
  }
})()`
const frame = (o) => [...new TextEncoder().encode('data: ' + JSON.stringify(o) + '\n\n')]

test('real frames: source event, chips, strip, "+N consulted" and the reload use the server shapes', async ({ browser }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  await ctx.addInitScript(RAW_STREAM)
  const page = await ctx.newPage()
  const errors = []
  const external = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route((u) => u.hostname !== '127.0.0.1' && u.hostname !== 'localhost', (r) => {
    external.push(r.request().url())
    return r.abort()
  })
  const reloadedBody = JSON.parse(JSON.stringify(sessionBody(ids.s2)))
  reloadedBody.messages = [
    reloadedBody.messages[0],
    { id: '9400', attachments: null, model: MODEL, prompt_tokens: 1, completion_tokens: 1, tool_calls: null, created_at: '2026-11-17T07:09:00.000Z', media_processing: null, intent_classify: null, reasoning: null, ...real.reloaded },
  ]
  let reloads = 0
  await page.route(`**/api/sessions/${ids.s2}/messages`, (r) => {
    reloads++
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(reloadedBody) })
  })
  await page.goto('/#/chat')
  await sendPrompt(page, 'Margem do Sul?')
  await page.waitForFunction(() => !!window.__raw)
  await page.evaluate((b) => window.__raw.push(b), frame({ type: 'meta', sessionId: ids.s2, isNew: true }))

  const events = real.events.filter((e) => e.type !== 'done')
  const live = events.filter((e) => e.type !== 'blocks')
  const bytes = live.flatMap(frame)
  let sawText = false
  for (let i = 0; i < bytes.length; i++) {
    const text = await page.evaluate(async ([b, wait]) => {
      window.__raw.push([b])
      if (wait) await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      return document.querySelector('[data-msg-role="assistant"] .prose-chat')?.textContent ?? ''
    }, [bytes[i], i % 8 === 0 || i === bytes.length - 1])
    expect(text, `byte ${i}`).not.toMatch(/\[\[|\{\{|\[\?|\]\]/)
    if (text.includes('3,3 p.p.')) sawText = true
  }
  expect(sawText).toBe(true)
  // live: the `source` frame's ids make the chips; the unknown S9 makes nothing; the strip waits for numbers
  await expect(prose(page).locator('button[data-cite-chip]')).toHaveText(['1', '2', '1', '3'])
  await expect(page.locator('button[data-source-card]')).toHaveCount(0)

  // the server's final frame, then done
  const fin = events.find((e) => e.type === 'blocks')
  await page.evaluate((b) => window.__raw.push(b), [...frame(fin), ...frame({ type: 'done' })])
  const cited = real.reloaded.sources.filter((s) => s.n != null)
  const uncited = real.reloaded.sources.filter((s) => s.n == null)
  expect(cited.length).toBe(3)
  expect(uncited.length).toBe(1)
  await expect(page.locator('button[data-source-card]')).toHaveCount(cited.length)
  await expect(page.locator('.src-n')).toHaveText(['1', '2', '3'])
  await expect(page.locator('.src-more')).toHaveText('+1 consulted')
  const finalText = answerOf((await prose(page).textContent()) || '')
  await page.evaluate(() => window.__raw.end())

  // reload: the persisted message.sources, same chips, same strip, same text
  await expect.poll(() => reloads, { timeout: 15_000 }).toBeGreaterThan(0)
  await page.waitForLoadState('networkidle')
  await expect(page.locator('button[data-source-card]')).toHaveCount(cited.length)
  await expect(prose(page).locator('button[data-cite-chip]')).toHaveText(['1', '2', '1', '3'])
  const reloadedText = answerOf((await prose(page).textContent()) || '')
  expect(reloadedText).toBe(finalText)
  expect(reloadedText).not.toMatch(/\{\{cite|\[\[/)

  // the uncited source is behind "+1 consulted"; its web link opens only from the popover, with the safe attributes
  await page.locator('.src-more').click()
  await expect(page.locator('button[data-source-card]')).toHaveCount(cited.length + uncited.length)
  await page.locator('button[data-source-card]').last().click()
  const link = page.locator('[data-source-popover] a')
  await expect(link).toHaveAttribute('href', uncited[0].url)
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer')
  expect(external).toEqual([])
  expect(errors).toEqual([])
  await ctx.close()
})
