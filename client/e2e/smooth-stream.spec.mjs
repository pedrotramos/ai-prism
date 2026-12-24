// smooth-stream: a bursty feed (400 chars, a 600 ms gap, 400 more) shows up as a steady growth, not as jumps; Stop and reduced motion keep their meaning.
// Chars shown are sampled once per animation frame in the page.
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

const words = (n, from = 0) => {
  let s = ''
  for (let i = from; s.length < n; i++) s += `palavra${i} `
  return s.slice(0, n).replace(/ $/, "x")
}
const FIRST = words(400)
const SECOND = words(400, 1000)

async function open(browser, { reducedMotion, fakeClock } = {}) {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  await ctx.addInitScript(HELD_STREAM)
  const page = await ctx.newPage()
  // fakeClock: performance.now, requestAnimationFrame and timers are Playwright's; time moves only through advance(), so no CPU load can change a frame
  if (fakeClock) await page.clock.install({ time: 0 })
  if (reducedMotion) await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/#/chat')
  await sendPrompt(page, 'Quanto vendemos?')
  await page.waitForFunction(() => !!window.__held)
  await page.evaluate((sid) => window.__held.send({ type: 'meta', sessionId: sid, isNew: true }), ids.s2)
  if (fakeClock) {
    await settle(page)
    // the fake clock runs in real time until paused: pause it ahead of wherever a loaded machine has got it to
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 10_000)
  }
  // one sample per animation frame: [ms since start, chars of the answer on screen]
  await page.evaluate(() => {
    window.__frames = []
    const t0 = performance.now()
    const read = () => document.querySelector('[data-msg-role="assistant"]:last-of-type .prose-chat')?.textContent.length ?? 0
    const tick = () => { window.__frames.push([performance.now() - t0, read()]); requestAnimationFrame(tick) }
    requestAnimationFrame(tick)
  })
  return { ctx, page }
}
// let the app's own async work (the stream reader, React's MessageChannel scheduler) run to idle; these are not on the fake clock
const settle = (page) => page.evaluate(async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0) })
})
// move the fake time forward one 60 Hz frame at a time, letting the app render after each frame
async function advance(page, ms) {
  for (let left = ms; left > 0; left -= 16) {
    await page.clock.runFor(Math.min(16, left))
    await settle(page)
  }
}
const sendTokens = (page, value) => page.evaluate((v) => window.__held.send({ type: 'token', value: v }), value)
const shown = (page) => page.evaluate(() => window.__frames.at(-1)?.[1] ?? 0)

// the per-frame growth between the first and the last change
function growth(frames) {
  const first = frames.findIndex((f, i) => i && f[1] > frames[i - 1][1])
  let last = first
  frames.forEach((f, i) => { if (i && f[1] > frames[i - 1][1]) last = i })
  const steps = []
  for (let i = first; i <= last; i++) steps.push(frames[i][1] - frames[i - 1][1])
  return { steps, grew: steps.filter((d) => d > 0).length, max: Math.max(...steps) }
}

test('a bursty feed grows on most frames, in small steps, and ends exact', async ({ browser }) => {
  // the feed is 400 chars, a 600 ms gap, 400 chars, on a fake clock: the frames are exactly 16 ms apart whatever the machine is doing, so the
  // assertions count what the pacer reveals per frame (a work count), not how fast the machine ran
  const { ctx, page } = await open(browser, { fakeClock: true })
  await sendTokens(page, FIRST)
  await settle(page)
  await advance(page, 600)
  await sendTokens(page, SECOND)
  await settle(page)
  await advance(page, 4500) // the typing runs at the measured rate, not at the speed of the burst
  expect(await shown(page), 'every char is on screen').toBe(800)
  const { steps, grew, max } = growth(await page.evaluate(() => window.__frames))
  expect(max, 'no frame reveals a burst').toBeLessThanOrEqual(24)
  expect(grew / steps.length, `the text grows on ${grew} of ${steps.length} frames`).toBeGreaterThan(0.8)
  const text = await page.locator('[data-msg-role="assistant"]').last().locator('.prose-chat').innerText()
  expect(text.replace(/\s+/g, ' ').trim()).toBe((FIRST + SECOND).replace(/\s+/g, ' ').trim())
  await ctx.close()
})

test('the first token is painted within a couple of frames of its arrival', async ({ browser }) => {
  const { ctx, page } = await open(browser)
  const gap = await page.evaluate(async () => {
    const sent = performance.now()
    window.__held.send({ type: 'token', value: 'Olá, tudo bem' })
    await new Promise((r) => setTimeout(r, 300))
    const f = window.__frames.find((x) => x[1] > 0)
    const t0 = performance.now() - window.__frames.at(-1)[0] // the sampler's origin, in page time
    return f ? t0 + f[0] - sent : null
  })
  expect(gap, 'the token is on screen').not.toBeNull()
  expect(gap).toBeLessThan(50)
  await ctx.close()
})

test('prefers-reduced-motion: each chunk lands whole, as before', async ({ browser }) => {
  const { ctx, page } = await open(browser, { reducedMotion: true })
  await sendTokens(page, FIRST)
  await expect.poll(() => shown(page), { timeout: 2000 }).toBe(400)
  const { max } = growth(await page.evaluate(() => window.__frames))
  expect(max).toBeGreaterThanOrEqual(390)
  await ctx.close()
})

test('Stop freezes what is shown: the backlog is not typed out after the click', async ({ browser }) => {
  const { ctx, page } = await open(browser)
  await sendTokens(page, FIRST)
  await page.waitForTimeout(60)
  const before = await shown(page)
  expect(before).toBeGreaterThan(0)
  expect(before).toBeLessThan(400)
  await page.locator('button[title="Stop"]').click()
  const at = await shown(page)
  await page.waitForTimeout(500)
  expect(await shown(page)).toBeLessThanOrEqual(at + 30)
  await ctx.close()
})
