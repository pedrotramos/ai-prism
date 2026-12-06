// Maps in the chat (design-charts.md §5.3, C5): a choropleth and a point map the model chose, drawn from the geometry /api/geo serves. The
// geometry comes through page.route from the committed files, so nothing here talks to the network beyond the app's own origin.
//
// CHART_EVIDENCE_DIR=<dir> additionally saves a screenshot of each map, light and dark (looked at by a person; nothing asserts pixels).
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { loadFixtures, newVariantContext, AXE_TAGS } from './lib.mjs'
import { routeGeo } from './geoRoutes.mjs'

const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const MODEL = sessionBody(ids.s1).messages[1].model
const v2 = (spec, i = 0) => ({ type: 'chart', v: 2, chartId: `c:9002:${i}`, spec })
const SURFACE = '[data-map] svg[data-chart-surface]'

const UFS = { AC: 12, AL: 40, AP: 8, AM: 55, BA: 120, CE: 90, DF: 60, ES: 45, GO: 70, MA: 50, MT: 65, MS: 42, MG: 150, PA: 80, PB: 38, PR: 95, PE: 85, PI: 30, RJ: 140, RN: 35, RS: 100, RO: 20, RR: 6, SC: 75, SP: 200, SE: 22, TO: 18 }
const BR_UF = { v: 2, type: 'choropleth', data: { geo: Object.entries(UFS) }, format: { title: 'Vendas por estado: o Sudeste concentra a receita' } }
const WORLD = {
  v: 2,
  type: 'choropleth',
  data: { geo: [['Brasil', 210], ['Argentina', 45], ['Chile', 19], ['Estados Unidos', 330], ['Canada', 38], ['Germany', 83], ['France', 67], ['India', 1380], ['China', 1400], ['Japan', 125], ['Australia', 26], ['Nigeria', 206]] },
  format: { title: 'Population by country' },
}
// 11 of 13 regions resolve (85%): the map draws and says two could not be placed
const UNMATCHED = {
  v: 2,
  type: 'choropleth',
  data: { geo: [...Object.entries(UFS).slice(0, 11), ['Atlântida', 5], ['Wakanda', 7]] },
  format: { title: 'Dois estados que não existem' },
}
const POINTS = {
  v: 2,
  type: 'pointmap',
  data: { geo: [[-23.55, -46.63, 12.4, 'São Paulo'], [-22.91, -43.17, 6.7, 'Rio de Janeiro'], [-12.97, -38.5, 3.1, 'Salvador'], [-30.03, -51.23, 2.2, 'Porto Alegre'], [-3.73, -38.52, 2.8, 'Fortaleza'], [-15.79, -47.88, 3.0, 'Brasília'], [-3.12, -60.02, 2.1, 'Manaus']] },
  format: { title: 'Lojas por cidade' },
}
const WORLD_POINTS = { v: 2, type: 'pointmap', data: { geo: [[-23.55, -46.63, 12], [40.71, -74.0, 20], [51.5, -0.12, 9], [35.68, 139.69, 15]] }, format: { title: 'Escritórios no mundo' } }

async function openBlocks(browser, variant, blocks, extra = {}) {
  const ctx = await newVariantContext(browser, variant)
  if (extra.init) await ctx.addInitScript(extra.init)
  const page = await ctx.newPage()
  const errors = []
  const requests = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('request', (r) => requests.push(r.url()))
  const geoHits = await routeGeo(page, extra.geo)
  const body = sessionBody(ids.s3)
  body.messages = [
    body.messages[0],
    {
      id: '9002', role: 'assistant', content: 'Análise:\n\n' + blocks.map((_, i) => `{{block:${i}}}`).join('\n\n'), attachments: null, model: MODEL, prompt_tokens: 120, completion_tokens: 80,
      blocks, tool_calls: null, created_at: '2026-11-17T07:09:00.000Z', media_processing: null, intent_classify: null, reasoning: null,
    },
  ]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  await page.goto(`/#/chat/${ids.s3}`)
  await page.locator('[data-block="chart"]').first().waitFor({ timeout: 20_000 })
  return { ctx, page, errors, requests, geoHits }
}
const block = (page, title) => page.locator('[data-block="chart"]', { hasText: title }).first()

for (const theme of ['light', 'dark']) {
  test(`choropleth and point maps draw from the served geometry, with one text alternative and no var() (${theme})`, async ({ browser }) => {
    const blocks = [BR_UF, WORLD, UNMATCHED, POINTS, WORLD_POINTS].map((s, i) => v2(s, i))
    const { ctx, page, errors, requests, geoHits } = await openBlocks(browser, { theme, mobile: false }, blocks)
    for (const [spec, layer] of [[BR_UF, 'br-uf'], [WORLD, 'world'], [UNMATCHED, 'br-uf'], [POINTS, 'br-uf'], [WORLD_POINTS, 'world']]) {
      const b = block(page, spec.format.title)
      await b.scrollIntoViewIfNeeded()
      await expect(b.locator(SURFACE), spec.format.title).toBeVisible({ timeout: 20_000 })
      await expect(b.locator('[data-map]')).toHaveAttribute('data-map-layer', layer)
      await expect(b.locator('[role="img"]')).toHaveCount(1)
      await expect(b.locator('[role="img"]').first()).toHaveAttribute('aria-label', /.{20,}/)
      const svg = await b.locator(SURFACE).evaluate((e) => e.outerHTML)
      expect(svg.includes('var('), 'var( in the SVG').toBe(false)
      expect(svg).toContain('Natural Earth · IBGE')
      expect(await b.locator(SURFACE).evaluate((e) => e.querySelectorAll('path').length)).toBeGreaterThan(20)
    }
    // the highest and the lowest region, by NAME, in the text alternative
    await expect(block(page, BR_UF.format.title).locator('[role="img"]').first()).toHaveAttribute('aria-label', /Highest: São Paulo \(200\)\. Lowest: Roraima \(6\)/)
    // the unmatched count is in the footer and the two unknown names are not on the map
    await expect(block(page, UNMATCHED.format.title).locator('[data-map-unmatched]')).toHaveText(/2 regions could not be placed/)
    await expect(block(page, BR_UF.format.title).locator('[data-map-unmatched]')).toHaveCount(0)
    // a second map reuses the memoized geometry: each file is fetched once
    expect(geoHits.filter((n) => n.startsWith('br-uf.')).length).toBe(1)
    expect(geoHits.some((n) => n.startsWith('keys.br-mun')), 'the municipality keys are never fetched for UF and country maps').toBe(false)
    // no external request: every request the page made is to the app's own origin (or a data/blob URL)
    const origin = new URL(page.url()).origin
    const external = requests.filter((u) => !/^(data|blob|about):/.test(u) && new URL(u).origin !== origin)
    expect(external).toEqual([])
    expect(errors).toEqual([])
    await ctx.close()
  })
}

test('hovering a region names it with its formatted value; a point has a target larger than its mark', async ({ browser }) => {
  const { ctx, page } = await openBlocks(browser, { theme: 'light', mobile: false }, [v2(BR_UF, 0), v2(POINTS, 1)])
  const b = block(page, BR_UF.format.title)
  // the largest region (Amazonas): its centre is inside it
  const big = await b.locator(SURFACE).evaluate((svg) => {
    const ps = [...svg.querySelectorAll(':scope > g:first-of-type > path')].map((p, i) => ({ i, a: p.getBBox().width * p.getBBox().height }))
    return ps.sort((x, y) => y.a - x.a)[0].i
  })
  const sp = b.locator(`${SURFACE} > g:first-of-type > path`).nth(big)
  await sp.scrollIntoViewIfNeeded()
  const box = await sp.boundingBox()
  await expect
    .poll(async () => {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.move(box.x + box.width / 2 + 1, box.y + box.height / 2 + 1)
      return (await b.locator('[data-map-tip]').allInnerTexts()).join(' ')
    }, { timeout: 10_000 })
    .toMatch(/^[^:]+: \d+/)
  const p = block(page, POINTS.format.title)
  await p.scrollIntoViewIfNeeded()
  const circle = await p.locator(`${SURFACE} circle`).first().boundingBox()
  // 6 px beside a dot of ~3 px: still a hit
  await expect
    .poll(async () => {
      await page.mouse.move(circle.x + circle.width / 2 + 6, circle.y + circle.height / 2)
      await page.mouse.move(circle.x + circle.width / 2 + 7, circle.y + circle.height / 2)
      return (await p.locator('[data-map-tip]').allInnerTexts()).join(' ')
    }, { timeout: 10_000 })
    .toMatch(/São Paulo: 12\.4|Rio de Janeiro|Salvador/)
  await ctx.close()
})

test('the table view is the keyboard path: the regions as rows; PNG export downloads a file', async ({ browser }) => {
  const { ctx, page } = await openBlocks(browser, { theme: 'light', mobile: false }, [v2(BR_UF)])
  const b = block(page, BR_UF.format.title)
  await expect(b.locator(SURFACE)).toBeVisible({ timeout: 20_000 })
  const [download] = await Promise.all([page.waitForEvent('download'), b.getByRole('button', { name: 'Export as image (PNG)' }).click()])
  expect(download.suggestedFilename()).toMatch(/\.png$/)
  const png = readFileSync(await download.path())
  expect(png.subarray(1, 4).toString()).toBe('PNG')
  expect(png.length).toBeGreaterThan(5_000)
  await b.getByRole('tab', { name: 'Table' }).click()
  await expect(b.getByRole('columnheader', { name: /region/i })).toBeVisible()
  await expect(b.getByRole('cell', { name: 'AM', exact: true })).toBeVisible()
  await expect(b.locator(SURFACE)).toHaveCount(0)
  await ctx.close()
})

test('a choropleth still uses MapBlock when the legacy chart engine is selected', async ({ browser }) => {
  const { ctx, page } = await openBlocks(browser, { theme: 'light', mobile: false }, [v2(BR_UF)], {
    init: () => localStorage.setItem('prism.chartEngine', 'legacy'),
  })
  await expect(block(page, BR_UF.format.title).locator(SURFACE)).toBeVisible({ timeout: 3_000 })
  await ctx.close()
})

test('a map with no-data regions keeps its hatch pattern in the SVG that the PNG export serializes, and exports a PNG', async ({ browser }) => {
  const { ctx, page } = await openBlocks(browser, { theme: 'light', mobile: false }, [v2(UNMATCHED), v2(BR_UF, 1)])
  const b = block(page, UNMATCHED.format.title)
  await expect(b.locator(SURFACE)).toBeVisible({ timeout: 20_000 })
  const ids = await page.locator(`${SURFACE} pattern`).evaluateAll((ps) => ps.map((p) => p.id))
  expect(ids.length).toBe(1)
  expect(ids[0]).toMatch(/^nodata-/)
  await expect(b.locator(`${SURFACE} path[fill="url(#${ids[0].replace(/:/g, '\\:')})"]`).first()).toBeAttached()
  const [download] = await Promise.all([page.waitForEvent('download'), b.getByRole('button', { name: 'Export as image (PNG)' }).click()])
  expect(readFileSync(await download.path()).subarray(1, 4).toString()).toBe('PNG')
  await ctx.close()
})

test('a spec whose regions do not resolve is the data in a table with the quiet footnote; a failed geometry fetch offers Try again', async ({ browser }) => {
  const nope = { v: 2, type: 'choropleth', data: { geo: [['Foo', 1], ['Bar', 2], ['Baz', 3]] }, format: { title: 'Nothing resolves' } }
  let fail = true
  const { ctx, page, errors } = await openBlocks(browser, { theme: 'light', mobile: false }, [v2(nope, 0), v2(BR_UF, 1)], { geo: { fail: (n) => fail && n.startsWith('br-uf.') } })
  const a = block(page, 'Nothing resolves')
  await expect(a.locator('[data-chart-note]')).toHaveText(/could not be drawn/, { timeout: 20_000 })
  await expect(a.locator(SURFACE)).toHaveCount(0)
  const b = block(page, BR_UF.format.title)
  await expect(b.locator('[data-chart-note]')).toContainText(/could not be loaded/, { timeout: 20_000 })
  fail = false
  await b.getByRole('button', { name: 'Try again' }).click()
  await expect(b.locator(SURFACE)).toBeVisible({ timeout: 20_000 })
  expect(errors).toEqual([])
  await ctx.close()
})

test('no axe violation in a map block (serious or critical), both themes', async ({ browser }) => {
  for (const theme of ['light', 'dark']) {
    const { ctx, page } = await openBlocks(browser, { theme, mobile: false }, [v2(BR_UF)])
    await expect(page.locator(SURFACE)).toBeVisible({ timeout: 20_000 })
    const r = await new AxeBuilder({ page }).include('[data-map]').withTags(AXE_TAGS).analyze()
    expect(r.violations.filter((v) => ['serious', 'critical'].includes(v.impact)), theme).toEqual([])
    await ctx.close()
  }
})

const EVIDENCE = process.env.CHART_EVIDENCE_DIR
test('evidence screenshots (only with CHART_EVIDENCE_DIR)', async ({ browser }) => {
  test.skip(!EVIDENCE, 'set CHART_EVIDENCE_DIR to write the screenshots')
  for (const theme of ['light', 'dark']) {
    const specs = { 'br-uf': BR_UF, world: WORLD, unmatched: UNMATCHED, points: POINTS, 'world-points': WORLD_POINTS }
    const { ctx, page } = await openBlocks(browser, { theme, mobile: false }, Object.values(specs).map((s, i) => v2(s, i)))
    mkdirSync(EVIDENCE, { recursive: true })
    await page.setViewportSize({ width: 900, height: 1500 })
    for (const [name, spec] of Object.entries(specs)) {
      const b = block(page, spec.format.title)
      await b.scrollIntoViewIfNeeded()
      await expect(b.locator(SURFACE)).toBeVisible({ timeout: 20_000 })
      await b.screenshot({ path: path.join(EVIDENCE, `${name}-${theme}.png`) })
    }
    await ctx.close()
  }
})
