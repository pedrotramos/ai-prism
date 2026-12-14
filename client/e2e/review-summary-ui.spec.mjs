// The deck's visual-review summary stays out of the way:
//   - the chat card carries no summary text and no alert list, at most one compact status badge that does not grow the card
//   - the Studio banner is dismissible, the dismissal is remembered per deck version (localStorage) and the compact status reopens it
//   - an older version's card shows the review of THAT version, never the head's
// The assistant's display name follows the branding the sidebar uses ('AI Prism' when it is off).
import { mkdirSync } from 'node:fs'
import { test, expect } from '@playwright/test'
import { loadFixtures, contextOptions, FETCH_SHIM } from './lib.mjs'

const VIEWPORT = { width: 1280, height: 800 }
test.describe.configure({ mode: 'parallel' })

const fx = loadFixtures()
const { ids } = fx
const STUDIO = '[data-studio="deck"]'
const SHOTS = process.env.REVIEW_UI_SHOTS_DIR
const shot = async (page, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.waitForTimeout(700)
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

const FINDINGS = [
  { index: 1, rule: 'text_overflow', text: 'Receita cresceu 12% no trimestre' },
  { index: 1, rule: 'contrast', text: 'Rodapé' },
  { index: 2, rule: 'text_overflow', text: '' },
  { index: 2, rule: 'broken_asset', text: '' },
]
const REVIEW = { checked: 5, fixed: 4, issues: 4, skipped: 0, remaining: { text_overflow: 2, contrast: 1, broken_asset: 1 }, mode: 'full', findings: FINDINGS }

async function open(browser, { theme = 'dark', locale = 'en-US', review = REVIEW, branding = null } = {}) {
  const ctx = await browser.newContext({ ...contextOptions({ theme, mobile: false, locale }), viewport: VIEWPORT })
  await ctx.addInitScript((th) => { try { localStorage.setItem('prism-theme', th) } catch {} }, theme)
  await ctx.addInitScript(FETCH_SHIM)
  await ctx.route(`**/api/decks/${ids.deck}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const r = await route.fetch()
    const body = await r.json()
    if (review) body.deck = { ...body.deck, review }
    return route.fulfill({ response: r, json: body })
  })
  if (branding) {
    const body = JSON.parse(fx.routes['GET /api/branding'].body)
    body.branding = { ...body.branding, enabled: true, ...branding }
    await ctx.route('**/api/branding', (r) => r.fulfill({ json: body }))
  }
  const page = await ctx.newPage()
  return { ctx, page }
}

async function openStudio(page, baseURL) {
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const btn = page.locator('[data-artifact-card="deck"] [data-card-primary]').first()
  await btn.waitFor()
  await btn.scrollIntoViewIfNeeded()
  await btn.click()
  const root = page.locator(STUDIO)
  await root.waitFor()
  await root.locator('iframe').first().waitFor()
  return root
}

for (const theme of ['light', 'dark']) {
  test(`the chat chip has no summary text and no alert list, only a compact status badge (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, { theme })
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const card = page.locator('[data-artifact-card="deck"]').first()
    await card.waitFor()
    const badge = card.locator('[data-deck-review-badge]')
    await expect(badge).toBeVisible()
    await expect(badge).toContainText('4 alerts')
    await expect(badge).toHaveAttribute('title', /Visual review: 5 slides checked, 4 adjusted/)
    await expect(card.locator('[data-deck-review]')).toHaveCount(0)
    await expect(card.locator('[data-review-finding]')).toHaveCount(0)
    await expect(card).not.toContainText('Alerts left')
    await expect(card).not.toContainText('Visual review:')
    await expect(card.getByRole('button', { name: 'Open in Slides Studio' }).or(card.locator('[data-card-primary]'))).toBeVisible()
    await card.scrollIntoViewIfNeeded()
    await shot(page, `chat-chip-${theme}`)
    await ctx.close()
  })

  test(`the Studio banner dismisses, stays dismissed after a reload and reopens (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, { theme })
    let root = await openStudio(page, baseURL)
    const full = root.locator('[data-deck-review="incomplete"]')
    await expect(full).toContainText('Visual review: 5 slides checked, 4 adjusted')
    await shot(page, `studio-banner-open-${theme}`)
    await root.getByRole('button', { name: 'Dismiss review summary' }).click()
    await expect(full).toHaveCount(0)
    const status = root.locator('[data-review-status]')
    await expect(status).toBeVisible()
    await expect(status).toHaveAttribute('aria-expanded', 'false')
    await shot(page, `studio-banner-dismissed-${theme}`)

    await page.reload()
    root = page.locator(STUDIO)
    await root.waitFor()
    await root.locator('iframe').first().waitFor().catch(() => {})
    await expect(root.locator('[data-deck-review="incomplete"]')).toHaveCount(0)

    // keyboard: the compact status reopens it
    await root.locator('[data-review-status]').focus()
    await page.keyboard.press('Enter')
    await expect(root.locator('[data-deck-review="incomplete"]')).toBeVisible()
    await expect(root.locator('[data-review-status]')).toHaveAttribute('aria-expanded', 'true')
    await ctx.close()
  })
}

test('the dismissal is stored per deck (and version) in localStorage', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const root = await openStudio(page, baseURL)
  await root.getByRole('button', { name: 'Dismiss review summary' }).click()
  const keys = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('review-dismissed')))
  expect(keys.length).toBe(1)
  expect(keys[0]).toContain(String(ids.deck))
  await ctx.close()
})

for (const [locale, name, label] of [
  ['pt-BR', 'Dispensar resumo da revisão', '4 alertas'],
  ['es-ES', 'Descartar resumen de la revisión', '4 alertas'],
  ['en-US', 'Dismiss review summary', '4 alerts'],
]) {
  test(`the dismiss control and the badge are localized (${locale})`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, { locale })
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    await expect(page.locator('[data-artifact-card="deck"] [data-deck-review-badge]')).toContainText(label)
    const btn = page.locator('[data-artifact-card="deck"] [data-card-primary]').first()
    await btn.click()
    await expect(page.locator(`${STUDIO} button[aria-label="${name}"]`)).toBeVisible()
    await ctx.close()
  })
}

test('a clean review shows no badge on the chat chip', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, { review: { checked: 3, fixed: 0, issues: 0, skipped: 0, remaining: {}, mode: 'full' } })
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const card = page.locator('[data-artifact-card="deck"]').first()
  await card.waitFor()
  await page.waitForTimeout(500)
  await expect(card.locator('[data-deck-review-badge], [data-deck-review]')).toHaveCount(0)
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`the message author reads the branded name when branding is on (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, { theme, branding: { appName: 'Pague Menos AI' } })
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const author = page.locator('[data-msg-role="assistant"] [data-msg-author]').first()
    await expect(author).toHaveText('Pague Menos AI')
    await shot(page, `author-branded-${theme}`)
    await ctx.close()
  })
}

test('the message author reads AI Prism when branding is off', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  await expect(page.locator('[data-msg-role="assistant"] [data-msg-author]').first()).toHaveText('AI Prism')
  await ctx.close()
})
