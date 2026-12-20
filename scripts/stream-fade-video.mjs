// Records the streaming reveal against the fixture server (a held SSE stream fed in bursts) as short videos + a screenshot, preference off vs on.
//   node client/e2e/fixture-server.mjs --port 4392 &   E2E_BASE=http://127.0.0.1:4392 OUT=<dir> node scripts/stream-fade-video.mjs
import { chromium } from '@playwright/test'
import { mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { loadFixtures, sendPrompt } from '../client/e2e/lib.mjs'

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

const BASE = process.env.E2E_BASE || 'http://127.0.0.1:4392'
const OUT = process.env.OUT || 'evidence'
mkdirSync(OUT, { recursive: true })
const { ids } = loadFixtures()
const words = 'the quarterly numbers show revenue growing in every region while costs stayed flat across the portfolio and the team shipped the new pricing model ahead of plan'.split(' ')
const ANSWER = Array.from({ length: 6 }, (_, p) => `## Section ${p + 1}\n\n` + Array.from({ length: 70 }, (_, i) => words[(i * 7 + p) % words.length]).join(' ') + '.\n\n- point one **bold**\n- point two\n').join('\n')

async function record(name, { pref, burst, gap }) {
  const browser = await chromium.launch()
  const tmp = `${OUT}/_tmp-${name}`
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1000, height: 700 }, recordVideo: { dir: tmp, size: { width: 1000, height: 700 } } })
  await ctx.addInitScript(HELD_STREAM)
  await ctx.addInitScript((v) => { localStorage.setItem('prism-theme', 'light'); if (v) localStorage.setItem('prism-smooth-stream', v) }, pref)
  const page = await ctx.newPage()
  await page.goto(`${BASE}/#/chat`)
  await sendPrompt(page, 'Summarise the quarter')
  await page.waitForFunction(() => !!window.__held)
  await page.evaluate((sid) => window.__held.send({ type: 'meta', sessionId: sid, isNew: true }), ids.s2)
  const n = Math.min(ANSWER.length, 2400)
  for (let i = 0; i < n; i += burst) {
    await page.evaluate((v) => window.__held.send({ type: 'token', value: v }), ANSWER.slice(i, i + burst))
    await page.waitForTimeout(gap)
    if (i / burst === 4) await page.screenshot({ path: `${OUT}/${name}.png` })
  }
  await page.waitForTimeout(600)
  await ctx.close()
  renameSync(`${tmp}/${readdirSync(tmp)[0]}`, `${OUT}/${name}.webm`)
  rmdirSync(tmp)
  await browser.close()
}
// fast: 200 tok/s in 40-token bursts (~200 chars / 200 ms); slow: 20 tok/s (~20 chars / 200 ms)
await record('fast-before-fade-off', { pref: 'off', burst: 200, gap: 200 })
await record('fast-after-fade-on', { pref: '', burst: 200, gap: 200 })
await record('slow-before-fade-off', { pref: 'off', burst: 20, gap: 200 })
await record('slow-after-fade-on', { pref: '', burst: 20, gap: 200 })
