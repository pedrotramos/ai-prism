// CH6 QA r2: the recipient of a version-scoped DECK share exports a .pptx through the lazily-loaded extractor (SharedVersionsView -> import('domToSlideOps')).
// The test holds the export POST (the busy state spans the whole export) to prove the FIRST click already shows the disabled "Exporting…" state, then releases it
// and checks the extractor chunk was fetched (it is a separate chunk, never in the entry; deckChartsRuntime shares it, so a chart slide may pull it in at render,
// before the click), the submitted ops carry a chart PNG (not an SVG blip) and the download completes. Every /api request is answered with page.route (no backend).
import { test, expect } from '@playwright/test'
import { newVariantContext } from './lib.mjs'

const TOKEN = 'DeCkShArEtOkEn1234567'
const at = (n) => new Date(Date.now() + n * 86400_000).toISOString()
const spec = { v: 2, type: 'bar', data: { series: [{ name: 'Receita', data: [{ label: 'Norte', value: 10 }, { label: 'Sul', value: 30 }, { label: 'Leste', value: 20 }] }] }, format: { title: 'O Sul lidera' } }
const attr = (s) => JSON.stringify(s).replace(/&/g, '&amp;').replace(/'/g, '&#39;')
const frame = 'width:1280px;height:720px;box-sizing:border-box;padding:48px;font-family:system-ui'
const SLIDES = [`<section class="slide" style="${frame};background:#fafafa"><h2 style="margin:0 0 16px">Resultados</h2><figure class="prism-chart" data-size="half" style="margin:0" data-prism-chart='${attr(spec)}'></figure></section>`]
const meta = (n) => ({ versionNo: n, title: `Deck v${n}`, source: 'studio_save', createdBy: 'ana.lima@example.com', createdAt: at(-n), sealed: true, review: 'none', baseVersionNo: null, bytes: 900 })

test('the recipient exports a shared deck: first click shows "Exporting…", the lazy extractor loads, the ops carry a chart PNG and the download completes', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const exported = { body: null, url: '' }
  let release
  const gate = new Promise((res) => { release = res })
  const chunkRequests = []
  page.on('request', (r) => /\/assets\/domToSlideOps[^/]*\.js(\?.*)?$/.test(r.url()) && chunkRequests.push(r.url()))
  await page.route('**/api/deck-templates/selected', (r) => r.fulfill({ json: { template: null } }))
  await page.route('**/api/shares**', async (route) => {
    const req = route.request()
    const p = new URL(req.url()).pathname.replace(/^\/api\/shares\/?/, '')
    if (req.method() === 'GET' && p === TOKEN) {
      return route.fulfill({ json: { mode: 'snapshot', kind: 'artifact', access: 'versions', title: 'Deck', owner: 'ana.lima@example.com', createdAt: at(-2), expiresAt: at(20), myRole: 'view', artifact: { kind: 'deck' }, versions: [meta(1)] } })
    }
    if (req.method() === 'GET' && p === `${TOKEN}/versions/1`) {
      return route.fulfill({ json: { ...meta(1), kind: 'deck', artifactId: '31', content: { slides: SLIDES } } })
    }
    if (req.method() === 'POST' && p === `${TOKEN}/versions/1/export`) {
      exported.body = req.postData() || ''
      exported.url = req.url()
      await gate
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from('PK') })
    }
    return route.fulfill({ status: 404, json: { error: 'share_not_found' } })
  })
  try {
    await page.goto(`${baseURL}/#/s/${TOKEN}`)
    const exportBtn = page.getByRole('button', { name: 'Export .pptx', exact: true })
    await expect(exportBtn).toBeEnabled({ timeout: 20_000 })
    const download = page.waitForEvent('download')
    await exportBtn.click()
    // first click: the export is in flight (POST held), the button is already the disabled loading state
    const busyBtn = page.getByRole('button', { name: 'Exporting…', exact: true })
    await expect(busyBtn).toBeVisible()
    await expect(busyBtn).toBeDisabled()
    await expect.poll(() => exported.body, { message: 'the ops were extracted and posted' }).not.toBeNull()
    await expect(busyBtn).toBeDisabled() // still busy while the POST is held
    release()
    const dl = await download
    expect(dl.suggestedFilename()).toMatch(/\.pptx$/)
    expect(chunkRequests.length, 'the lazy extractor chunk was fetched (a separate chunk, not the entry)').toBeGreaterThanOrEqual(1)
    // the submitted ops: slide 1 has exactly one chart PNG op, no SVG blip
    expect(exported.url).toContain(`/api/shares/${TOKEN}/versions/1/export`)
    const posted = JSON.parse(exported.body)
    const slides = Array.isArray(posted) ? posted : posted.slides || posted.ops || []
    const images = (slides[0]?.ops || []).filter((o) => o.type === 'image')
    const pngs = images.filter((o) => /^data:image\/png;base64,/.test(o.dataUrl || ''))
    expect(pngs.length, 'at least one chart PNG op').toBeGreaterThanOrEqual(1)
    expect(images.filter((o) => /svg/.test(o.dataUrl || ''))).toHaveLength(0)
    expect(Buffer.from(pngs[0].dataUrl.split(',')[1], 'base64').subarray(1, 4).toString()).toBe('PNG')
    // the button returns to its idle state
    await expect(exportBtn).toBeEnabled()
    expect(errors).toEqual([])
  } finally {
    release?.()
    await ctx.close()
  }
})
