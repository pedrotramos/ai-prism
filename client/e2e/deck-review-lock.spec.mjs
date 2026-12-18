// Visual review UX (slides T8, design-slides §4.5 and §7.1): while an AI edit reviews the deck the studio says so, and
//   - the editor is off (the V3 lock) but navigation, the rail and Present stay free, and focus is never stolen after a manual navigation
//   - the rail chips follow the review events: building, checking, fixing, then ok | fixed | n alerts
//   - the persisted review (`deck.review` as the API returns it) is summarised in the studio and in the chat card; an incomplete review never reads as success
//   - the banner and the summary are localized (pt, en, es)
// The turn stream is fed through window.__sse and the versions API from page.route, so nothing here needs a model.
import { mkdirSync } from 'node:fs'
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loadFixtures, newVariantContext, sendPrompt, contextOptions, FETCH_SHIM, AXE_TAGS } from './lib.mjs'

const VIEWPORT = { width: 1280, height: 800 } // the review screenshots are taken at 1280 px

test.describe.configure({ mode: 'parallel' }) // every test opens its own context: the spec is safe to run on 4 workers

const fx = loadFixtures()
const { ids } = fx
const STUDIO = '[data-studio="deck"]'
const SHOTS = process.env.T8_SHOTS_DIR // optional: where the screenshots go
const shot = async (page, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.waitForTimeout(700) // the slide iframes paint after the studio's fade-in
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}
const axeClean = async (page) => {
  await page.waitForTimeout(900) // the studio and its banners fade in: axe must read the settled colors
  const res = await new AxeBuilder({ page }).include(STUDIO).exclude('iframe').withTags(AXE_TAGS).analyze()
  expect(res.violations.map((x) => `${x.id} (${x.nodes.length}): ${x.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([])
}
const EMIT = `window.emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }))`

const FINDINGS = [
  { index: 1, rule: 'text_overflow', text: 'Receita cresceu 12% no trimestre' },
  { index: 1, rule: 'contrast', text: 'Rodapé' },
  { index: 2, rule: 'text_overflow', text: '' },
]
const REVIEW_INCOMPLETE = { checked: 3, fixed: 1, issues: 2, skipped: 0, remaining: { text_overflow: 2, contrast: 1 }, mode: 'full', findings: FINDINGS }
const REVIEW_OLD = { checked: 3, fixed: 1, issues: 2, skipped: 0, remaining: { text_overflow: 2, contrast: 1 }, mode: 'full' } // a deck reviewed before the findings were persisted
const REVIEW_PASSED = { checked: 3, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'full' }
const REVIEW_SKIPPED = { checked: 0, fixed: 0, issues: 0, skipped: 3, remaining: {}, mode: 'full' }

/** The persisted deck of the fixture with a `review`, and a /state that follows `model.phase`. */
async function open(browser, { theme = 'dark', locale = 'en-US', review = undefined } = {}) {
  const model = { phase: 'idle', review }
  const ctx = await browser.newContext({ ...contextOptions({ theme, mobile: false, locale }), viewport: VIEWPORT })
  await ctx.addInitScript((th) => { try { localStorage.setItem('prism-theme', th) } catch {} }, theme)
  await ctx.addInitScript(FETCH_SHIM)
  await ctx.addInitScript(EMIT)
  await ctx.route(`**/api/decks/${ids.deck}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const r = await route.fetch()
    const body = await r.json()
    // the REAL server shape: GET /api/decks/:id spreads the row's meta onto the deck (server/db.ts getDeck), so the review is `deck.review`, never `deck.meta.review`
    if (model.review) body.deck = { ...body.deck, review: model.review }
    return route.fulfill({ response: r, json: body })
  })
  await ctx.route(`**/api/artifacts/deck/${ids.deck}/state`, async (route) => {
    const r = await route.fetch()
    const body = await r.json()
    return route.fulfill({ response: r, json: { ...body, phase: model.phase, ...(model.phase !== 'idle' ? { retryAfterMs: 1500 } : {}) } })
  })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  return { ctx, page, model, errors }
}

async function openDeckStudio(page, baseURL) {
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const btn = page.locator('[data-artifact-card="deck"] [data-card-primary]').first()
  await btn.waitFor()
  await btn.scrollIntoViewIfNeeded()
  await btn.click()
  const root = page.locator(STUDIO)
  await root.waitFor()
  await root.locator('iframe').first().waitFor()
  await page.waitForTimeout(400)
  return root
}
const phase = (page, p) => page.evaluate(([id, ph]) => window.emit('prism:artifact-phase', { artifactKind: 'deck', artifactId: id, phase: ph }), [ids.deck, p])

for (const theme of ['light', 'dark']) {
  test(`reviewing: the banner says so, the editor is off, navigation, the rail and Present stay free (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page, model, errors } = await open(browser, { theme })
    const root = await openDeckStudio(page, baseURL)
    model.phase = 'reviewing'
    await phase(page, 'reviewing')
    const banner = root.locator('[data-version-lock="reviewing"]')
    await expect(banner).toContainText('Reviewing the deck visually: you can browse, editing is back when it finishes')
    await expect(root.getByRole('button', { name: 'Add slide' })).toBeDisabled()
    await expect(root.getByRole('textbox', { name: 'Presentation title' })).toHaveAttribute('readonly', '')
    await expect(root.locator('[data-studio-present]')).toBeEnabled()

    // the user navigates; later review events and the /state poll never move them back
    await root.getByRole('button', { name: 'Slide 3', exact: true }).click()
    await expect(root.getByRole('button', { name: 'Slide 3', exact: true })).toHaveAttribute('aria-current', 'true')
    await root.getByRole('button', { name: 'Slide 2', exact: true }).click()
    for (let i = 0; i < 3; i++) await phase(page, 'reviewing')
    await page.waitForTimeout(1800) // a /state poll goes by
    await expect(root.getByRole('button', { name: 'Slide 2', exact: true })).toHaveAttribute('aria-current', 'true')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'focus stays where the user put it').toBe('Slide 2')
    await shot(page, `studio-reviewing-${theme}`)

    // the review ends: the editor is back
    model.phase = 'idle'
    await phase(page, 'idle')
    await expect(root.locator('[data-version-lock]')).toHaveCount(0)
    await expect(root.getByRole('button', { name: 'Add slide' })).toBeEnabled()
    expect(errors).toEqual([])
    await ctx.close()
  })
}

for (const [locale, copy] of [
  ['pt-BR', 'Revisando o deck visualmente'],
  ['en-US', 'Reviewing the deck visually'],
  ['es-ES', 'Revisando el deck visualmente'],
]) {
  test(`the reviewing banner is localized (${locale})`, async ({ browser, baseURL }) => {
    const { ctx, page, model } = await open(browser, { locale })
    const root = await openDeckStudio(page, baseURL)
    model.phase = 'reviewing'
    await phase(page, 'reviewing')
    await expect(root.locator('[data-version-lock="reviewing"]')).toContainText(copy)
    await ctx.close()
  })
}

async function openStream(page, baseURL, total = 3) {
  await page.goto(`${baseURL}/#/chat`)
  await sendPrompt(page, 'Build a 3-slide exec deck')
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate(([sid, n]) => {
    window.__sse.push({ type: 'meta', sessionId: sid, isNew: true })
    window.__sse.push({ type: 'artifact_phase', artifactKind: 'deck', artifactId: null, phase: 'generating' })
    window.__sse.push({ type: 'deck_stream_start', title: 'Q3 Exec Review', total: n })
  }, [ids.s1, total])
}
const push = (page, ev) => page.evaluate((e) => window.__sse.push(e), ev)
const SECTION = '<section class="slide" style="display:flex;flex-direction:column;padding:64px;background:var(--background);color:var(--primary)">'

for (const theme of ['light', 'dark']) test(`a deck being created: the rail chips follow the review events and the summary lands with the deck (${theme})`, async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  const page = await ctx.newPage()
  await page.setViewportSize(VIEWPORT)
  await openStream(page, baseURL)
  const root = page.locator(STUDIO)
  const chip = (n) => root.locator(`[data-review-chip][data-slide="${n}"]`)

  await expect(root.locator('[data-version-lock="generating"]')).toContainText('Building slides (1 of 3)')
  await push(page, { type: 'deck_slide_delta', index: 0, attempt: 0, chunk: SECTION + '<h2>Receita cresceu</h2>' })
  await expect(chip(1)).toHaveAttribute('data-review-chip', 'building')
  await push(page, { type: 'deck_slide_review', index: 0, state: 'checking', attempt: 0 })
  await expect(chip(1)).toHaveAttribute('data-review-chip', 'checking')
  await push(page, { type: 'artifact_phase', artifactKind: 'deck', artifactId: null, phase: 'reviewing' })
  await expect(root.locator('[data-version-lock="reviewing"]')).toBeVisible()
  await push(page, { type: 'deck_slide_review', index: 0, state: 'fixing', attempt: 1 })
  await expect(chip(1)).toHaveAttribute('data-review-chip', 'fixing')
  await axeClean(page)
  await shot(page, `studio-building-reviewing-${theme}`)
  await push(page, { type: 'deck_slide_review', index: 0, state: 'fixed', attempt: 1, counts: {} })
  await push(page, { type: 'deck_slide', index: 0, html: SECTION + '<h2>Receita cresceu</h2></section>' })
  await expect(chip(1)).toHaveAttribute('data-review-chip', 'fixed')

  await push(page, { type: 'deck_slide', index: 1, html: SECTION + '<h2>Dois</h2></section>' })
  await push(page, { type: 'deck_slide_review', index: 1, state: 'issues', attempt: 2, counts: { text_overflow: 2, contrast: 1 } })
  await expect(chip(2)).toHaveAttribute('data-review-chip', 'alerts')
  await expect(chip(2)).toContainText('3 alerts')
  await push(page, { type: 'deck_slide', index: 2, html: SECTION + '<h2>Três</h2></section>' })
  await push(page, { type: 'deck_slide_review', index: 2, state: 'passed', attempt: 0, counts: {} })
  await expect(chip(3)).toHaveAttribute('data-review-chip', 'ok')
  await axeClean(page) // ok, fixed and alerts chips on the rail

  // the server's order: the lease is released (idle), then the summary
  await push(page, { type: 'artifact_phase', artifactKind: 'deck', artifactId: null, phase: 'idle' })
  await expect(root.locator('[data-version-lock]')).toHaveCount(0)
  await push(page, { type: 'deck_review_summary', summary: REVIEW_INCOMPLETE })
  const summary = root.locator('[data-deck-review="incomplete"]')
  await expect(summary).toContainText('Visual review: 3 slides checked, 1 adjusted')
  await expect(summary).toContainText('3 visual alerts left')
  await expect(root.locator('[data-deck-review="fixed"], [data-deck-review="passed"]')).toHaveCount(0)
  await shot(page, `studio-stream-after-review-${theme}`)
  await ctx.close()
})

test('a phase announced for another artifact never locks the streaming deck', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await page.getByPlaceholder('Ask something, or attach a document…').fill('Revise the existing deck')
  await page.locator('button[title="Send"]').click()
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate((sessionId) => window.__sse.push({ type: 'meta', sessionId, isNew: false }), ids.s1)
  await push(page, { type: 'artifact_phase', artifactKind: 'deck', artifactId: ids.deck, phase: 'generating' })
  await push(page, { type: 'deck_stream_start', title: 'Q3 FY26 Exec Review', total: 3 })
  await push(page, { type: 'artifact_phase', artifactKind: 'deck', artifactId: 987654, phase: 'reviewing' })
  await push(page, { type: 'artifact_phase', artifactKind: 'deck', artifactId: null, phase: 'reviewing' })
  await push(page, { type: 'deck_slide', index: 0, html: SECTION + '<h2>Revised</h2></section>' })
  await expect(root.locator('[data-version-lock="generating"]')).toBeVisible()
  await expect(root.locator('[data-version-lock="reviewing"]')).toHaveCount(0)
  await ctx.close()
})

test('an existing deck stays visibly locked when update_deck begins visual review', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await page.getByPlaceholder('Ask something, or attach a document…').fill('Revise the existing deck')
  await expect(page.locator('button[title="Send"]')).toBeEnabled()
  await page.locator('button[title="Send"]').click()
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate((sessionId) => window.__sse.push({ type: 'meta', sessionId, isNew: false }), ids.s1)
  await push(page, { type: 'artifact_phase', artifactKind: 'deck', artifactId: ids.deck, phase: 'generating' })
  await push(page, { type: 'deck_stream_start', title: 'Q3 FY26 Exec Review', total: 3 })
  await push(page, { type: 'deck_slide', index: 0, html: SECTION + '<h2>Revised</h2></section>' })
  await push(page, { type: 'artifact_phase', artifactKind: 'deck', artifactId: ids.deck, phase: 'reviewing' })
  await expect(root.locator('[data-version-lock="reviewing"]')).toBeVisible()
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`persisted summary with leftover alerts: the studio and the chat card show it, never as success (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, { theme, review: REVIEW_INCOMPLETE })
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const card = page.locator('[data-artifact-card="deck"]').first()
    // the chat card keeps only a compact badge: the summary and the alert list live in the studio
    await expect(card.locator('[data-deck-review-badge]')).toContainText('3 alerts')
    await expect(card.locator('[data-deck-review], [data-review-finding]')).toHaveCount(0)
    await card.scrollIntoViewIfNeeded()
    await shot(page, `chat-block-summary-${theme}`)
    const root = await openDeckStudio(page, baseURL)
    await expect(root.locator('[data-deck-review="incomplete"]')).toContainText('Visual review: 3 slides checked, 1 adjusted')
    await expect(root.locator('[data-review-finding]')).toHaveCount(3)
    await shot(page, `studio-after-review-${theme}`)
    expect(errors).toEqual([])
    await ctx.close()
  })
}

test('a clean review reads as success in the studio; a skipped one says it was delivered unverified; no review shows nothing; the chat card flags only what is wrong', async ({ browser, baseURL }) => {
  for (const [review, kind, text, badge] of [
    [REVIEW_PASSED, 'passed', 'Visual review: 3 slides checked, 0 adjusted', null],
    [REVIEW_SKIPPED, 'skipped', 'Visual review unavailable: the deck was delivered without verification', 'not checked'],
    [{ ...REVIEW_PASSED, mode: 'off', checked: 0 }, null, null, null],
    [undefined, null, null, null],
  ]) {
    const { ctx, page } = await open(browser, { review })
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const card = page.locator('[data-artifact-card="deck"]').first()
    await card.waitFor()
    await page.waitForTimeout(500)
    await expect(card.locator('[data-deck-review]')).toHaveCount(0)
    if (badge) await expect(card.locator('[data-deck-review-badge]')).toContainText(badge)
    else await expect(card.locator('[data-deck-review-badge]')).toHaveCount(0)
    const root = await openDeckStudio(page, baseURL)
    if (kind) await expect(root.locator(`[data-deck-review="${kind}"]`)).toContainText(text)
    else await expect(root.locator('[data-deck-review]')).toHaveCount(0)
    await ctx.close()
  }
})

test('the summary line is localized (pt, es)', async ({ browser, baseURL }) => {
  for (const [locale, text] of [
    ['pt-BR', 'Revisão visual: 3 slides verificados, 1 ajustado'],
    ['es-ES', 'Revisión visual: 3 slides verificados, 1 ajustado'],
  ]) {
    const { ctx, page } = await open(browser, { locale, review: REVIEW_INCOMPLETE })
    const root = await openDeckStudio(page, baseURL)
    await expect(root.locator('[data-deck-review]').first()).toContainText(text.split(':')[0])
    await ctx.close()
  }
})

for (const theme of ['light', 'dark']) {
  test(`axe is clean with the reviewing banner, the chips and the summary (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page, model } = await open(browser, { theme, review: REVIEW_INCOMPLETE })
    const root = await openDeckStudio(page, baseURL)
    await expect(root.locator('[data-deck-review="incomplete"]')).toBeVisible()
    const clean = () => axeClean(page)
    await clean()
    model.phase = 'reviewing'
    await phase(page, 'reviewing')
    await expect(root.locator('[data-version-lock="reviewing"]')).toBeVisible()
    await clean()
    await ctx.close()
  })
}

test('a deck reviewed before the findings were persisted falls back to the rule counts', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, { review: REVIEW_OLD })
  const root = await openDeckStudio(page, baseURL)
  const summary = root.locator('[data-deck-review="incomplete"]').first()
  await expect(summary).toContainText('Alerts left: Text overflow ×2 · Low contrast ×1')
  await expect(summary.locator('[data-review-finding]')).toHaveCount(0)
  await ctx.close()
})

test('a snippet with markup renders as text in the studio: nothing is injected, nothing runs', async ({ browser, baseURL }) => {
  const evil = '<img src=x onerror="window.__pwned=1"> <b>bold</b>'
  const review = { ...REVIEW_INCOMPLETE, findings: [{ index: 0, rule: 'text_overflow', text: evil }] }
  const { ctx, page } = await open(browser, { review })
  const dialogs = []
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss() })
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const root = await openDeckStudio(page, baseURL)
  await expect(root.locator('[data-review-finding]').first()).toContainText(evil)
  await expect(root.locator('[data-review-finding] img, [data-review-finding] b')).toHaveCount(0)
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined()
  expect(dialogs).toEqual([])
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`S2: advisory DS-native items are one line in the studio review, in pt, and the review still reads as success (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, { theme, locale: 'pt-BR', review: { ...REVIEW_PASSED, advisory: 4 } })
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const card = page.locator('[data-artifact-card="deck"]').first()
    await card.waitFor()
    await expect(card.locator('[data-deck-review-badge]')).toHaveCount(0) // advisory alone is no alert in the chat card
    const root = await openDeckStudio(page, baseURL)
    await expect(root.locator('[data-deck-review="passed"]')).toBeVisible()
    await expect(root.locator('[data-review-advisory="4"]')).toContainText('4 itens herdados do design system abaixo do AA')
    await shot(page, `studio-advisory-pt-${theme}`)
    await axeClean(page)
    expect(errors).toEqual([])
    await ctx.close()
  })
}
