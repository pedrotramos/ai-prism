// A transient geometry failure in the deck preview (C6 QA r1): the request is retried with backoff and the map draws without a reload; a geometry that never loads
// ends as the table of the figure's data, never a blank slide.
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext } from './lib.mjs'
import { routeGeo } from './geoRoutes.mjs'

const { ids } = loadFixtures()
const spec = { v: 2, type: 'choropleth', data: { geo: [['DF', 60], ['GO', 70], ['SP', 200], ['MG', 90], ['RJ', 80]] }, format: { title: 'Estados' } }
const slide = `<section class="slide"><figure class="prism-chart" data-prism-chart='${JSON.stringify(spec)}'></figure></section>`

async function open(browser, baseURL, failures) {
  const state = { deck: { id: ids.deck, sessionId: ids.s1, title: 'Map retry', slides: [slide], format: 'html' } }
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  await ctx.route(`**/api/decks/${ids.deck}`, (route) => route.fulfill({ json: { deck: state.deck } }))
  const page = await ctx.newPage()
  const hits = []
  let failed = 0
  await routeGeo(page, { hits, fail: (name) => /^br-uf\./.test(name) && failed < failures && ++failed > 0 })
  await page.goto(`${baseURL}/#/chat/${ids.s1}`, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-artifact-card="deck"] [data-card-primary]').first().click()
  const studio = page.locator('[data-studio="deck"]')
  await expect(studio).toBeVisible()
  return { ctx, hits, figure: studio.locator('iframe[title]').first().contentFrame() }
}

test('the preview recovers from a transient geometry failure without a reload', async ({ browser, baseURL }) => {
  const { ctx, hits, figure } = await open(browser, baseURL, 1)
  try {
    await expect(figure.locator('figure[data-prism-chart] svg[data-prism-chart-svg]')).toBeVisible({ timeout: 20_000 })
    expect(hits.filter((n) => /^br-uf\./.test(n)).length).toBeGreaterThan(1)
  } finally {
    await ctx.close()
  }
})

test('a geometry that never loads ends as the table, not a blank slide', async ({ browser, baseURL }) => {
  const { ctx, figure } = await open(browser, baseURL, 99)
  try {
    await expect(figure.locator('table').first()).toBeVisible({ timeout: 30_000 })
    await expect(figure.locator('svg[data-prism-chart-svg]')).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})
