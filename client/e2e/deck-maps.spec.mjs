// Maps in a deck (design-charts §R.13 C6, D41): a choropleth or a point map is the same `data-prism-chart` placeholder as every chart. The geometry comes from
// /api/geo (page.route serves the committed files), loads after the first paint, and the preview draws the map once it is in. The export waits for it and posts the
// map as ONE PNG image op (never `geoPath`/`ellipse` ops, never an SVG blip). A map whose labels do not resolve is a table.
//
// C6_EVIDENCE_DIR=<dir> additionally saves, per map, the posted ops (`<name>.ops.json`, so a .pptx can be built and rasterized) and a screenshot of the preview.
import { test, expect } from '@playwright/test'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadFixtures, newVariantContext } from './lib.mjs'
import { routeGeo } from './geoRoutes.mjs'

const fixtures = loadFixtures()
const { ids } = fixtures
const EVIDENCE = process.env.C6_EVIDENCE_DIR
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../shared/geo/data')

const UFS = { AC: 12, AL: 40, AP: 8, AM: 55, BA: 120, CE: 90, DF: 60, ES: 45, GO: 70, MA: 50, MT: 65, MS: 42, MG: 150, PA: 80, PB: 38, PR: 95, PE: 85, PI: 30, RJ: 140, RN: 35, RS: 100, RO: 20, RR: 6, SC: 75, SP: 200, SE: 22, TO: 18 }
const munKeys = JSON.parse(readFileSync(path.join(DATA, readdirSync(DATA).find((f) => f.startsWith('keys.br-mun'))), 'utf8'))
const MAPS = {
  'br-uf': { v: 2, type: 'choropleth', data: { geo: Object.entries(UFS) }, format: { title: 'Vendas por estado' } },
  world: { v: 2, type: 'choropleth', data: { geo: [['Brasil', 210], ['Argentina', 45], ['Chile', 19], ['Estados Unidos', 330], ['Canada', 38], ['Germany', 83], ['France', 67], ['India', 1380], ['China', 1400], ['Japan', 125], ['Australia', 26], ['Nigeria', 206], ['Indonesia', 270], ['Russia', 146]] }, format: { title: 'População por país' } },
  points: { v: 2, type: 'pointmap', data: { geo: [[-23.55, -46.63, 12.4, 'São Paulo'], [-22.91, -43.17, 6.7, 'Rio de Janeiro'], [-12.97, -38.5, 3.1, 'Salvador'], [-30.03, -51.23, 2.2, 'Porto Alegre'], [-3.73, -38.52, 2.8, 'Fortaleza'], [-15.79, -47.88, 3.0, 'Brasília'], [-3.12, -60.02, 2.1, 'Manaus']] }, format: { title: 'Lojas por cidade' } },
  'brasil-municipalities': { v: 2, type: 'choropleth', data: { geo: munKeys.map((m, i) => [`${m.name} - ${m.uf}`, (i * 37) % 100]) }, format: { title: 'Municípios do Brasil' } },
  'sp-municipalities': { v: 2, type: 'choropleth', data: { geo: munKeys.filter((m) => m.uf === 'SP').map((m, i) => [`${m.name} - SP`, (i * 37) % 100]) }, format: { title: 'Municípios de São Paulo' } },
}
const LOST = { v: 2, type: 'choropleth', data: { geo: [['Foo', 1], ['Bar', 2], ['Baz', 3]] }, format: { title: 'Sem região' } }

const attr = (s) => JSON.stringify(s).replace(/&/g, '&amp;').replace(/'/g, '&#39;')
const frame = 'width:1280px;height:720px;box-sizing:border-box;padding:40px;font-family:system-ui;background:#fafafa'
const slideOf = (spec, size = 'full') => `<section class="slide" style="${frame}"><h2 style="margin:0 0 12px">${spec.format.title}</h2><figure class="prism-chart" data-size="${size}" style="margin:0" data-prism-chart='${attr(spec)}'></figure></section>`

async function openStudio(browser, baseURL, slides) {
  const state = { deck: { id: ids.deck, sessionId: ids.s1, title: 'Deck com mapas', slides, format: 'html' } }
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const errors = []
  await ctx.route(`**/api/decks/${ids.deck}`, (route) => route.fulfill({ json: { deck: state.deck } }))
  const page = await ctx.newPage()
  const hits = await routeGeo(page)
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 300)))
  await page.goto(`${baseURL}/#/chat/${ids.s1}`, { waitUntil: 'domcontentloaded' })
  const open = page.locator('[data-artifact-card="deck"] [data-card-primary]').first()
  await expect(open).toBeVisible()
  await open.click()
  const studio = page.locator('[data-studio="deck"]')
  await expect(studio).toBeVisible()
  return { ctx, page, studio, errors, hits }
}
const slideFrame = (studio) => studio.locator('iframe[title]').first().contentFrame()

for (const [name, spec] of Object.entries(MAPS)) {
  test(`${name}: the preview draws the map after its geometry loads, and the export posts ONE PNG image op`, async ({ browser, baseURL }) => {
    test.setTimeout(120_000)
    const { ctx, page, studio, errors, hits } = await openStudio(browser, baseURL, [slideOf(spec)])
    try {
      const svg = slideFrame(studio).locator('figure[data-prism-chart] svg[data-prism-chart-svg]')
      await expect(svg).toBeVisible({ timeout: 30_000 })
      await expect(slideFrame(studio).locator('figure[data-prism-chart] svg path, figure[data-prism-chart] svg circle').first()).toBeAttached()
      expect(await slideFrame(studio).locator('figure[data-prism-chart]').getAttribute('data-prism-chart')).toBe(JSON.stringify(spec)) // stored: the attribute only
      if (name === 'brasil-municipalities') expect(await slideFrame(studio).locator('figure[data-prism-chart] svg path').count(), 'all 5,570 regions are drawn').toBeGreaterThanOrEqual(5570)
      expect(hits.some((n) => /^(br-uf|world|br-mun-SP|br-mun)\./.test(n)), `geometry requested: ${hits.join(',')}`).toBe(true)
      if (EVIDENCE) {
        mkdirSync(EVIDENCE, { recursive: true })
        await slideFrame(studio).locator('section.slide').screenshot({ path: path.join(EVIDENCE, `${name}.preview.png`) })
      }

      const exported = { body: null }
      await page.route(`**/api/decks/${ids.deck}/export-html`, (r) => {
        exported.body = r.request().postData() || ''
        return r.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from('PK') })
      })
      await page.getByRole('button', { name: 'Export', exact: true }).click()
      await page.getByRole('menuitem', { name: /Universal fonts/ }).click()
      await expect.poll(() => exported.body, { timeout: 60_000 }).not.toBeNull()
      const posted = JSON.parse(exported.body)
      const slides = Array.isArray(posted) ? posted : posted.slides || posted.ops || []
      if (EVIDENCE) writeFileSync(path.join(EVIDENCE, `${name}.ops.json`), exported.body)
      const ops = slides[0].ops || []
      const types = new Set(ops.map((o) => o.type))
      expect(types.has('geoPath') || types.has('ellipse') || types.has('custGeom'), 'no native map shapes').toBe(false)
      const images = ops.filter((o) => o.type === 'image')
      const pngs = images.filter((o) => /^data:image\/png;base64,/.test(o.dataUrl || ''))
      expect(pngs, 'the map is exactly one PNG image op').toHaveLength(1)
      expect(images.filter((o) => /^data:image\/svg/.test(o.dataUrl || '')), 'no SVG blip').toHaveLength(0)
      const png = Buffer.from(pngs[0].dataUrl.split(',')[1], 'base64')
      expect(png.subarray(1, 4).toString()).toBe('PNG')
      expect(pngs[0].w).toBeGreaterThan(100)
      expect(errors.filter((e) => !/Blocked script execution|chart_export/.test(e))).toEqual([])
    } finally {
      await ctx.close()
    }
  })
}

test('a map whose labels do not resolve is a table in the preview', async ({ browser, baseURL }) => {
  const { ctx, studio } = await openStudio(browser, baseURL, [slideOf(LOST)])
  try {
    await expect(slideFrame(studio).locator('table').first()).toBeVisible({ timeout: 30_000 })
    await expect(slideFrame(studio).locator('svg[data-prism-chart-svg]')).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})

test('a map stored as its table (past the deck\'s room for maps) shows the note saying why', async ({ browser, baseURL }) => {
  const table = '<table data-prism-chart-table data-prism-rows-hidden="5510"><tbody><tr><td>Abadia - GO</td><td>1</td></tr><tr><td>Acreúna - GO</td><td>2</td></tr></tbody></table>'
  const html = `<section class="slide" style="${frame}"><h2>Brasil</h2>${table}</section>`
  const { ctx, studio } = await openStudio(browser, baseURL, [html])
  try {
    const note = slideFrame(studio).locator('p[data-prism-fallback-note]')
    await expect(note).toBeVisible({ timeout: 30_000 })
    await expect(note).toContainText('5510')
    await expect(note).toContainText('2')
  } finally {
    await ctx.close()
  }
})
