// The composer's focus ring (an outline drawn outside its box, over the bottom edge of the scrolling
// chat) must paint above scrolled chat content. Regression: a sticky table header (z-raised) sat
// above the composer, so scrolling a table under the composer cut the ring. An outline is not
// hit-testable, so elementFromPoint cannot see the bug; the check reads the painted pixel on the
// ring's top edge and compares it with the --focus-ring colour. The composer's own menus must
// still open above the chat.
import { test, expect } from '@playwright/test'
import { PNG } from 'pngjs'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { loadFixtures, newVariantContext } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const MODEL = sessionBody(ids.s1).messages[1].model
const SHOTS = process.env.COMPOSER_RING_SHOTS_DIR

const assistant = (id, content) => ({
  id: String(id),
  role: 'assistant',
  content,
  attachments: null,
  model: MODEL,
  prompt_tokens: 120,
  completion_tokens: 80,
  blocks: null,
  tool_calls: null,
  created_at: '2026-11-17T07:09:00.000Z',
  media_processing: null,
  intent_classify: null,
  reasoning: null,
})

const TABLE =
  '| Channel | Confirmed | Share |\n|---|---|---|\n' +
  Array.from({ length: 30 }, (_, i) => `| channel ${i} | ${i * 3} | ${i}% |`).join('\n')
const CODE = '```js\n' + Array.from({ length: 60 }, (_, i) => `const row${i} = ${i} * 2`).join('\n') + '\n```'
const TAIL = Array.from({ length: 40 }, (_, i) => `Filler paragraph ${i}.`).join('\n\n')

async function openWith(browser, theme, markdown) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const body = sessionBody(ids.s3)
  body.messages = [body.messages[0], assistant(9101, `${TAIL}\n\n${markdown}\n\n${TAIL}`)]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  )
  await page.goto(`/#/chat/${ids.s3}`)
  await page.locator('.prose-chat').first().waitFor()
  return { ctx, page, errors }
}

// scroll the chat so `target` straddles the composer's top edge, focus the box, return the ring geometry
async function ringUnder(page, targetSelector) {
  await page.locator('[data-tour="composer"] textarea').focus()
  return page.evaluate((sel) => {
    const composer = document.querySelector('[data-tour="composer"]')
    const target = document.querySelector(sel)
    let scroller = target.parentElement
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY) || scroller.classList.contains('table-scroll')) scroller = scroller.parentElement
    const top = composer.getBoundingClientRect().top
    scroller.scrollTop += target.getBoundingClientRect().top - (top - 24)
    const c = composer.getBoundingClientRect()
    const t = target.getBoundingClientRect()
    return { x: Math.floor(c.left + c.width / 2), y: Math.floor(c.top - 3), covers: t.top < c.top - 4 && t.bottom > c.top }
  }, targetSelector)
}

async function pixel(page, x, y) {
  const buf = await page.screenshot({ clip: { x, y, width: 1, height: 1 } })
  const { data } = PNG.sync.read(buf)
  return [data[0], data[1], data[2]]
}

async function ringColour(page) {
  return page.evaluate(() => {
    const p = document.createElement('i')
    p.style.color = 'var(--focus-ring)'
    document.body.appendChild(p)
    const c = getComputedStyle(p).color
    p.remove()
    return c.match(/\d+/g).slice(0, 3).map(Number)
  })
}

const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 12)

for (const theme of ['dark', 'light']) {
  for (const [name, md, sel] of [
    ['markdown table (sticky header)', TABLE, '.prose-chat .table-scroll thead th'],
    ['code block', CODE, '.prose-chat .code-block'],
  ]) {
    test(`the composer focus ring paints above a scrolled ${name} (${theme})`, async ({ browser }) => {
      const { ctx, page, errors } = await openWith(browser, theme, md)
      const geo = await ringUnder(page, sel)
      expect(geo.covers).toBe(true)
      await page.waitForTimeout(800) // let the mount transitions settle: they briefly isolate the message from the composer
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true })
        await page.screenshot({ path: path.join(SHOTS, `${theme}-${name.includes('table') ? 'table' : 'code'}.png`), clip: { x: 0, y: Math.max(0, geo.y - 120), width: 1280, height: 200 } })
      }
      const ring = await ringColour(page)
      const px = await pixel(page, geo.x, geo.y)
      expect(near(px, ring), `pixel ${px} vs ring ${ring}`).toBe(true)
      // the box itself: a point just inside it resolves to the composer
      const inside = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y + 8)?.closest('[data-tour="composer"]') !== null, geo)
      expect(inside).toBe(true)
      expect(errors).toEqual([])
      await ctx.close()
    })
  }
}

test('the composer menus still open above the scrolled chat', async ({ browser }) => {
  const { ctx, page, errors } = await openWith(browser, 'dark', TABLE)
  await ringUnder(page, '.prose-chat .table-scroll thead th')
  await page.keyboard.type('/')
  const list = page.getByRole('listbox', { name: 'Commands' })
  await expect(list).toBeVisible()
  const box = await list.boundingBox()
  const top = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[role="listbox"]') !== null, { x: box.x + box.width / 2, y: box.y + box.height / 2 })
  expect(top).toBe(true)
  expect(errors).toEqual([])
  await ctx.close()
})
