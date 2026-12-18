// Deck charts (design-charts §R.8 CH5): a `data-prism-chart` figure is drawn in the studio preview and in the editor with the selected template's theme, the stored
// slide keeps only the attribute (the editor takes its drawing out on Save), a figure that cannot be drawn is a table, and a hand-drawn SVG slide is untouched.
// The deck endpoint is stateful (page.route) so Save is observable; nothing else of the recorded fixtures changes.
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext } from './lib.mjs'

const fixtures = loadFixtures()
const { ids } = fixtures

const spec = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'Norte', value: 10 }, { label: 'Sul', value: 30 }, { label: 'Leste', value: 20 }] }] }, format: { title: 'O Sul lidera' } }
const attr = (s) => JSON.stringify(s).replace(/&/g, '&amp;').replace(/'/g, '&#39;')
const frame = 'width:1280px;height:720px;box-sizing:border-box;padding:48px;font-family:system-ui'
const SLIDES = [
  `<section class="slide" style="${frame};background:#fafafa"><h2 style="margin:0 0 16px">Resultados</h2><figure class="prism-chart" data-size="half" style="margin:0" data-prism-chart='${attr(spec)}'></figure></section>`,
  `<section class="slide" style="${frame}"><h2>Tabela</h2><table><tbody><tr><td>Norte</td><td>10</td></tr></tbody></table></section>`,
  `<section class="slide" style="${frame}"><h2>Antigo</h2><svg viewBox="0 0 100 40" width="400" height="160"><rect width="60" height="30" fill="#123456"/></svg></section>`,
]

async function openStudio(browser, baseURL, { edit = false, slides = SLIDES } = {}) {
  const state = { deck: { id: ids.deck, sessionId: ids.s1, title: 'Deck com gráficos', slides, format: 'html' }, patches: [] }
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const errors = []
  await ctx.route(`**/api/decks/${ids.deck}`, async (route) => {
    const req = route.request()
    if (req.method() === 'PATCH') {
      const body = req.postDataJSON()
      state.deck = { ...state.deck, ...body }
      state.patches.push(body.slides)
      return route.fulfill({ json: { deck: state.deck } })
    }
    return route.fulfill({ json: { deck: state.deck } })
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 300)))
  await page.goto(`${baseURL}/#/chat/${ids.s1}`, { waitUntil: 'domcontentloaded' })
  const open = page.locator('[data-artifact-card="deck"] [data-card-primary]').first()
  await expect(open).toBeVisible()
  await open.click()
  const studio = page.locator('[data-studio="deck"]')
  await expect(studio).toBeVisible()
  if (edit) await studio.getByRole('button', { name: 'Edit', exact: true }).click()
  return { ctx, page, studio, state, errors }
}
const slideFrame = (studio) => studio.locator('iframe[title]').first().contentFrame()

test('the preview draws the chart figure; the stored attribute is untouched', async ({ browser, baseURL }) => {
  const { ctx, studio, errors } = await openStudio(browser, baseURL)
  try {
    const svg = slideFrame(studio).locator('figure[data-prism-chart] svg[data-prism-chart-svg]')
    await expect(svg).toBeVisible({ timeout: 20_000 })
    await expect(svg).toHaveAttribute('width', '540')
    await expect(slideFrame(studio).locator('figure[data-prism-chart] svg text', { hasText: 'Sul' }).first()).toBeAttached()
    expect(await slideFrame(studio).locator('figure[data-prism-chart]').getAttribute('data-prism-chart')).toBe(JSON.stringify(spec))
    expect(errors).toEqual([])
  } finally {
    await ctx.close()
  }
})

test('the editor shows the chart and Save stores only the attribute', async ({ browser, baseURL }) => {
  const { ctx, studio, state } = await openStudio(browser, baseURL, { edit: true })
  try {
    await expect(slideFrame(studio).locator('figure[data-prism-chart] svg[data-prism-chart-svg]')).toBeVisible({ timeout: 20_000 })
    const design = studio.locator('[data-slide-design]')
    await expect(design).toBeVisible()
    await design.getByLabel('Top', { exact: true }).fill('40') // any edit: the whole slide is serialized
    await design.getByLabel('Top', { exact: true }).press('Enter')
    await studio.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => state.patches.length).toBeGreaterThan(0)
    const saved = state.patches.at(-1)[0]
    expect(saved).toContain('data-prism-chart=')
    expect(saved).not.toContain('data-prism-chart-svg')
    expect(saved).not.toMatch(/<svg/)
    expect(saved).toContain('padding') // the edit itself landed
  } finally {
    await ctx.close()
  }
})

test('the export frame rasterizes the chart: ONE PNG image op at 2x (no SVG blip), and a legacy hand-drawn SVG slide still exports as an SVG image', async ({ browser, baseURL }) => {
  const { ctx, page, studio, errors } = await openStudio(browser, baseURL)
  try {
    const exported = { body: null }
    await page.route(`**/api/decks/${ids.deck}/export-html`, (r) => {
      exported.body = r.request().postData() || ''
      return r.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from('PK') })
    })
    await expect(slideFrame(studio).locator('figure[data-prism-chart] svg[data-prism-chart-svg]')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: 'Export', exact: true }).click()
    await page.getByRole('menuitem', { name: /Universal fonts/ }).click()
    await expect.poll(() => exported.body, { timeout: 30_000 }).not.toBeNull()
    const posted = JSON.parse(exported.body)
    const slides = Array.isArray(posted) ? posted : posted.slides || posted.ops || []
    const imagesOf = (s) => (s.ops || []).filter((o) => o.type === 'image')
    const pngs = imagesOf(slides[0]).filter((o) => /^data:image\/png;base64,/.test(o.dataUrl || ''))
    expect(pngs, 'slide 1: the chart is exactly one PNG image op').toHaveLength(1)
    expect(imagesOf(slides[0]).filter((o) => /svg/.test(o.dataUrl || '')), 'no SVG blip for the chart').toHaveLength(0)
    const png = Buffer.from(pngs[0].dataUrl.split(',')[1], 'base64')
    expect(png.subarray(1, 4).toString()).toBe('PNG')
    const [pw, ph] = [png.readUInt32BE(16), png.readUInt32BE(20)]
    const scale = pw / pngs[0].w
    expect([2, 1.5]).toContain(scale) // 2x, or 1.5x over the 600 KB budget
    expect(ph).toBe(Math.round(pngs[0].h * scale))
    expect(pngs[0].dataUrl.length).toBeLessThan(1_500_000)
    // the legacy hand-drawn SVG keeps today's path
    expect(imagesOf(slides[2]).filter((o) => /^data:image\/svg\+xml;base64,/.test(o.dataUrl || ''))).toHaveLength(1)
    // the sandboxed export frame always logs that it may not run scripts (the base does too): anything else is a failure
    expect(errors.filter((e) => !/Blocked script execution|chart_export/.test(e))).toEqual([])
  } finally {
    await ctx.close()
  }
})

// F13: the figure box (`data-w` / `data-h`) sizes the drawing in the preview, and Save keeps the attributes
test('a figure with data-h / data-w is drawn at that box in the preview and keeps it through Save', async ({ browser, baseURL }) => {
  const boxed = [SLIDES[0].replace('data-size="half"', 'data-size="half" data-w="400" data-h="260"')]
  const { ctx, studio, state } = await openStudio(browser, baseURL, { edit: true, slides: boxed })
  try {
    const svg = slideFrame(studio).locator('figure[data-prism-chart] svg[data-prism-chart-svg]')
    await expect(svg).toBeVisible({ timeout: 20_000 })
    await expect(svg).toHaveAttribute('width', '400')
    await expect(svg).toHaveAttribute('height', '260')
    const design = studio.locator('[data-slide-design]')
    await design.getByLabel('Top', { exact: true }).fill('40')
    await design.getByLabel('Top', { exact: true }).press('Enter')
    await studio.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => state.patches.length).toBeGreaterThan(0)
    const saved = state.patches.at(-1)[0]
    expect(saved).toMatch(/data-h="260"/)
    expect(saved).toMatch(/data-w="400"/)
    expect(saved).not.toContain('data-prism-chart-svg')
  } finally {
    await ctx.close()
  }
})
