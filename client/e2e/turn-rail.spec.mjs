// Turn rail: the strip of dashes beside the thread (one per user turn), its hover card, click-to-jump, the
// active dash following the scroll, and the follow-the-tail flag while a turn streams with the rail visible.
// Runs on the built client behind the fixture server; the thread is served with page.route.
import { test, expect } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const EVIDENCE = new URL('../../.kilobrain/release-2-0-1/evidence/turn-rail/', import.meta.url).pathname
const SHOTS = process.env.TURN_RAIL_SHOTS === '1'

const base = JSON.parse(fx.routes[`GET /api/sessions/${ids.s3}/messages`].body)
const MODEL = JSON.parse(fx.routes[`GET /api/sessions/${ids.s1}/messages`].body).messages[1].model
const row = (id, role, content, created_at) => ({ id: String(id), role, content, attachments: null, model: role === 'assistant' ? MODEL : null, prompt_tokens: 10, completion_tokens: 10, blocks: null, tool_calls: null, created_at, media_processing: null, intent_classify: null, reasoning: null })
const LONG = Array.from({ length: 14 }, (_, i) => `Paragraph ${i} of the answer with some words to take space.`).join('\n\n')

function thread(turns) {
  const msgs = []
  for (let i = 0; i < turns; i++) {
    msgs.push(row(100 + i * 2, 'user', `Question number ${i + 1}?`, '2026-12-10T23:12:00.000Z'))
    msgs.push(row(101 + i * 2, 'assistant', i === 0 ? `## Heading\n\n**Bold** answer\n\n\`\`\`chart\n{"x":1}\n\`\`\`\n\n${LONG}` : LONG, '2026-12-10T23:13:00.000Z'))
  }
  return { ...base, messages: msgs }
}

async function open(browser, turns, variant = { theme: 'dark', mobile: false }) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(thread(turns)) }))
  await page.goto(`/#/chat/${ids.s3}`)
  await expect(page.locator('[data-msg-role="user"]').first()).toBeVisible()
  return { ctx, page, errors }
}
const scroller = (page) => page.locator('main div.overflow-y-auto').first()
const dashes = (page) => page.getByRole('navigation', { name: 'Conversation turns' }).getByRole('button')

test('hidden under three turns and on a phone', async ({ browser }) => {
  const a = await open(browser, 2)
  await expect(a.page.getByRole('navigation', { name: 'Conversation turns' })).toHaveCount(0)
  await a.ctx.close()
  const b = await open(browser, 5, { theme: 'light', mobile: true })
  await expect(dashes(b.page).first()).toBeHidden()
  await b.ctx.close()
})

test('one dash per user turn; hover opens the card with prompt, clean snippet and timestamp', async ({ browser }) => {
  const { ctx, page, errors } = await open(browser, 6)
  await expect(dashes(page)).toHaveCount(6)
  await dashes(page).nth(0).hover()
  const card = page.getByRole('tooltip')
  await expect(card).toBeVisible()
  await expect(card).toContainText('Question number 1?')
  await expect(card).toContainText('Heading Bold answer Paragraph 0')
  await expect(card).not.toContainText('```')
  await expect(card).not.toContainText('{"x"')
  await expect(card).toContainText('Dec 10, 11:12 PM')
  if (SHOTS) {
    mkdirSync(EVIDENCE, { recursive: true })
    await page.waitForTimeout(500)
    await page.screenshot({ path: `${EVIDENCE}hover-dark.png` })
  }
  await page.mouse.move(700, 400)
  await expect(card).toHaveCount(0)
  expect(errors).toEqual([])
  await ctx.close()
})

test('click jumps to the turn and leaves it there; the active dash follows the scroll', async ({ browser }) => {
  const { ctx, page } = await open(browser, 6)
  const sc = scroller(page)
  await sc.evaluate((e) => (e.scrollTop = e.scrollHeight))
  await expect(dashes(page).nth(5)).toHaveAttribute('aria-current', 'true')
  await dashes(page).nth(2).click()
  const target = page.locator('[data-turn]').nth(2)
  await expect.poll(async () => Math.abs((await target.boundingBox()).y - (await sc.boundingBox()).y)).toBeLessThan(60)
  await expect(dashes(page).nth(2)).toHaveAttribute('aria-current', 'true')
  // the jump let go of the tail: it stays there
  // the animation has ended (the position stops changing) and the tail is still let go
  let last = -1
  await expect.poll(async () => { const t = await sc.evaluate((e) => e.scrollTop); const same = t === last; last = t; return same }).toBe(true)
  expect(await sc.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight)).toBeGreaterThan(300)
  await sc.evaluate((e) => (e.scrollTop = 0))
  await expect(dashes(page).nth(0)).toHaveAttribute('aria-current', 'true')
  await ctx.close()
})

test('keyboard: arrows move between dashes, Enter jumps', async ({ browser }) => {
  const { ctx, page } = await open(browser, 5)
  await dashes(page).nth(0).focus()
  await page.keyboard.press('ArrowDown')
  await expect(dashes(page).nth(1)).toBeFocused()
  await page.keyboard.press('End')
  await expect(dashes(page).nth(4)).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await expect(dashes(page).nth(3)).toHaveAttribute('aria-current', 'true')
  await ctx.close()
})

test('streaming with the rail visible keeps following the tail; the rail gains the new turn', async ({ browser }) => {
  const { ctx, page } = await open(browser, 4)
  const sc = scroller(page)
  await sc.evaluate((e) => (e.scrollTop = e.scrollHeight))
  await sendPrompt(page, 'A fifth question')
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate((sid) => window.__sse.push({ type: 'meta', sessionId: sid, isNew: false }), ids.s3)
  for (let i = 0; i < 12; i++) await page.evaluate((i) => window.__sse.push({ type: 'token', value: `Streaming paragraph ${i} with enough words to wrap a line or two.\n\n` }), i)
  await expect(dashes(page)).toHaveCount(5)
  await expect.poll(() => sc.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight)).toBeLessThan(5)
  await page.evaluate(() => window.__sse.end())
  if (SHOTS) await page.screenshot({ path: `${EVIDENCE}streaming-dark.png` })
  await ctx.close()
})

test('clicking an older turn during a stream releases follow-the-tail', async ({ browser }) => {
  const { ctx, page } = await open(browser, 4)
  const sc = scroller(page)
  await sc.evaluate((e) => (e.scrollTop = e.scrollHeight))
  await sendPrompt(page, 'A fifth question')
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate((sid) => window.__sse.push({ type: 'meta', sessionId: sid, isNew: false }), ids.s3)
  await page.evaluate(() => window.__sse.push({ type: 'token', value: 'Initial streaming paragraph with enough content to render.' }))
  await expect(dashes(page)).toHaveCount(5)
  await dashes(page).nth(1).click()
  const target = page.locator('[data-turn]').nth(1)
  await expect.poll(async () => Math.abs((await target.boundingBox()).y - (await sc.boundingBox()).y)).toBeLessThan(60)
  for (let i = 0; i < 12; i++) await page.evaluate((i) => window.__sse.push({ type: 'token', value: `More streamed content ${i} with enough words to wrap lines.\n\n` }), i)
  await expect.poll(() => sc.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight)).toBeGreaterThan(300)
  await page.evaluate(() => window.__sse.end())
  await ctx.close()
})

const railList = (page) => page.getByRole('navigation', { name: 'Conversation turns' }).locator('div.overflow-y-auto')
const inViewport = (page, box) => {
  const vp = page.viewportSize()
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height)
}

// QA r2's red test, verbatim: the last dash of a 200-turn thread, rail scrolled to its end
test('a 200-turn hover card stays beside its dash and inside the viewport', async ({ browser }) => {
  const { ctx, page } = await open(browser, 200)
  try {
    const nav = page.getByRole('navigation', { name: 'Conversation turns' })
    const list = nav.locator('div.overflow-y-auto')
    await list.evaluate((element) => { element.scrollTop = element.scrollHeight })
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
    const dash = dashes(page).last()
    await expect(dash).toBeVisible()
    await dash.hover()
    const card = page.getByRole('tooltip')
    await expect(card).toBeVisible()
    const [cardBox, dashBox] = [await card.boundingBox(), await dash.boundingBox()]
    const viewport = page.viewportSize()
    expect(cardBox.y).toBeGreaterThanOrEqual(0)
    expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(viewport.height)
    expect(cardBox.y).toBeLessThan(dashBox.y + dashBox.height)
    expect(cardBox.y + cardBox.height).toBeGreaterThan(dashBox.y)
    expect(cardBox.x).toBeGreaterThan(dashBox.x)
  } finally {
    await ctx.close()
  }
})

test('200 turns, rail at the top: the first dash card does not rise above the chat scroller', async ({ browser }) => {
  const { ctx, page } = await open(browser, 200)
  await dashes(page).first().hover()
  const card = page.getByRole('tooltip')
  await expect(card).toBeVisible()
  const [c, sc] = [await card.boundingBox(), await scroller(page).boundingBox()]
  expect(c.y).toBeGreaterThanOrEqual(sc.y)
  inViewport(page, c)
  await ctx.close()
})

test('5 turns: the card is centered on a middle dash', async ({ browser }) => {
  const { ctx, page } = await open(browser, 5)
  await dashes(page).nth(2).hover()
  const card = page.getByRole('tooltip')
  await expect(card).toBeVisible()
  const [c, d] = [await card.boundingBox(), await dashes(page).nth(2).boundingBox()]
  expect(Math.abs(c.y + c.height / 2 - (d.y + d.height / 2))).toBeLessThanOrEqual(2)
  expect(c.x).toBeGreaterThan(d.x)
  await ctx.close()
})

test('200 turns: focusing a dash and pressing End shows the card of the last one inside the viewport', async ({ browser }) => {
  const { ctx, page } = await open(browser, 200)
  await dashes(page).first().focus()
  await page.keyboard.press('End')
  await expect(dashes(page).last()).toBeFocused()
  const card = page.getByRole('tooltip')
  await expect(card).toBeVisible()
  await expect(card).toContainText('Question number 200?')
  inViewport(page, await card.boundingBox())
  await ctx.close()
})

test('the card follows its dash when the rail list scrolls under a focused dash', async ({ browser }) => {
  const { ctx, page } = await open(browser, 200)
  const list = railList(page)
  await dashes(page).nth(40).focus()
  const card = page.getByRole('tooltip')
  await expect(card).toBeVisible()
  const before = await card.boundingBox()
  await list.evaluate((e) => { e.scrollTop += 36 })
  const dash = dashes(page).nth(40)
  await expect.poll(async () => {
    const [c, d] = [await card.boundingBox(), await dash.boundingBox()]
    return Math.abs(c.y + c.height / 2 - (d.y + d.height / 2))
  }).toBeLessThanOrEqual(2)
  expect(Math.abs((await card.boundingBox()).y - before.y)).toBeGreaterThan(20)
  await ctx.close()
})

test('the card is fixed and its style attribute holds only the two --turn-card-* properties', async ({ browser }) => {
  const { ctx, page } = await open(browser, 6)
  await dashes(page).nth(2).hover()
  const card = page.getByRole('tooltip')
  await expect(card).toBeVisible()
  expect(await card.evaluate((e) => getComputedStyle(e).position)).toBe('fixed')
  const decls = await card.evaluate((e) => (e.getAttribute('style') || '').split(';').map((x) => x.trim()).filter(Boolean))
  expect(decls.length).toBe(2)
  for (const d of decls) expect(d).toMatch(/^--turn-card-[xy]:/)
  await ctx.close()
})

test('resizing the window while the card is shown keeps it inside', async ({ browser }) => {
  const { ctx, page } = await open(browser, 200)
  await railList(page).evaluate((e) => { e.scrollTop = e.scrollHeight })
  await dashes(page).last().focus()
  const card = page.getByRole('tooltip')
  await expect(card).toBeVisible()
  await page.setViewportSize({ width: 1280, height: 600 })
  await expect.poll(async () => { const b = await card.boundingBox(); return b.y + b.height }).toBeLessThanOrEqual(600)
  expect((await card.boundingBox()).y).toBeGreaterThanOrEqual(0)
  await ctx.close()
})

test('screenshots: the card at the last dash of a 200-turn thread, light and dark', async ({ browser }) => {
  test.skip(!SHOTS, 'evidence only')
  mkdirSync(EVIDENCE, { recursive: true })
  for (const theme of ['light', 'dark']) {
    const { ctx, page } = await open(browser, 200, { theme, mobile: false })
    await railList(page).evaluate((e) => { e.scrollTop = e.scrollHeight })
    await dashes(page).last().hover()
    const card = page.getByRole('tooltip')
    await expect(card).toBeVisible()
    await expect(card).toHaveCSS('opacity', '1')
    await page.screenshot({ path: `${EVIDENCE}long-thread-last-dash-${theme}.png` })
    await ctx.close()
  }
})

test('screenshots: rail and card in light and dark', async ({ browser }) => {
  test.skip(!SHOTS, 'evidence only')
  mkdirSync(EVIDENCE, { recursive: true })
  for (const theme of ['light', 'dark']) {
    const { ctx, page } = await open(browser, 7, { theme, mobile: false })
    await scroller(page).evaluate((e) => (e.scrollTop = e.scrollHeight / 2))
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${EVIDENCE}rail-${theme}.png` })
    await dashes(page).nth(3).hover()
    await expect(page.getByRole('tooltip')).toBeVisible()
    await page.waitForTimeout(500)
    await page.screenshot({ path: `${EVIDENCE}rail-card-${theme}.png` })
    await ctx.close()
  }
})
