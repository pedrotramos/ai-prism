// Slide document v2 (design-slides §4.2, §4.6): a deck stamped docVersion 2 renders its slides with the design system's own CSS (served as `dsCss` on the
// selected template) in the studio preview; a deck without the stamp (an older deck) renders exactly as before, with the tokens only. Light and dark app themes.
// With E2E_SHOTS_DIR set, the studio is also saved as PNGs (the visual check of the PR); nothing else is written.
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext } from './lib.mjs'

const fixtures = loadFixtures()
const { ids } = fixtures

// The classes belong to a made-up design system; nothing of the app knows them.
const DS_CSS = '.ds-panel{padding:21px 33px;border-radius:14px;background:var(--ds-tint);border:2px solid var(--primary)}.ds-eyebrow{font:700 14px/1.2 Verdana,sans-serif;letter-spacing:.2em;text-transform:uppercase;color:var(--accent)}.ds-list{list-style:none;margin:20px 0 0;padding:0}.ds-list li{position:relative;padding-left:30px;font-size:24px;margin-bottom:14px}.ds-list li::before{content:"";position:absolute;left:0;top:11px;width:11px;height:11px;border-radius:3px;background:var(--accent)}'
const TEMPLATE = {
  id: 7, name: 'Made-up DS', primaryColor: '#1d2b4f', accentColor: '#d1491c', backgroundColor: '#f6f2ea', headingFont: 'Georgia', bodyFont: 'Georgia',
  palette: [{ varName: '--ds-tint', value: '#fff3e8' }], fontAssets: [], iconAssets: [], dsCss: DS_CSS, dsCssHash: 'e2e1',
}
const SLIDE = '<section class="slide" style="box-sizing:border-box;padding:64px 80px;background:var(--background);color:var(--primary);font-family:Georgia,serif"><div class="ds-eyebrow">Contexto</div><h2 style="margin:12px 0 24px;font-size:48px">Três frentes sustentam o plano</h2><div class="ds-panel"><ul class="ds-list"><li>Consolidar a base de clientes</li><li>Reduzir o custo de servir</li><li>Abrir dois canais novos</li></ul></div></section>'

async function open(browser, baseURL, { docVersion, theme }) {
  const deck = { id: ids.deck, sessionId: ids.s1, title: 'Deck do DS', slides: [SLIDE], format: 'html', ...(docVersion ? { docVersion } : {}) }
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.route('**/api/deck-templates/selected', (r) => r.fulfill({ json: { template: TEMPLATE } }))
  await ctx.route(`**/api/decks/${ids.deck}`, (r) => r.fulfill({ json: { deck } }))
  const page = await ctx.newPage()
  await page.goto(`${baseURL}/#/chat/${ids.s1}`, { waitUntil: 'domcontentloaded' })
  const card = page.locator('[data-artifact-card="deck"] [data-card-primary]').first()
  await expect(card).toBeVisible()
  await card.click()
  const studio = page.locator('[data-studio="deck"]')
  await expect(studio).toBeVisible()
  return { ctx, page, studio }
}
const panelStyle = (studio) => studio.locator('iframe[title]').first().contentFrame().locator('.ds-panel').evaluate((el) => {
  const cs = getComputedStyle(el)
  return { padding: cs.paddingLeft, radius: cs.borderTopLeftRadius }
})
const markerBox = (studio) => studio.locator('iframe[title]').first().contentFrame().locator('.ds-list li').first().evaluate((el) => {
  const b = getComputedStyle(el, '::before')
  return { content: b.content, width: b.width, position: b.position }
})

for (const theme of ['light', 'dark']) {
  test(`${theme}: a v2 deck is drawn with the DS stylesheet (class rules and ::before markers apply)`, async ({ browser, baseURL }) => {
    const { ctx, studio } = await open(browser, baseURL, { docVersion: 2, theme })
    try {
      await expect.poll(() => panelStyle(studio)).toEqual({ padding: '33px', radius: '14px' })
      expect(await markerBox(studio)).toEqual({ content: '""', width: '11px', position: 'absolute' })
      if (process.env.E2E_SHOTS_DIR) await studio.screenshot({ path: `${process.env.E2E_SHOTS_DIR}/studio-v2-${theme}.png` })
    } finally {
      await ctx.close()
    }
  })

  test(`${theme}: a deck without docVersion keeps the tokens-only look (the DS stylesheet is not loaded)`, async ({ browser, baseURL }) => {
    const { ctx, studio } = await open(browser, baseURL, { docVersion: 0, theme })
    try {
      await expect.poll(() => studio.locator('iframe[title]').first().contentFrame().locator('.ds-panel').count()).toBe(1)
      expect(await panelStyle(studio)).toEqual({ padding: '0px', radius: '0px' })
      if (process.env.E2E_SHOTS_DIR) await studio.screenshot({ path: `${process.env.E2E_SHOTS_DIR}/studio-v1-${theme}.png` })
    } finally {
      await ctx.close()
    }
  })
}
