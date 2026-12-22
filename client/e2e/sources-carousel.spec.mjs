// Sources carousel (ui-polish-r3 P2, request item 1): the sources under an answer are a horizontal
// carousel: 3 full cards plus about 1/3 of the 4th as the hint that more exist (fewer full cards on
// narrow widths, always a partial next one), prev/next buttons only when it overflows, list semantics.
// The server is mocked exactly like citations.spec.mjs: the persisted `sources` field is served with page.route.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { writeFileSync, mkdirSync } from 'node:fs'
import { loadFixtures, newVariantContext, AXE_TAGS } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const MODEL = sessionBody(ids.s1).messages[1].model
// optional: absolute directory for the screenshots that go into the PR evidence
const SHOTS = process.env.CAROUSEL_SHOTS_DIR || ''

const sources = (count) =>
  Array.from({ length: count }, (_, i) => ({
    id: `S${i + 1}`, n: i + 1, kind: 'document', title: `Documento ${i + 1}.pdf`, page: String(i + 1), toolCallId: `c${i + 1}`,
  }))
const assistant = (count, list = sources(count)) => ({
  id: '9300', role: 'assistant', content: 'Resposta com fontes.', attachments: null, model: MODEL, prompt_tokens: 1, completion_tokens: 1,
  blocks: null, tool_calls: null, created_at: '2026-11-17T07:09:00.000Z', media_processing: null, intent_classify: null, reasoning: null,
  sources: list,
})

async function open(browser, count, variant = { theme: 'dark', mobile: false }, list) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  const body = sessionBody(ids.s3)
  body.messages = [body.messages[0], assistant(count, list)]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  await page.goto(`/#/chat/${ids.s3}`)
  const strip = page.getByRole('region', { name: 'Sources' })
  await expect(strip).toBeVisible()
  return { ctx, page, strip }
}

// geometry of the list and its items, in CSS px
const geometry = (strip) =>
  strip.evaluate((el) => {
    const list = el.querySelector('[role="list"]')
    const r = list.getBoundingClientRect()
    return {
      listW: r.width,
      scrollable: list.scrollWidth > list.clientWidth + 1,
      scrollLeft: list.scrollLeft,
      items: [...list.querySelectorAll('[role="listitem"]')].map((li) => {
        const b = li.getBoundingClientRect()
        const vis = Math.max(0, Math.min(b.right, r.right) - Math.max(b.left, r.left))
        return { w: b.width, visible: vis / b.width }
      }),
    }
  })
const shot = async (page, strip, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  writeFileSync(`${SHOTS}/${name}.png`, await page.locator('[data-msg-role="assistant"]').first().screenshot())
}

test('8 sources: list semantics, 3 full cards and about 1/3 of the 4th on desktop', async ({ browser }) => {
  const { ctx, page, strip } = await open(browser, 8)
  await expect(strip.getByRole('list')).toBeVisible()
  await expect(strip.getByRole('listitem')).toHaveCount(8)
  const g = await geometry(strip)
  expect(g.scrollable).toBe(true)
  for (const i of [0, 1, 2]) expect(g.items[i].visible).toBeGreaterThan(0.99)
  expect(g.items[3].visible).toBeGreaterThan(0.26) // ~1/3 within tolerance
  expect(g.items[3].visible).toBeLessThan(0.4)
  expect(g.items[4].visible).toBe(0)
  await shot(page, strip, 'after-desktop-8')
  // axe reads the painted colors: let the message's entrance and the card transitions finish first
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))))
  const axe = await new AxeBuilder({ page }).include('[data-msg-role="assistant"]').withTags(AXE_TAGS).analyze()
  expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)).toEqual([])
  await ctx.close()
})

test('prev/next buttons scroll the carousel and dim at the ends', async ({ browser }) => {
  const { ctx, strip } = await open(browser, 8)
  const nav = (name) => strip.locator(`button.src-nav--${name}`)
  await expect(nav('next')).toBeVisible()
  await expect(nav('next')).toHaveAccessibleName('Next sources')
  await expect(nav('prev')).toHaveAttribute('aria-label', 'Previous sources')
  await expect(nav('prev')).toHaveAttribute('aria-disabled', 'true') // at the start there is nothing before
  await nav('next').click()
  await expect.poll(async () => (await geometry(strip)).scrollLeft).toBeGreaterThan(50)
  await expect(nav('prev')).toHaveAttribute('aria-disabled', 'false')
  await nav('next').focus()
  for (let i = 0; i < 6 && (await nav('next').getAttribute('aria-disabled')) !== 'true'; i++) {
    await nav('next').click()
    await page_settled(strip)
  }
  await expect(nav('next')).toHaveAttribute('aria-disabled', 'true') // at the end
  await expect(nav('next')).toBeFocused() // the button keeps focus, only dimmed
  await nav('prev').click()
  await expect(nav('next')).toHaveAttribute('aria-disabled', 'false')
  await ctx.close()
})
// waits for a smooth scroll to stop
const page_settled = async (strip) => {
  let last = -1
  for (let i = 0; i < 40; i++) {
    const now = (await geometry(strip)).scrollLeft
    if (now === last) return
    last = now
    await new Promise((r) => setTimeout(r, 60))
  }
}

test('arrow keys move focus between the cards', async ({ browser }) => {
  const { ctx, page, strip } = await open(browser, 8)
  const cards = strip.locator('button[data-source-card]')
  await cards.nth(2).focus()
  await page.keyboard.press('ArrowRight')
  await expect(cards.nth(3)).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(cards.nth(2)).toBeFocused()
  await ctx.close()
})

for (const count of [2, 3]) {
  test(`${count} sources: no peek, no buttons, nothing to scroll`, async ({ browser }) => {
    const { ctx, page, strip } = await open(browser, count)
    await expect(strip.getByRole('listitem')).toHaveCount(count)
    await expect(strip.getByRole('button', { name: /Next sources|Previous sources/ })).toHaveCount(0)
    const g = await geometry(strip)
    expect(g.scrollable).toBe(false)
    for (const it of g.items) expect(it.visible).toBeGreaterThan(0.99)
    await shot(page, strip, `after-desktop-${count}`)
    await ctx.close()
  })
}

test('narrow widths: fewer full cards, always a partial next one', async ({ browser }) => {
  const { ctx, page, strip } = await open(browser, 8, { theme: 'dark', mobile: true })
  const g = await geometry(strip)
  const full = g.items.filter((i) => i.visible > 0.99).length
  expect(full).toBeLessThan(3)
  expect(full).toBeGreaterThan(0)
  expect(g.items[full].visible).toBeGreaterThan(0.2)
  expect(g.items[full].visible).toBeLessThan(0.5)
  await shot(page, strip, 'after-mobile-8')
  await ctx.close()
})

test('the +N consulted disclosure still works (uncited sources stay behind it)', async ({ browser }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const body = sessionBody(ids.s3)
  const row = assistant(6)
  row.sources = row.sources.map((s, i) => ({ ...s, n: i < 2 ? i + 1 : null }))
  body.messages = [body.messages[0], row]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  await page.goto(`/#/chat/${ids.s3}`)
  const strip = page.getByRole('region', { name: 'Sources' })
  await expect(strip.locator('button[data-source-card]')).toHaveCount(2)
  await strip.getByRole('button', { name: /\+4 consulted/ }).click()
  await expect(strip.locator('button[data-source-card]')).toHaveCount(6)
  await ctx.close()
})

for (const variant of [
  { name: 'desktop-dark', theme: 'dark', mobile: false },
  { name: 'mobile-light', theme: 'light', mobile: true },
]) {
  test(`visible navigation buttons do not cover card titles (${variant.name})`, async ({ browser }) => {
    const { ctx, strip } = await open(browser, 8, variant)
    const coversTitle = await strip.locator('[data-src-carousel]').evaluate((root) => {
      const list = root.querySelector('[role="list"]')
      const listRect = list.getBoundingClientRect()
      const titles = [...list.querySelectorAll('.src-title')]
      return [...root.querySelectorAll('.src-nav')]
        .filter((button) => getComputedStyle(button).visibility !== 'hidden')
        .some((button) => {
          const nav = button.getBoundingClientRect()
          return titles.some((title) => {
            const text = title.getBoundingClientRect()
            const left = Math.max(listRect.left, nav.left, text.left)
            const right = Math.min(listRect.right, nav.right, text.right)
            const top = Math.max(listRect.top, nav.top, text.top)
            const bottom = Math.min(listRect.bottom, nav.bottom, text.bottom)
            return right > left && bottom > top
          })
        })
    })
    expect(coversTitle).toBe(false)
    await ctx.close()
  })
}

test('narrow message columns reduce the number of full cards', async ({ browser }) => {
  for (const { width, expectedFull } of [
    { width: 600, expectedFull: 2 },
    { width: 480, expectedFull: 1 },
  ]) {
    const { ctx, strip } = await open(browser, 8, { theme: 'dark', mobile: false })
    await strip.locator('[data-src-carousel]').evaluate((root, columnWidth) => {
      root.style.width = `${columnWidth}px`
    }, width)
    // the card count follows the measured width: it settles on the next frame after the resize
    const fullCards = async () => (await geometry(strip)).items.filter((item) => item.visible > 0.99).length
    await expect.poll(fullCards, { message: `column width ${width}px` }).toBe(expectedFull)
    const g = await geometry(strip)
    const full = expectedFull
    expect(g.items[full].visible).toBeGreaterThan(0.2)
    expect(g.items[full].visible).toBeLessThan(0.5)
    await ctx.close()
  }
})

// ---- the kinds of item 30 (A30-3): Genie One routed to an agent, read views and knowledge, never invented labels ----
const HOST = 'https://example.cloud.databricks.com'
const KINDS = [
  { id: 'S1', n: 1, kind: 'genie-agent', title: 'Vendas Brasil', explorerUrl: `${HOST}/genie/rooms/0123456789abcdef0123456789abcdef`, toolCallId: 'c1' },
  { id: 'S2', n: 2, kind: 'uc-view', title: 'vw_receita', fullName: 'main.vendas.vw_receita', explorerUrl: `${HOST}/explore/data/main/vendas/vw_receita`, toolCallId: 'c1' },
  { id: 'S3', n: 3, kind: 'uc-metric-view', title: 'mv_margem', fullName: 'main.vendas.mv_margem', toolCallId: 'c1' },
  { id: 'S4', n: 4, kind: 'genie-thread', title: 'Receita por região', url: `${HOST}/one/chat/threads/fedcba9876543210fedcba9876543210`, toolCallId: 'c1' },
  { id: 'S5', n: 5, kind: 'knowledge', title: 'Conhecimento do Genie', count: 4, toolCallId: 'c1' },
  { id: 'S6', n: 6, kind: 'quantum-ledger', title: 'Fonte futura', toolCallId: 'c1' },
]
const card = (strip, title) => strip.locator('[data-source-card]', { hasText: title })

for (const variant of [
  { name: 'dark', theme: 'dark', mobile: false },
  { name: 'light', theme: 'light', mobile: false },
]) {
  test(`new source kinds: labels, count, links and neutral fallback (${variant.name})`, async ({ browser }) => {
    const { ctx, page, strip } = await open(browser, KINDS.length, variant, KINDS)
    await expect(card(strip, 'Vendas Brasil').locator('.src-kind')).toHaveText('Genie Agent')
    await expect(card(strip, 'vw_receita').locator('.src-kind')).toHaveText('View')
    await expect(card(strip, 'mv_margem').locator('.src-kind')).toHaveText('Metric view')
    await expect(card(strip, 'Receita por região').locator('.src-kind')).toHaveText('Genie One chat')
    await expect(card(strip, 'Conhecimento do Genie').locator('.src-kind')).toHaveText('Knowledge')
    await expect(card(strip, 'Conhecimento do Genie').locator('.src-via')).toHaveText('4 knowledge snippets')
    // unknown kind: neutral label, not "Tool"
    await expect(card(strip, 'Fonte futura').locator('.src-kind')).toHaveText('Source')
    // the five new kinds draw five different icons, and the unknown one a sixth
    const glyphs = await strip.locator('[data-source-card] .src-top svg').evaluateAll((els) => els.map((e) => e.innerHTML))
    expect(new Set(glyphs).size).toBe(6)
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))))
    await shot(page, strip, `kinds-${variant.name}`)
    await strip.locator('[role="list"]').evaluate((el) => el.scrollTo({ left: el.scrollWidth, behavior: 'instant' }))
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    await shot(page, strip, `kinds-${variant.name}-end`)
    // "Open in Databricks" only where a link exists
    const links = async (title) => {
      await card(strip, title).click()
      const pop = page.locator('[data-source-popover]')
      await expect(pop).toBeVisible()
      const out = await pop.getByRole('link', { name: 'Open in Databricks' }).evaluateAll((a) => a.map((x) => x.getAttribute('href')))
      await page.keyboard.press('Escape')
      return out
    }
    await strip.locator('[role="list"]').evaluate((el) => el.scrollTo({ left: 0, behavior: 'instant' }))
    await card(strip, 'Vendas Brasil').click()
    await expect(page.locator('[data-source-popover]')).toBeVisible()
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/kinds-${variant.name}-popover.png` })
    await page.keyboard.press('Escape')
    expect(await links('Vendas Brasil')).toEqual([KINDS[0].explorerUrl])
    expect(await links('vw_receita')).toEqual([KINDS[1].explorerUrl])
    expect(await links('mv_margem')).toEqual([])
    expect(await links('Conhecimento do Genie')).toEqual([])
    // axe reads the painted colors
    const axe = await new AxeBuilder({ page }).include('[data-msg-role="assistant"]').withTags(AXE_TAGS).analyze()
    expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)).toEqual([])
    await ctx.close()
  })
}

test.describe("qa-p2-r2-narrow-overflow", () => {
  const fx = loadFixtures()
  const { ids } = fx
  const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
  const model = sessionBody(ids.s1).messages[1].model

  for (const width of [640, 480]) {
    test(`three sources at ${width}px keep controls when the measured cards overflow`, async ({ browser }) => {
      const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
      const page = await ctx.newPage()
      const body = sessionBody(ids.s3)
      body.messages = [
        body.messages[0],
        {
          id: '9399',
          role: 'assistant',
          content: 'Response with sources.',
          attachments: null,
          model,
          prompt_tokens: 1,
          completion_tokens: 1,
          blocks: null,
          tool_calls: null,
          created_at: '2026-11-17T07:09:00.000Z',
          media_processing: null,
          intent_classify: null,
          reasoning: null,
          sources: Array.from({ length: 3 }, (_, i) => ({
            id: `R${i + 1}`,
            n: i + 1,
            kind: 'document',
            title: `Documento ${i + 1}.pdf`,
            page: String(i + 1),
            toolCallId: `r${i + 1}`,
          })),
        },
      ]
      await page.route(`**/api/sessions/${ids.s3}/messages`, (r) =>
        r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      )
      await page.goto(`/#/chat/${ids.s3}`)

      const carousel = page.getByRole('region', { name: 'Sources' }).locator('[data-src-carousel]')
      const list = carousel.locator('[role="list"]')
      await expect(list).toBeVisible()
      await carousel.evaluate((el, w) => {
        el.style.width = `${w}px`
      }, width)
      await expect.poll(() => list.getAttribute('data-fit')).toBe(width === 480 ? '1' : '2')
      await expect.poll(() => list.evaluate((el) => el.scrollWidth > el.clientWidth + 1)).toBe(true)
      await expect(carousel.locator('.src-nav')).toHaveCount(2)
      await ctx.close()
    })
  }
})
