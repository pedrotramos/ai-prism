// Live build (slides T6): a slide is painted part by part while the model writes it. The
// stream is fed through window.__sse (real SSE frame shapes), so nothing here needs a model.
//
//   - the headline is on screen BEFORE the slide's `deck_slide` arrives, and later parts append
//   - the studio follows the slide being written; after the user navigates it never steals focus
//   - browser Back is not eaten (the persistent frame adds no history entry)
//   - a delta that carried a script, handler or remote image (a bug upstream) cannot run or fetch
//   - the finished slide replaces the live frame
import { mkdirSync } from 'node:fs'
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const sessionBlocks = JSON.parse(fx.routes[`GET /api/sessions/${ids.s1}/messages`].body).messages.find((m) => m.id === '60').blocks
const deckBlock = sessionBlocks.find((b) => b.type === 'deck-html')
const STUDIO = '[data-studio="deck"]'
const SHOTS = process.env.T6_SHOTS_DIR // optional: where the mid-build screenshots go (light and dark)

const SECTION = '<section class="slide" style="display:flex;flex-direction:column;gap:24px;padding:64px 72px;background:var(--background);color:var(--primary)">'
const HEAD = `${SECTION}<h2 style="font-size:44px;margin:0">Receita cresceu 12% no trimestre</h2>`
const CARDS = '<div style="display:flex;gap:24px"><div style="flex:1;padding:24px;border-radius:12px;background:var(--accent);color:#fff">Marketplace +18%</div><div style="flex:1;padding:24px;border-radius:12px;border:2px solid var(--primary)">Varejo +6%</div></div>'

async function openStream(page, baseURL, total = 3) {
  await page.goto(`${baseURL}/#/chat`)
  await sendPrompt(page, 'Build a 3-slide exec deck')
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate(
    ([sid, n]) => {
      window.__sse.push({ type: 'meta', sessionId: sid, isNew: true })
      window.__sse.push({ type: 'deck_stream_start', title: 'Q3 Exec Review', total: n })
    },
    [ids.s1, total],
  )
}
const delta = (page, index, chunk, extra = {}) => page.evaluate((e) => window.__sse.push({ type: 'deck_slide_delta', attempt: 0, ...e }), { index, chunk, ...extra })
const live = (page) => page.frameLocator(`${STUDIO} [data-deck-stage] [data-live-slide] iframe`)

test('the headline is visible before the slide finishes, then the blocks appear part by part', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await openStream(page, baseURL)
  const root = page.locator(STUDIO)

  const t0 = Date.now()
  await delta(page, 0, HEAD)
  await expect(live(page).locator('h2')).toHaveText('Receita cresceu 12% no trimestre')
  // first visible element well inside the design's 3 s (the stream is local here; the budget is the paint path)
  expect(Date.now() - t0).toBeLessThan(3000)
  // no finished slide exists yet: the rail slot is still a placeholder
  await expect(root.locator('nav iframe')).toHaveCount(0)
  await expect(live(page).getByText('Marketplace')).toHaveCount(0)

  await delta(page, 0, CARDS)
  await expect(live(page).getByText('Marketplace +18%')).toBeVisible()
  await expect(live(page).getByText('Varejo +6%')).toBeVisible()
  await expect(live(page).locator('h2')).toHaveText('Receita cresceu 12% no trimestre') // appended, not replaced

  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true })
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${SHOTS}/mid-build-dark.png` })
  }

  // the finished slide supersedes the live copy
  await page.evaluate((html) => window.__sse.push({ type: 'deck_slide', index: 0, html }), HEAD + CARDS + '</section>')
  await expect(root.locator('[data-deck-stage] [data-live-slide]')).toHaveCount(0)
  await expect(root.locator('[data-deck-stage] iframe')).toHaveCount(1)
  expect(errors).toEqual([])
  await ctx.close()
})

test('mid-build screenshot in the light theme', async ({ browser, baseURL }) => {
  test.skip(!SHOTS, 'T6_SHOTS_DIR not set')
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  await openStream(page, baseURL)
  await delta(page, 0, HEAD + CARDS)
  await expect(live(page).getByText('Varejo +6%')).toBeVisible()
  await page.waitForTimeout(300)
  mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: `${SHOTS}/mid-build-light.png` })
  await ctx.close()
})

test('the studio follows the slide being written until the user navigates, and Back is not hijacked', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await openStream(page, baseURL)
  const root = page.locator(STUDIO)
  const thumb = (n) => root.getByRole('button', { name: `Slide ${n}`, exact: true })

  await delta(page, 0, HEAD)
  await expect(thumb(1)).toHaveAttribute('aria-current', 'true')
  // slide 1 finished, slide 2 starts: focus follows to the one being written
  await page.evaluate((html) => window.__sse.push({ type: 'deck_slide', index: 0, html }), HEAD + '</section>')
  await delta(page, 1, SECTION + '<h2>Segunda</h2>')
  await expect(thumb(2)).toHaveAttribute('aria-current', 'true')

  const entries = await page.evaluate(() => history.length)
  for (let i = 0; i < 5; i++) await delta(page, 1, `<p>parte ${i}</p>`)
  await expect(live(page).getByText('parte 4')).toBeVisible()
  expect(await page.evaluate(() => history.length), 'the live frame is persistent: no history entry per update').toBe(entries)

  // the user goes back to slide 1; slide 3 starting must not pull them away
  await thumb(1).click()
  await expect(thumb(1)).toHaveAttribute('aria-current', 'true')
  await delta(page, 2, SECTION + '<h2>Terceira</h2>')
  await delta(page, 1, '<p>mais uma</p>')
  await page.waitForTimeout(500)
  await expect(thumb(1)).toHaveAttribute('aria-current', 'true')
  await ctx.close()
})

test('a partial slide that still carried a script, handler or remote image can neither run nor fetch', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  // the browser may log a CSP-blocked attempt as a request; what must never happen is an answer (the fetch leaving the machine)
  const answered = []
  page.on('response', (r) => answered.push(r.url()))
  const blocked = []
  page.on('requestfailed', (r) => blocked.push(`${r.url()} ${r.failure()?.errorText}`))
  const dialogs = []
  page.on('dialog', (d) => {
    dialogs.push(d.message())
    d.dismiss()
  })
  await openStream(page, baseURL)
  await delta(
    page,
    0,
    HEAD + '<img src="https://evil.example/p.png" onerror="alert(1)"><div onclick="alert(2)" style="background:url(https://evil.example/b.png)">x</div><script>alert(3)</script>',
  )
  await expect(live(page).locator('h2')).toBeVisible()
  await page.waitForTimeout(600)
  expect(dialogs).toEqual([])
  expect(answered.filter((u) => u.includes('evil.example'))).toEqual([])
  expect(blocked.filter((u) => u.includes('evil.example')).every((u) => /csp/i.test(u))).toBe(true)
  await ctx.close()
})

test('a replay from the start rebuilds the live view (re-attach)', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await openStream(page, baseURL)
  // what a re-attach replays: the persisted frames in order, a reset in the middle
  await delta(page, 0, HEAD)
  await delta(page, 0, CARDS)
  await delta(page, 0, HEAD + CARDS + '<p>fim</p>', { reset: true })
  await expect(live(page).getByText('fim')).toBeVisible()
  await expect(live(page).locator('h2')).toHaveCount(1)
  await ctx.close()
})
