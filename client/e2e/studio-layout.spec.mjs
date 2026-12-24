// With a studio open beside the chat (split view) the chat column is narrow. Two regressions from the 2.1.0
// user test: the composer ran edge to edge (its focus ring overflowed and lost its left border), and the turn
// rail sat on top of the messages. The composer keeps >= 12 px of clearance (ring included) on both sides, the
// rail lives in its own gutter and never intersects a message, the focused tick is a colour change only and a
// tick grows only on hover / focus-visible.
import { test, expect } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { loadFixtures, newVariantContext } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const SHOTS = process.env.STUDIO_LAYOUT_SHOTS === '1'
const EVIDENCE = process.env.STUDIO_LAYOUT_DIR || new URL('../../.kilobrain/release-2-0-1/qa/fb-studio-layout-evidence/', import.meta.url).pathname

const s1 = JSON.parse(fx.routes[`GET /api/sessions/${ids.s1}/messages`].body)
const docBlock = s1.messages.find((m) => m.id === '60').blocks.find((b) => b.type === 'document')
const MODEL = s1.messages[1].model
const row = (id, role, content) => ({ id: String(id), role, content, attachments: null, model: role === 'assistant' ? MODEL : null, prompt_tokens: 10, completion_tokens: 10, blocks: null, tool_calls: null, created_at: '2026-12-10T23:12:00.000Z', media_processing: null, intent_classify: null, reasoning: null })
const LONG = Array.from({ length: 6 }, (_, i) => `Paragraph ${i} of the answer with enough words to wrap over several lines in a narrow chat column.`).join('\n\n')
const thread = () => {
  const extra = []
  for (let i = 0; i < 4; i++) extra.push(row(900 + i * 2, 'user', `Extra question ${i + 1}?`), row(901 + i * 2, 'assistant', LONG))
  return { ...s1, messages: [...s1.messages, ...extra] }
}

async function open(browser, width, { studio = true } = {}) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  await ctx.route(`**/api/documents/${ids.doc}`, (r) => r.fulfill({ json: { document: { id: ids.doc, title: docBlock.title, markdown: docBlock.markdown } } }))
  await ctx.route(`**/api/sessions/${ids.s1}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(thread()) }))
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.setViewportSize({ width, height: 900 })
  await page.goto(`/#/chat/${ids.s1}`)
  await page.locator('[data-artifact-card="document"]').first().waitFor()
  if (studio) {
    const opener = page.locator('[data-artifact-card="document"] [data-card-primary]').first()
    await opener.scrollIntoViewIfNeeded()
    await opener.click()
    await page.locator('[data-studio="doc"]').waitFor()
    await page.waitForTimeout(500)
  }
  return { ctx, page, errors }
}

const dashes = (page) => page.getByRole('navigation', { name: 'Conversation turns' }).getByRole('button')

for (const width of [1101, 1280, 1440, 1728, 1920]) {
  test(`composer keeps >= 12 px clearance (ring included) in the chat column with a studio open (${width})`, async ({ browser }) => {
    const { ctx, page, errors } = await open(browser, width)
    await page.locator('[data-tour="composer"] textarea').focus()
    const g = await page.evaluate(() => {
      const main = document.querySelector('main')
      const c = document.querySelector('[data-tour="composer"]')
      const cs = getComputedStyle(c)
      const ring = cs.outlineStyle === 'none' ? 0 : parseFloat(cs.outlineWidth) + parseFloat(cs.outlineOffset)
      const m = main.getBoundingClientRect()
      const r = c.getBoundingClientRect()
      return { left: r.left - ring - m.left, right: m.right - (r.right + ring), ring }
    })
    expect(g.ring).toBeGreaterThan(0)
    expect(g.left).toBeGreaterThanOrEqual(12)
    expect(g.right).toBeGreaterThanOrEqual(12)
    // the footer disclaimer and the tool chips wrap inside the column (nothing wider than the composer)
    const overflow = await page.evaluate(() => {
      const c = document.querySelector('[data-tour="composer"]')
      const w = c.getBoundingClientRect()
      const bad = [...c.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().width && e.getBoundingClientRect().right > w.right + 1).length
      const p = [...c.parentElement.querySelectorAll('p')].find((e) => /Databricks|workspace|fonte|source/i.test(e.textContent || '')) ?? null
      return { bad, scroll: document.querySelector('main').scrollWidth - document.querySelector('main').clientWidth, p: p ? p.getBoundingClientRect().right - w.right : 0 }
    })
    expect(overflow.bad).toBe(0)
    expect(overflow.scroll).toBeLessThanOrEqual(0)
    expect(overflow.p).toBeLessThanOrEqual(1)
    expect(errors).toEqual([])
    await ctx.close()
  })

  test(`turn rail has its own gutter: no message intersects it, the focused tick differs in colour only (${width})`, async ({ browser }) => {
    const { ctx, page, errors } = await open(browser, width)
    await expect(dashes(page).first()).toBeVisible()
    const sc = page.locator('main div.overflow-y-auto').first()
    for (const top of [0, 400, 1200, 1e6]) {
      await sc.evaluate((e, t) => (e.scrollTop = t), top)
      await page.waitForTimeout(150)
      const hit = await page.evaluate(() => {
        const nav = document.querySelector('nav[aria-label="Conversation turns"]')
        const rail = [...nav.querySelectorAll('button')].map((b) => b.getBoundingClientRect()).filter((r) => r.height)
        const msgs = [...document.querySelectorAll('main [data-msg-role], main [data-artifact-card], main .prose-chat, main [data-turn] > *')].map((e) => e.getBoundingClientRect())
        const x = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
        const rects = rail.filter((r) => msgs.some((m) => m.width && x(r, m))).length
        // elementFromPoint: the point at each dash's centre resolves to the rail, never to a message
        const pts = nav.querySelectorAll('button')
        let over = 0
        for (const b of pts) {
          const r = b.getBoundingClientRect()
          if (!r.height) continue
          const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          if (el && !nav.contains(el)) over++
        }
        return { rects, over }
      })
      expect(hit).toEqual({ rects: 0, over: 0 })
    }
    // focused tick: colour differs from the others, length does not
    const tick = (i) => dashes(page).nth(i).locator('span')
    const info = (i) => tick(i).evaluate((e) => ({ w: e.getBoundingClientRect().width, bg: getComputedStyle(e).backgroundColor }))
    await page.mouse.move(5, 5)
    const n = await dashes(page).count()
    await sc.evaluate((e) => (e.scrollTop = e.scrollHeight))
    await page.waitForTimeout(400)
    const active = await dashes(page).evaluateAll((els) => els.findIndex((b) => b.getAttribute('aria-current') === 'true'))
    expect(active).toBeGreaterThanOrEqual(0)
    const other = active === 0 ? 1 : 0
    const a = await info(active)
    const o = await info(other)
    expect(a.bg).not.toBe(o.bg)
    expect(a.w).toBe(o.w)
    // hover grows the tick (and only that one)
    await dashes(page).nth(other).hover()
    await page.waitForTimeout(300)
    expect((await info(other)).w).toBeGreaterThan(o.w)
    expect(n).toBeGreaterThanOrEqual(3)
    expect(errors).toEqual([])
    await ctx.close()
  })
}

test('no studio open: the composer and the rail keep their layout', async ({ browser }) => {
  const { ctx, page, errors } = await open(browser, 1440, { studio: false })
  await expect(dashes(page).first()).toBeVisible()
  const g = await page.evaluate(() => {
    const m = document.querySelector('main').getBoundingClientRect()
    const r = document.querySelector('[data-tour="composer"]').getBoundingClientRect()
    return { left: r.left - m.left, right: m.right - r.right, width: r.width }
  })
  expect(g.left).toBeGreaterThan(100) // centred, max-w-3xl
  expect(Math.abs(g.left - g.right)).toBeLessThan(2)
  expect(g.width).toBe(768)
  expect(errors).toEqual([])
  await ctx.close()
})

test('screenshots at 1440 with a document open, composer focused and unfocused', async ({ browser }) => {
  test.skip(!SHOTS, 'evidence only: STUDIO_LAYOUT_SHOTS=1')
  const { ctx, page } = await open(browser, 1440)
  mkdirSync(EVIDENCE, { recursive: true })
  await page.mouse.move(5, 5)
  await page.screenshot({ path: `${EVIDENCE}1440-document-unfocused.png` })
  await page.locator('[data-tour="composer"] textarea').focus()
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${EVIDENCE}1440-document-focused.png` })
  await ctx.close()
})
