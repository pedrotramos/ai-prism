// Text-overlap regressions (user report 2026-12-16):
//  1. Project page, Files section: at narrow widths the header's title + hint collapsed into a one-word
//     column under the action buttons (the text block had flex-basis 0, so it never wrapped the actions).
//  2. Deck Studio: the uppercase speaker-notes label ("NOTAS DO APRESENTADOR" in pt) ran under the textarea
//     (fixed md:w-20 label column).
// TEXT_OVERLAP_SHOTS=<dir> saves screenshots.
import { test, expect } from '@playwright/test'
import { contextOptions, loadFixtures, FETCH_SHIM } from './lib.mjs'
import { ARCHIVE_POLICY } from './archive-fixtures.mjs'

const { ids } = loadFixtures()
const NOW = new Date().toISOString()
const ME = 'e2e-user@example.com'
const SHOTS = process.env.TEXT_OVERLAP_SHOTS

const intersects = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

async function openProject(browser, baseURL, { width, theme, locale }) {
  const ctx = await browser.newContext({ ...contextOptions({ theme, locale }), viewport: { width, height: 900 } })
  await ctx.addInitScript((th) => localStorage.setItem('prism-theme', th), theme)
  await ctx.addInitScript(FETCH_SHIM)
  const page = await ctx.newPage()
  const project = { id: '10', name: 'Alpha', description: '', instructions: '', created_by: ME, created_at: NOW, updated_at: NOW, role: 'owner' }
  // the folder action only exists when the server accepts archives (the user's screenshot has both buttons)
  await page.route('**/api/models', (r) => r.fulfill({ json: { ...JSON.parse(loadFixtures().routes['GET /api/models'].body), archive_extensions: ['zip'], archive_policy: ARCHIVE_POLICY } }))
  await page.route(/\/api\/projects(\/[^?]*)?(\?.*)?$/, (route) => {
    const seg = new URL(route.request().url()).pathname.split('/').slice(3).filter(Boolean)
    if (seg.length === 0)
      return route.fulfill({ json: { projects: [project], limits: { nameMaxChars: 200, descriptionMaxChars: 2000, instructionsMaxChars: 4000, fileMaxBytes: 2000, filesPerUpload: 3, filesPerProject: 5, extractedCharsPerFile: 50000, contextFilesMaxTokens: 32000, supportedExtensions: ['pdf', 'txt', 'md'] } } })
    if (!seg[1]) return route.fulfill({ json: { project } })
    if (seg[1] === 'members') return route.fulfill({ json: { members: [{ kind: 'user', principal: ME, role: 'owner', added_by: ME, added_at: NOW }] } })
    if (seg[1] === 'files') return route.fulfill({ json: { files: [], context: { budget_tokens: 32000, used_tokens: 0, excluded_count: 0 } } })
    if (seg[1] === 'sessions') return route.fulfill({ json: { sessions: [] } })
    return route.fulfill({ status: 404, json: { error: 'not_found' } })
  })
  await page.goto(`${baseURL}/#/projects/10`)
  const files = page.locator('section[aria-labelledby]').filter({ has: page.getByRole('button', { name: /upload|subir|enviar|carregar/i }) }).first()
  await expect(files).toBeVisible()
  await files.scrollIntoViewIfNeeded()
  return { ctx, page, files }
}

// The header lays out by the card's own width (container query at 640px of content): narrow = title, full-width
// hint, then the button pair together under it (stacked full-width if even the pair does not fit); wide = text on
// the left, the pair on the right.
for (const locale of ['en-US', 'pt-BR', 'es-ES']) {
  for (const width of [360, 480, 640, 900, 1280]) {
    test(`Files header never overlaps or collapses at ${width}px (${locale})`, async ({ browser, baseURL }) => {
      const { ctx, page, files } = await openProject(browser, baseURL, { width, theme: 'dark', locale })
      try {
        const title = files.locator('h2')
        const hint = files.locator('h2 + p')
        const buttons = files.getByRole('button') // the empty project has no row buttons, so these are exactly the two actions
        const n = await buttons.count()
        expect(n, 'both actions (upload, attach folder)').toBe(2)
        const t = await title.boundingBox()
        const h = await hint.boundingBox()
        const card = await files.boundingBox()
        const contentW = card.width - 2 * 16 // p-4 (md:p-5 only widens the padding)
        const bs = [await buttons.nth(0).boundingBox(), await buttons.nth(1).boundingBox()]
        for (const [i, b] of bs.entries()) {
          expect(intersects(t, b), `title vs button ${i}`).toBe(false)
          expect(intersects(h, b), `hint vs button ${i}`).toBe(false)
        }
        expect(intersects(bs[0], bs[1]), 'buttons do not overlap each other').toBe(false)
        const sameRow = Math.abs(bs[0].y - bs[1].y) <= 1
        const stacked = Math.abs(bs[0].x - bs[1].x) <= 1 && Math.abs(bs[0].width - bs[1].width) <= 1 && bs[1].y >= bs[0].y + bs[0].height - 0.5
        expect(sameRow || stacked, 'the pair is never split: one row or a stacked block').toBe(true)
        if (contentW < 640) {
          expect(Math.abs(bs[0].x - h.x), 'the pair starts at the hint left edge').toBeLessThanOrEqual(1)
          expect(h.width, 'hint spans the card').toBeGreaterThanOrEqual(contentW * 0.9)
          for (const [i, b] of bs.entries()) {
            expect(b.y, `button ${i} below hint`).toBeGreaterThanOrEqual(h.y + h.height - 0.5)
          }
        } else {
          expect(h.width, 'hint width beside the actions').toBeGreaterThanOrEqual(320)
          for (const [i, b] of bs.entries()) {
            expect(b.x, `button ${i} right of hint`).toBeGreaterThanOrEqual(h.x + h.width - 0.5)
            expect(Math.abs(b.y - h.y), `button ${i} top-aligned with the text`).toBeLessThanOrEqual(t.height + 4)
          }
        }
        if (width <= 480) expect(contentW, 'the narrow layout applies').toBeLessThan(640)
        if (width >= 900 && width < 1280) expect(contentW, 'the wide layout applies').toBeGreaterThanOrEqual(640)
        // the meta lines below keep the hint's left edge
        const meta = files.locator(':scope > p').first()
        if (await meta.count()) expect(Math.abs((await meta.boundingBox()).x - h.x)).toBeLessThanOrEqual(1)
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
      } finally {
        await ctx.close()
      }
    })
  }
}

if (SHOTS) {
  for (const theme of ['light', 'dark'])
    for (const width of [360, 480, 640, 900, 1280])
      test(`shot: files header ${width} ${theme}`, async ({ browser, baseURL }) => {
        const { ctx, files } = await openProject(browser, baseURL, { width, theme, locale: 'pt-BR' })
        await files.screenshot({ path: `${SHOTS}/files-header-${SHOTS_TAG()}-${width}-${theme}.png` })
        await ctx.close()
      })
}
function SHOTS_TAG() {
  return process.env.TEXT_OVERLAP_TAG || 'run'
}

async function openDeck(browser, baseURL, { locale, theme = 'light', width = 1440 }) {
  const ctx = await browser.newContext({ ...contextOptions({ theme, locale }), viewport: { width, height: 900 } })
  await ctx.addInitScript((th) => localStorage.setItem('prism-theme', th), theme)
  const page = await ctx.newPage()
  await page.goto(`${baseURL}/#/chat/${ids.s1}`, { waitUntil: 'domcontentloaded' })
  const open = page.locator('[data-artifact-card="deck"] [data-card-primary]').first()
  await expect(open).toBeVisible()
  await open.click()
  const studio = page.locator('[data-studio="deck"]')
  await expect(studio).toBeVisible()
  return { ctx, page, studio }
}

for (const locale of ['pt-BR', 'es-ES', 'en-US']) {
  for (const width of [768, 1024, 1440]) {
    test(`Deck Studio notes label never overlaps its input (${locale}, ${width}px)`, async ({ browser, baseURL }) => {
      const { ctx, studio } = await openDeck(browser, baseURL, { locale, width })
      try {
        const label = studio.locator('label[for="deck-studio-notes"]')
        const input = studio.locator('#deck-studio-notes')
        await expect(label).toBeVisible()
        const [l, i] = await Promise.all([label.boundingBox(), input.boundingBox()])
        expect(intersects(l, i), 'label vs input').toBe(false)
        const fit = await label.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }))
        expect(fit.scroll, 'label text is not clipped').toBeLessThanOrEqual(fit.client)
        const lines = await label.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)))
        expect(lines, 'label stays on one line beside the input').toBe(1)
      } finally {
        await ctx.close()
      }
    })
  }
}

if (SHOTS) {
  for (const theme of ['light', 'dark'])
    test(`shot: deck notes pt ${theme}`, async ({ browser, baseURL }) => {
      const { ctx, studio } = await openDeck(browser, baseURL, { locale: 'pt-BR', theme })
      const row = studio.locator('label[for="deck-studio-notes"]').locator('xpath=..')
      await row.screenshot({ path: `${SHOTS}/deck-notes-${SHOTS_TAG()}-pt-${theme}.png` })
      await ctx.close()
    })
}

// Sibling: the Deck Studio element inspector's property rows used a fixed w-[4.5rem] label column, so long pt/es
// labels ("Transbordo", "Desbordamiento") ran under their control.
for (const locale of ['pt-BR', 'es-ES']) {
  test(`Deck Studio inspector property labels fit beside their control (${locale})`, async ({ browser, baseURL }) => {
    const { ctx, studio } = await openDeck(browser, baseURL, { locale })
    try {
      await studio.getByRole('button', { name: /^(Editar|Edit)$/ }).click()
      await studio.getByRole('tab', { name: /^(Camadas|Capas|Layers)$/ }).click()
      const rows = studio.getByRole('tree').getByRole('treeitem')
      await expect(rows.first()).toBeVisible()
      await rows.nth(1).click()
      const labels = studio.locator('label.text-caption.flex.items-center.gap-1')
      await expect(labels.first()).toBeVisible()
      const bad = await labels.evaluateAll((els) =>
        els
          .filter((el) => el.scrollWidth > el.clientWidth + 0.5 || (el.nextElementSibling && el.getBoundingClientRect().right > el.nextElementSibling.getBoundingClientRect().left + 0.5 && el.getBoundingClientRect().top < el.nextElementSibling.getBoundingClientRect().bottom && el.getBoundingClientRect().bottom > el.nextElementSibling.getBoundingClientRect().top))
          .map((el) => el.textContent.trim())
      )
      expect(bad, 'labels that overflow or overlap their control').toEqual([])
    } finally {
      await ctx.close()
    }
  })
}
