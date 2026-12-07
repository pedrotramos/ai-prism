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

test('D59: two rendered maps keep unique hatch ids, hatch their regions and legend, and preserve the hatch in PNG export', async ({ browser }) => {
  const { ctx, page } = await openBlocks(browser, { theme: 'light', mobile: false }, [v2(UNMATCHED), v2(WORLD, 1)])
  const surfaces = page.locator(SURFACE)
  await expect(surfaces).toHaveCount(2, { timeout: 20_000 })
  const actual = await surfaces.evaluateAll((svgs) => svgs.map((svg) => {
    const pattern = svg.querySelector('pattern')
    const id = pattern?.id ?? ''
    const stroke = pattern?.querySelector('line')?.getAttribute('stroke') ?? ''
    const region = svg.querySelector(`path[fill="url(#${id})"]`)
    const legend = svg.querySelector(`rect[fill="url(#${id})"]`)
    return { id, stroke, regionStroke: region?.getAttribute('stroke'), legendStroke: legend?.getAttribute('stroke'), legendFill: legend?.getAttribute('fill') }
  }))
  const ids = actual.map((x) => x.id)
  expect(ids.every((id) => /^nodata-/.test(id))).toBe(true)
  expect(new Set(ids).size).toBe(2)
  for (const x of actual) {
    expect(x.regionStroke).toBe(x.stroke)
    expect(x.legendStroke).toBe(x.stroke)
    expect(x.legendFill).toBe(`url(#${x.id})`)
  }
  const b = block(page, UNMATCHED.format.title)
  const [download] = await Promise.all([page.waitForEvent('download'), b.getByRole('button', { name: 'Export as image (PNG)' }).click()])
  const png = readFileSync(await download.path())
  expect(png.subarray(1, 4).toString()).toBe('PNG')
  const raster = await page.evaluate(async ({ base64, title }) => {
    const block = [...document.querySelectorAll('[data-block="chart"]')].find((el) => el.textContent.includes(title))
    const svg = block.querySelector('svg[data-chart-surface]')
    const path = [...svg.querySelectorAll('path[fill^="url(#"]')].sort((a, b) => b.getBBox().width * b.getBBox().height - a.getBBox().width * a.getBBox().height)[0]
    const box = path.getBBox()
    let sample = null
    for (let y = box.y + 2; y < box.y + box.height - 2; y += 2) for (let x = box.x + 2; x < box.x + box.width - 2; x += 2) {
      if (!path.isPointInFill(new DOMPoint(x, y))) continue
      const edge = Math.min(x - box.x, box.x + box.width - x, y - box.y, box.y + box.height - y)
      if (!sample || edge > sample.edge) sample = { x, y, edge }
    }
    if (!sample || sample.edge < 20) throw new Error('no interior sample away from the region outline')
    const vb = svg.viewBox.baseVal
    const x = sample.x / vb.width * svg.clientWidth * 2
    const y = sample.y / vb.height * svg.clientHeight * 2
    const img = new Image()
    img.src = `data:image/png;base64,${base64}`
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    const line = svg.querySelector('pattern line').getAttribute('stroke').match(/[0-9a-f]{2}/gi).map((h) => parseInt(h, 16))
    const px = Math.round(x); const py = Math.round(y); let hatchPixels = 0
    for (let dy = -30; dy <= 30; dy++) for (let dx = -30; dx <= 30; dx++) {
      const xx = px + dx; const yy = py + dy
      if (xx < 0 || yy < 0 || xx >= canvas.width || yy >= canvas.height) continue
      const i = (yy * canvas.width + xx) * 4; const d = pixels.subarray(i, i + 3)
      if (Math.max(Math.abs(d[0] - line[0]), Math.abs(d[1] - line[1]), Math.abs(d[2] - line[2])) <= 8) hatchPixels++
    }
    return { hatchPixels, width: img.naturalWidth, height: img.naturalHeight }
  }, { base64: png.toString('base64'), title: UNMATCHED.format.title })
  expect(raster.hatchPixels).toBeGreaterThan(10)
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
