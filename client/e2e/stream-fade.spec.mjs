// smooth-stream fade-in: the text the pacer reveals fades in on the live tail only; earlier text is never re-animated; reduced motion and the
// preference turn it off; screen readers get the answer once (aria-busy holds the live region while it streams).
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

// ~600-char paragraphs, a list and a code block between them
const para = (i) => Array.from({ length: 80 }, (_, j) => `p${i}w${j}`).join(' ')
const ANSWER = [para(1), '- um item\n- outro item', para(2), '```js\nconst x = 1\nconst y = 2\n```', para(3)].join('\n\n')

async function open(browser, { reducedMotion, pref } = {}) {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  await ctx.addInitScript(HELD_STREAM)
  if (pref) await ctx.addInitScript((v) => localStorage.setItem('prism-smooth-stream', v), pref)
  const page = await ctx.newPage()
  if (reducedMotion) await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/#/chat')
  await sendPrompt(page, 'Quanto vendemos?')
  await page.waitForFunction(() => !!window.__held)
  await page.evaluate((sid) => window.__held.send({ type: 'meta', sessionId: sid, isNew: true }), ids.s2)
  await page.evaluate(() => {
    window.__sf = { added: [], preBusy: [] }
    const mo = new MutationObserver((recs) => {
      for (const r of recs) for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue
        for (const s of [n, ...n.querySelectorAll('.sf')]) if (s.classList?.contains('sf')) window.__sf.added.push(s.textContent)
      }
    })
    mo.observe(document.querySelector('[data-msg-role="assistant"]:last-of-type'), { childList: true, subtree: true })
  })
  return { ctx, page }
}
const feed = async (page, text, burst = 200, gap = 200) => {
  for (let i = 0; i < text.length; i += burst) {
    await page.evaluate((v) => window.__held.send({ type: 'token', value: v }), text.slice(i, i + burst))
    await page.waitForTimeout(gap)
  }
}
const prose = (page) => page.locator('[data-msg-role="assistant"]').last().locator('.prose-chat')

test('new text fades in once: each fade span is added once and carries text no other span carried', async ({ browser }) => {
  const { ctx, page } = await open(browser)
  await feed(page, ANSWER)
  await expect(prose(page)).toContainText('p3w79', { timeout: 5000 })
  for (const w of ['p1w0 ', 'p2w40 ', 'const x = 1']) await expect(prose(page)).toContainText(w)
  const added = await page.evaluate(() => window.__sf.added)
  expect(added.length, 'fade spans were mounted').toBeGreaterThan(10)
  // a span re-animating old text would repeat what an earlier one held: the total fade text may not exceed what was written (+ small slack for re-parsed constructs)
  const total = added.join('').length
  expect(total, `fade text ${total} vs answer ${ANSWER.length}`).toBeLessThanOrEqual(ANSWER.length * 1.15)
  // never inside a code block
  expect(await page.locator('.prose-chat pre .sf').count()).toBe(0)
  // the live region is held while the answer streams, so a screen reader reads it once, when it ends
  expect(await page.locator('[data-msg-role="assistant"]').last().locator('[aria-live]').first().getAttribute('aria-busy')).toBe('true')
  await ctx.close()
})

test('prefers-reduced-motion: no fade spans', async ({ browser }) => {
  const { ctx, page } = await open(browser, { reducedMotion: true })
  await feed(page, ANSWER.slice(0, 1200))
  expect((await page.evaluate(() => window.__sf.added)).length).toBe(0)
  await ctx.close()
})

test('the preference off: no fade spans', async ({ browser }) => {
  const { ctx, page } = await open(browser, { pref: 'off' })
  await feed(page, ANSWER.slice(0, 1200))
  expect((await page.evaluate(() => window.__sf.added)).length).toBe(0)
  await ctx.close()
})
