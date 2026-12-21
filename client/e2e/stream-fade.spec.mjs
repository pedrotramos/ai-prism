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

// the work of a 5k-token fast stream on the REAL component path (counted, not timed): React commits through the devtools hook, DOM mutations through a MutationObserver
const COMMIT_HOOK = String.raw`(() => {
  const w = { commits: 0, frames: 0 }
  window.__work = w
  window.__prismRenders = { n: 0 }
  const noop = () => {}
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { isDisabled: false, supportsFiber: true, renderers: new Map(), inject: () => 1, checkDCE: noop, onScheduleFiberRoot: noop, onCommitFiberUnmount: noop, onPostCommitFiberRoot: noop, onCommitFiberRoot: () => { w.commits++ } }
  const tick = () => { w.frames++; requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
})()`
const TABLE = '| region | revenue |\n| --- | --- |\n' + Array.from({ length: 6 }, (_, i) => `| r${i} | ${i * 10} |`).join('\n')
const para2 = (i) => Array.from({ length: 90 }, (_, j) => `q${i}w${j}`).join(' ') // ~600 chars
const BIG = Array.from({ length: 36 }, (_, i) => (i === 12 ? TABLE : i === 20 ? '- a\n- b\n- c' : para2(i))).join('\n\n') // ~5k tokens (~21k chars)

test('5k-token fast stream: React commits <= frames, the frozen blocks (table, list, paragraphs) are never touched again, fade spans stay bounded', async ({ browser }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  await ctx.addInitScript(HELD_STREAM)
  await ctx.addInitScript(COMMIT_HOOK)
  const page = await ctx.newPage()
  await page.goto('/#/chat')
  await sendPrompt(page, 'Quanto vendemos?')
  await page.waitForFunction(() => !!window.__held)
  await page.evaluate((sid) => window.__held.send({ type: 'meta', sessionId: sid, isNew: true }), ids.s2)
  await page.evaluate((v) => window.__held.send({ type: 'token', value: v }), BIG.slice(0, 200))
  await page.locator('[data-msg-role="assistant"] .prose-chat p').first().waitFor()
  await page.evaluate(() => {
    const prose = document.querySelector('[data-msg-role="assistant"]:last-of-type .prose-chat')
    const w = window.__work
    w.records = 0
    w.frozenWrites = 0
    w.maxSf = 0
    // the block of a node = the child of the markdown container (the parent of the first paragraph) that holds it
    const blockOf = (n) => {
      const host = prose.querySelector('p')?.parentElement
      let el = n.nodeType === 1 ? n : n.parentElement
      while (el && el.parentElement !== host) el = el.parentElement
      return el
    }
    // records are judged once per frame against the blocks as they stand then (a block finishes a frame or two after its last write)
    let pending = []
    new MutationObserver((recs) => pending.push(...recs)).observe(prose, { childList: true, subtree: true, characterData: true, attributes: true })
    const judge = () => {
      const host = prose.querySelector('p')?.parentElement
      const blocks = host ? [...host.children] : []
      for (const r of pending) {
        w.records++
        const b = blockOf(r.target)
        const i = b ? blocks.indexOf(b) : -1
        // the live block is the last (a table is its wrapper + export bar: the last two, a list one more): anything older is finished
        if (i >= 0 && i < blocks.length - 5) (w.frozenWrites++, (w.why ||= []).push(`${r.type} ${r.target.nodeName} in ${b.nodeName} #${i}/${blocks.length}`))
      }
      pending = []
      if (!w.probe && blocks.length >= 8) w.probe = blocks[3] // a finished block, followed for the rest of the stream
      w.maxSf = Math.max(w.maxSf, prose.querySelectorAll('.sf').length)
      requestAnimationFrame(judge)
    }
    requestAnimationFrame(judge)
  })
  // 40-token bursts (~200 chars) every 50 ms: a fast model
  for (let i = 200; i < BIG.length; i += 200) {
    await page.evaluate((v) => window.__held.send({ type: 'token', value: v }), BIG.slice(i, i + 200))
    await page.waitForTimeout(50)
  }
  await expect(prose(page)).toContainText('q35w89', { timeout: 15000 })
  const w = await page.evaluate(() => ({ ...window.__work, renders: window.__prismRenders.n, blocks: document.querySelector('[data-msg-role="assistant"]:last-of-type .prose-chat p').parentElement.children.length, probeKept: !!window.__work.probe?.isConnected }))
  expect(w.commits, `React commits ${w.commits} vs frames ${w.frames}`).toBeLessThanOrEqual(w.frames)
  // memo boundary: per frame only the live piece renders; finished pieces render once each (without memo this is frames x blocks)
  expect(w.renders, `MarkdownPiece renders ${w.renders} for ${w.commits} commits and ${w.blocks} blocks`).toBeLessThanOrEqual(w.commits + 3 * w.blocks)
  expect(w.frozenWrites, 'DOM writes inside finished blocks: ' + JSON.stringify(w.why)).toBe(0)
  expect(w.probeKept, 'a finished block is never re-mounted').toBe(true)
  expect(w.maxSf, 'fade spans alive at once').toBeLessThanOrEqual(120)
  // linear: DOM records per frame are bounded (a re-render of the whole message per frame would be hundreds)
  expect(w.records / w.frames, `${w.records} DOM records over ${w.frames} frames`).toBeLessThan(40)
  await ctx.close()
})
