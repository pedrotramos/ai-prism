// Charts in the chat (design-charts.md §R.5, CH2): every non-map type drawn by ECharts from a model-authored spec, with the tooltip, the legend
// toggle, zoom, the Chart/Table switch, PNG and CSV, the families that load on demand, the XSS fixture, stored v1 charts, accessibility and the
// artifact cards of the same messages. Served with page.route so the recorded fixtures stay untouched. State is read from data-* attributes
// (data-zoom-range, data-hidden-series), never by dragging gestures.
//
// CHART_EVIDENCE_DIR=<dir> additionally saves a screenshot of every type, light and dark, plain / highlight / labels / annotations.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { loadFixtures, newVariantContext, AXE_TAGS } from './lib.mjs'
import { routeGeo } from './geoRoutes.mjs'
import { FIXTURES, XSS_SPEC, HOSTILE } from '../../shared/chart/testFixtures.ts'

const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const MODEL = sessionBody(ids.s1).messages[1].model

const PIVOT = [
  { name: 'Loja', data: [{ label: 'Sul', value: 120 }, { label: 'Norte', value: 80 }, { label: 'Sudeste', value: 300 }] },
  { name: 'Online', data: [{ label: 'Sul', value: 90 }, { label: 'Norte', value: null }, { label: 'Sudeste', value: 410 }] },
]
const v2 = (spec, i = 0) => ({ type: 'chart', v: 2, chartId: `c:9001:${i}`, spec })
const TYPES = Object.keys(FIXTURES)
const SURFACE = '[data-echart] svg[data-chart-surface]'

async function openBlocks(browser, variant, blocks, ready, extra = {}) {
  const ctx = await newVariantContext(browser, variant)
  if (extra.init) await ctx.addInitScript(extra.init)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  if (extra.reducedMotion) await page.emulateMedia({ reducedMotion: 'reduce' })
  const body = sessionBody(ids.s3)
  body.messages = [
    body.messages[0],
    {
      id: '9001',
      role: 'assistant',
      content: 'Análise:\n\n' + blocks.map((_, i) => `{{block:${i}}}`).join('\n\n'),
      attachments: null,
      model: MODEL,
      prompt_tokens: 120,
      completion_tokens: 80,
      blocks,
      tool_calls: null,
      created_at: '2026-11-17T07:09:00.000Z',
      media_processing: null,
      intent_classify: null,
      reasoning: null,
    },
  ]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  if (extra.before) await extra.before(page)
  await page.goto(`/#/chat/${ids.s3}`)
  if (ready) await page.locator(ready).first().waitFor({ timeout: 20_000 })
  return { ctx, page, errors }
}
const block = (page, type) => page.locator(`[data-block="chart"][data-chart-type="${type}"]`).first()
const surface = (b) => b.locator(SURFACE).first()

const series = (name, values, labels) => ({ name, data: values.map((value, i) => ({ label: labels[i] ?? `L${i + 1}`, value })) })
const longLine = (n, zoom) => ({
  v: 2,
  type: 'line',
  data: { series: [series('Daily', Array.from({ length: n }, (_, i) => 10 + (i % 17)), Array.from({ length: n }, (_, i) => `d${i + 1}`))] },
  format: { title: 'A long series', ...(zoom ? { interaction: { zoom } } : {}) },
})

// ---- every type ------------------------------------------------------------------------------------------------------------------------

test('every non-map type is drawn by ECharts with a text alternative and no var() in the SVG (both themes)', async ({ browser }) => {
  for (const theme of ['light', 'dark']) {
    const blocks = TYPES.map((t, i) => v2(FIXTURES[t], i))
    const { ctx, page, errors } = await openBlocks(browser, { theme, mobile: false }, blocks, `[data-chart-type="${TYPES.at(-1)}"] ${SURFACE}`)
    for (const t of TYPES) {
      const b = block(page, t)
      await b.scrollIntoViewIfNeeded()
      if (t === 'kpi') await expect(b.locator('[data-kpi-tile] [data-kpi-value]')).toHaveText('1,250,000')
      else await expect(surface(b), `${t} ${theme}`).toBeVisible({ timeout: 20_000 })
      // one text alternative per chart: ECharts' own role and label never stay nested inside it
      await expect(b.locator('[role="img"]'), t).toHaveCount(1)
      await expect(b.locator('[role="img"]').first(), t).toHaveAttribute('aria-label', /.{20,}/)
      const svg = await b.locator('svg').first().evaluate((e) => e.outerHTML)
      expect(svg.includes('var('), `${t} ${theme}: var( in the SVG`).toBe(false)
    }
    expect(errors).toEqual([])
    await ctx.close()
  }
})

test('the tooltip shows the hovered category with our own formatter', async ({ browser }) => {
  const { ctx, page } = await openBlocks(browser, { theme: 'light', mobile: false }, [v2(FIXTURES.bar)], SURFACE)
  const b = block(page, 'bar')
  const box = await surface(b).boundingBox()
  await expect
    .poll(async () => {
      await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5)
      await page.mouse.move(box.x + box.width * 0.31, box.y + box.height * 0.5)
      return (await b.locator('[data-echart] > div').allInnerTexts()).join(' ')
    }, { timeout: 10_000 })
    .toMatch(/EMEA|North America|LATAM|APAC/)
  await ctx.close()
})

test('hostile labels, series names, titles and notes render as text: the SVG, the tooltip and the page stay inert', async ({ browser }) => {
  const { ctx, page, errors } = await openBlocks(browser, { theme: 'dark', mobile: false }, [v2(XSS_SPEC)], SURFACE)
  const b = block(page, 'bar')
  const box = await surface(b).boundingBox()
  for (const fx of [0.25, 0.3, 0.6, 0.75]) {
    await page.mouse.move(box.x + box.width * fx, box.y + box.height * 0.5)
    await page.mouse.move(box.x + box.width * (fx + 0.01), box.y + box.height * 0.5)
  }
  await expect.poll(async () => (await b.locator('[data-echart] > div').allInnerTexts()).join(' '), { timeout: 10_000 }).toContain('<img')
  await expect(page.locator('[data-block] img, [data-block] script, [data-echart] b:has(img)')).toHaveCount(0)
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined()
  expect(await b.locator('svg').first().evaluate((e) => /<img|<script|onerror/i.test(e.outerHTML.replace(/&lt;[^]*?&gt;/g, '')))).toBe(false)
  // the title and the note are text too
  await expect(b.locator('[data-block-title]')).toContainText(HOSTILE)
  expect(errors).toEqual([])
  await ctx.close()
})

test('the legend toggles a series, and the state is readable', async ({ browser }) => {
  const { ctx, page } = await openBlocks(browser, { theme: 'light', mobile: false }, [v2(FIXTURES.bar)], SURFACE)
  const b = block(page, 'bar')
  const host = b.locator('[data-echart]').first()
  await b.locator('svg text', { hasText: /^Q3$/ }).first().click()
  await expect(host).toHaveAttribute('data-hidden-series', '1')
  await b.locator('svg text', { hasText: /^Q3$/ }).first().click()
  await expect(host).toHaveAttribute('data-hidden-series', '0')
  await ctx.close()
})

// "auto" above 60 points is pinned in compileECharts.test.ts: the validator caps a line at 30 points (CHART_LIMITS), so a chat block never reaches it yet.
test('zoom: forced on or off by the format, none by default for 30 points, and reset', async ({ browser }) => {
  const blocks = [v2(longLine(30, 'on')), v2({ ...longLine(5, 'on'), format: { title: 'Zoom on', interaction: { zoom: 'on' } } }, 1), v2({ ...longLine(30, 'off'), format: { title: 'Zoom off', interaction: { zoom: 'off' } } }, 2), v2(FIXTURES.pie, 3), v2({ ...longLine(30), format: { title: 'Zoom auto' } }, 4)]
  const { ctx, page } = await openBlocks(browser, { theme: 'light', mobile: false }, blocks, SURFACE)
  const named = (t) => page.locator('[data-block="chart"]', { hasText: t }).first()
  const reset = (b) => b.getByRole('button', { name: 'Reset zoom' })
  await expect(reset(named('A long series'))).toBeVisible()
  await expect(reset(named('Zoom on'))).toBeVisible()
  await expect(reset(named('Zoom off'))).toHaveCount(0)
  await expect(reset(named('Zoom auto'))).toHaveCount(0)
  await expect(reset(block(page, 'pie'))).toHaveCount(0)

  const b = named('A long series')
  const host = b.locator('[data-echart]').first()
  await b.scrollIntoViewIfNeeded()
  const box = await surface(b).boundingBox()
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.4)
  await page.mouse.wheel(0, -300)
  await expect(host).toHaveAttribute('data-zoom-range', /^\d+-\d+$/, { timeout: 10_000 })
  await expect(host).not.toHaveAttribute('data-zoom-range', '0-100')
  await reset(b).click()
  await expect(host).toHaveAttribute('data-zoom-range', '0-100')
  await ctx.close()
})

// ---- the shell: Chart / Table, PNG, CSV ----------------------------------------------------------------------------------------------

test('the block offers the chart and its table only, with the same rows, and the keyboard moves between them', async ({ browser }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto(`/#/chat/${ids.s1}`)
  const chart = page.locator('[data-block="chart"]').first()
  await chart.waitFor({ timeout: 15_000 })
  await expect(surface(chart)).toBeVisible({ timeout: 15_000 })

  // a v1 block of two series: no type alternates any more
  const tabs = chart.getByRole('tablist', { name: 'Chart view' }).getByRole('tab')
  await expect(tabs).toHaveText(['Chart', 'Table'])
  await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')
  await expect(chart.locator('[role="img"]').first()).toHaveAttribute('aria-label', /^Bar chart: Revenue by region/)
  await expect(chart.locator('[data-block-subtitle]')).toHaveText('Source: main.sales.fct_revenue')

  await tabs.nth(1).click()
  await expect(chart.getByRole('cell', { name: 'North America' })).toBeVisible()
  const rows = await chart.locator('tbody tr').evaluateAll((rs) => rs.map((r) => [...r.children].map((c) => c.textContent)))
  expect(rows).toEqual([
    ['North America', '41.2', '41.5'],
    ['EMEA', '27.9', '30.6'],
    ['LATAM', '12.4', '15'],
    ['APAC', '18.1', '17'],
  ])
  await expect(chart.getByRole('columnheader', { name: 'Q3' })).toBeVisible()
  // a table has no picture to export, but its data can be downloaded
  await expect(chart.getByRole('button', { name: 'Export as image (PNG)' })).toHaveCount(0)
  await expect(chart.getByRole('button', { name: 'Export data (CSV)' })).toBeVisible()

  // arrows, Home and End move and select; one tab stop
  const chartTab = chart.getByRole('tab', { name: 'Chart' })
  const tableTab = chart.getByRole('tab', { name: 'Table' })
  await chartTab.focus()
  await page.keyboard.press('ArrowRight')
  await expect(tableTab).toBeFocused()
  await expect(tableTab).toHaveAttribute('aria-selected', 'true')
  await expect(chart.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', await tableTab.getAttribute('id'))
  await page.keyboard.press('Home')
  await expect(chartTab).toBeFocused()
  await expect(chartTab).toHaveAttribute('tabindex', '0')
  await expect(tableTab).toHaveAttribute('tabindex', '-1')
  await expect(surface(chart)).toBeVisible()
  expect(errors).toEqual([])
  await ctx.close()
})

test('PNG and CSV downloads: the picture carries the title, the CSV the rows (formula cells defused)', async ({ browser }) => {
  const spec = { v: 2, type: 'bar', data: { series: [series('Rev', [5, -3], ['=SUM(A1)', 'plain'])] }, format: { title: 'Export me' } }
  const { ctx, page } = await openBlocks(browser, { theme: 'light', mobile: false }, [v2(spec)], SURFACE)
  const b = block(page, 'bar')
  const footer = b.locator('[data-block-footer]')
  const [png] = await Promise.all([page.waitForEvent('download', { timeout: 10_000 }), footer.getByRole('button', { name: 'Export as image (PNG)' }).click()])
  expect(png.suggestedFilename()).toBe('Export_me.png')
  const magic = readFileSync(await png.path()).subarray(0, 4)
  expect([...magic]).toEqual([0x89, 0x50, 0x4e, 0x47])
  const [csv] = await Promise.all([page.waitForEvent('download', { timeout: 10_000 }), footer.getByRole('button', { name: 'Export data (CSV)' }).click()])
  expect(csv.suggestedFilename()).toBe('Export_me.csv')
  const text = readFileSync(await csv.path(), 'utf8').replace(/^﻿/, '')
  expect(text).toBe("Category,Rev\r\n'=SUM(A1),5\r\nplain,-3")
  await expect(footer).not.toContainText(/python|calculated|computed/i)
  await ctx.close()
})

test('a v1 pivot opens as its table, the heatmap is its chart, and a v1 scatter and histogram are drawn', async ({ browser }) => {
  const blocks = [
    { type: 'chart', chartType: 'pivot', title: 'Receita por região e canal', rowLabel: 'Região', colLabel: 'Canal', valueLabel: 'Receita', series: PIVOT },
    {
      type: 'chart', chartType: 'scatter', title: 'Pedidos vs receita', xLabel: 'Receita', yLabel: 'Pedidos',
      series: [{ name: 'Sul', data: [{ label: '', x: 10, y: 2 }, { label: '', x: 20, y: 5 }] }, { name: 'Norte', data: [{ label: '', x: 12, y: 1 }] }],
    },
    { type: 'chart', chartType: 'histogram', title: 'Distribuição de receita', series: [series('Receita', [3, 7, 4, 1], ['0–10', '10–20', '20–30', '30–40'])] },
  ]
  const { ctx, page, errors } = await openBlocks(browser, { theme: 'dark', mobile: false }, blocks, `[data-chart-type="histogram"] ${SURFACE}`)
  const pivot = page.locator('[data-chart-type="pivot"]')
  await expect(pivot.getByRole('tab', { name: 'Pivot table' })).toHaveAttribute('aria-selected', 'true')
  await expect(pivot.getByRole('table')).toBeVisible()
  await expect(pivot.getByRole('columnheader', { name: 'Online' })).toBeVisible()
  await expect(pivot.getByRole('cell', { name: '1,000' })).toBeVisible()
  await pivot.getByRole('tab', { name: 'Chart' }).click()
  await expect(surface(pivot)).toBeVisible({ timeout: 15_000 })
  await expect(pivot.locator('svg text', { hasText: /^Sudeste$/ }).first()).toBeVisible()
  await pivot.getByRole('tab', { name: 'Pivot table' }).click()
  await expect(pivot.getByRole('cell', { name: '1,000' })).toBeVisible()

  const scatter = block(page, 'scatter')
  await expect(scatter.locator('[role="img"]').first()).toHaveAttribute('aria-label', /Pedidos vs receita/)
  await scatter.getByRole('tab', { name: 'Table' }).click()
  await expect(scatter.getByRole('columnheader', { name: 'Receita' })).toBeVisible()
  await expect(block(page, 'histogram').locator('[role="img"]').first()).toHaveAttribute('aria-label', /Histogram chart/)
  expect(errors).toEqual([])
  await ctx.close()
})

test('what cannot be drawn is the data in a table with a quiet footnote: a fatal spec, a map that matches no region, a malformed v1 series', async ({ browser }) => {
  const blocks = [
    v2({ v: 2, type: 'sunburst', data: { series: [series('A', [1, 2], ['x', 'y'])] }, format: { title: 'Unknown type' } }, 0),
    v2({ v: 2, type: 'choropleth', data: { geo: [['Foo', 1], ['Bar', 2]] }, format: { title: 'A map' } }, 1),
    { type: 'chart', chartType: 'bar', title: 'Malformed series', series: [{ name: 'no data' }] },
  ]
  const { ctx, page, errors } = await openBlocks(browser, { theme: 'light', mobile: false }, blocks, '[data-chart-note]', { before: (p) => routeGeo(p) })
  for (const title of ['Unknown type', 'A map', 'Malformed series']) {
    const b = page.locator('[data-block="chart"]', { hasText: title })
    await expect(b.locator('[data-chart-note]'), title).toHaveText(/could not be drawn/)
    await expect(b.locator(SURFACE)).toHaveCount(0)
    await expect(b.getByRole('tablist')).toHaveCount(0)
  }
  expect(errors).toEqual([])
  await ctx.close()
})

// ---- families: loaded on demand ---------------------------------------------------------------------------------------------------------

test('a family loads behind the skeleton, and a failed import offers the table, a footnote and Try again', async ({ browser }) => {
  let fail = true
  const { ctx, page, errors } = await openBlocks(browser, { theme: 'light', mobile: false }, [v2(FIXTURES.treemap)], null, {
    before: async (p) => {
      await p.route('**/assets/treemap-*.js', async (route) => {
        if (fail) return route.abort('failed')
        await new Promise((r) => setTimeout(r, 600))
        return route.continue()
      })
    },
  })
  const b = page.locator('[data-block="chart"]').first()
  await expect(b.locator('[data-chart-note]')).toContainText(/could not be loaded/, { timeout: 20_000 })
  await expect(b.getByRole('button', { name: 'Try again' })).toBeVisible()
  await expect(b.getByRole('table')).toBeVisible()
  await expect(b.locator(SURFACE)).toHaveCount(0)

  fail = false
  await b.getByRole('button', { name: 'Try again' }).click()
  // the skeleton stays until the family is registered, then the chart is drawn: no empty chart in between
  await expect(b.locator('[data-chart-skeleton]')).toBeVisible()
  await expect(b.locator(SURFACE)).toBeVisible({ timeout: 20_000 })
  await expect(b.locator('[data-chart-skeleton]')).toHaveCount(0)
  await expect(b.locator('[data-chart-note]')).toHaveCount(0)
  expect(errors).toEqual([])
  await ctx.close()
})

// ---- stored v1 charts ------------------------------------------------------------------------------------------------------------------

// Golden: the 8 v1 kinds as stored assistant messages (tests/fixtures/storedV1ChartMessages.json) render through the upgrade path with ECharts
// (a pivot is the table view of a heatmap), with no error boundary, no fallback note and no page error. The old CHART_ENGINE=legacy switch
// (localStorage `prism.chartEngine`) is gone: a stale value in a browser changes nothing.
const STORED_V1 = JSON.parse(readFileSync(new URL('../../tests/fixtures/storedV1ChartMessages.json', import.meta.url), 'utf8'))

for (const stale of [false, true]) {
  test(`the 8 stored v1 kinds render with ECharts via the upgrade path${stale ? ' (a stale prism.chartEngine=legacy is ignored)' : ''}`, async ({ browser }) => {
    const blocks = STORED_V1.map((m) => m.blocks[0])
    const { ctx, page, errors } = await openBlocks(browser, { theme: 'light', mobile: false }, blocks, `[data-block="chart"] ${SURFACE}`, {
      init: stale ? () => localStorage.setItem('prism.chartEngine', 'legacy') : undefined,
    })
    const charts = page.locator('[data-block="chart"]')
    await expect(charts).toHaveCount(8)
    for (const m of STORED_V1) {
      const b = page.locator(`[data-block="chart"][data-chart-type="${m.kind}"]`).first()
      if (m.kind === 'pivot') {
        await expect(b.locator('table').first()).toBeVisible({ timeout: 20_000 })
        continue
      }
      await expect(b.locator(SURFACE)).toBeVisible({ timeout: 20_000 })
      await expect(b.locator('[data-chart-note]')).toHaveCount(0)
    }
    await expect(page.locator('.recharts-wrapper')).toHaveCount(0)
    await expect(page.getByText(/something went wrong|could not be drawn/i)).toHaveCount(0)
    expect(errors).toEqual([])
    await ctx.close()
  })
}

// ---- accessibility ---------------------------------------------------------------------------------------------------------------------

test('every type has no serious or critical axe violation (both themes), and reduced motion still draws', async ({ browser }) => {
  for (const [theme, mobile, reduced] of [['dark', false, false], ['light', true, true]]) {
    const blocks = TYPES.map((t, i) => v2(FIXTURES[t], i))
    const { ctx, page, errors } = await openBlocks(browser, { theme, mobile }, blocks, `[data-chart-type="${TYPES.at(-1)}"] ${SURFACE}`, { reducedMotion: reduced })
    for (const t of TYPES) {
      const b = block(page, t)
      await b.scrollIntoViewIfNeeded()
      if (t !== 'kpi') await expect(surface(b), t).toBeVisible({ timeout: 20_000 })
    }
    const res = await new AxeBuilder({ page }).include('[data-block="chart"]').withTags(AXE_TAGS).analyze()
    const bad = res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id} (${v.nodes.length})`)
    expect(bad, `${theme} mobile=${mobile}`).toEqual([])
    expect(errors).toEqual([])
    await ctx.close()
  }
})

// ---- the same messages: the chips, the artifact cards ----------------------------------------------------------------------------------

// computes a button's colours against a probe set to the ink action tokens
const inkColors = (button) => {
  const probe = document.createElement('button')
  probe.style.backgroundColor = 'var(--action)'
  probe.style.color = 'var(--on-action)'
  document.body.append(probe)
  const e = getComputedStyle(probe)
  const a = getComputedStyle(button)
  const r = { bg: a.backgroundColor, actionBg: e.backgroundColor, fg: a.color, onAction: e.color }
  probe.remove()
  return r
}

test('the elicitation chips are keyboard-operable, the answers are persisted, and Continue is the ink action', async ({ browser }) => {
  for (const theme of ['light', 'dark']) {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    let persisted = null
    await page.route(`**/api/sessions/${ids.s1}/messages/62/question-answers`, async (route) => {
      persisted = route.request().postDataJSON()
      const body = sessionBody(ids.s1)
      const dq = body.messages.find((m) => m.id === '62' || m.id === 62).blocks[0]
      await route.fulfill({ json: { blocks: [{ ...dq, answers: persisted.answers }] } })
    })
    await page.goto(`/#/chat/${ids.s1}`)
    const box = page.locator('[data-block="deck-questions"]')
    await box.waitFor({ timeout: 15_000 })

    // single choice: a radio group with one tab stop; Space picks, arrows move and pick
    const aud = box.getByRole('radiogroup', { name: 'Who is the audience?' })
    const board = aud.getByRole('radio', { name: 'Board of directors' })
    await board.focus()
    await page.keyboard.press('Space')
    await expect(board).toHaveAttribute('aria-checked', 'true')
    await page.keyboard.press('ArrowRight')
    const exec = aud.getByRole('radio', { name: 'Executive team' })
    await expect(exec).toBeFocused()
    await expect(exec).toHaveAttribute('aria-checked', 'true')
    await expect(board).toHaveAttribute('aria-checked', 'false')
    await expect(aud.getByRole('radio', { name: 'Regional leads' })).toHaveAttribute('tabindex', '-1')

    // multiple choice: checkboxes, each one a tab stop
    const inc = box.getByRole('group', { name: 'What should it include?' })
    await inc.getByRole('checkbox', { name: 'Risks' }).focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Space')
    await expect(inc.getByRole('checkbox', { name: 'Risks' })).toHaveAttribute('aria-checked', 'true')
    await expect(inc.getByRole('checkbox', { name: 'Appendix with raw data' })).toHaveAttribute('aria-checked', 'true')
    await box.getByRole('textbox', { name: 'Anything else to emphasize?' }).fill('Keep it short')

    const go = box.getByRole('button', { name: 'Continue' })
    const colors = await go.evaluate(inkColors)
    expect(colors.bg, `${theme} ${JSON.stringify(colors)}`).toBe(colors.actionBg)
    expect(colors.fg, `${theme} ${JSON.stringify(colors)}`).toBe(colors.onAction)

    await go.click()
    await expect.poll(() => persisted, { message: 'answers posted to the block', timeout: 10_000 }).not.toBeNull()
    expect(persisted.answers).toEqual({ aud: 'Executive team', inc: ['Risks', 'Appendix with raw data'], note: 'Keep it short' })
    // the answered state is the read-only summary of what was picked
    await expect(box.getByText('Answered questions')).toBeVisible()
    await expect(box.getByText('Executive team')).toBeVisible()
    expect(errors).toEqual([])
    await ctx.close()
  }
})

test('the artifact cards use the real deck thumbnail or the kind icon, and the Open action is the ink action', async ({ browser }) => {
  for (const theme of ['light', 'dark']) {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    const page = await ctx.newPage()
    await page.goto(`/#/chat/${ids.s1}`)
    const deck = page.locator('[data-artifact-card="deck"]').first()
    await deck.waitFor({ timeout: 15_000 })
    // the deck shows its first slide, rendered from the deck's own HTML
    await expect(deck.locator('[data-card-thumb] iframe')).toHaveCount(1)
    for (const kind of ['spreadsheet', 'document']) {
      const card = page.locator(`[data-artifact-card="${kind}"]`).first()
      // the server preview slot is there; the fixture server draws nothing (204), so the kind icon stands in and no image is faked
      await expect(card.locator('[data-card-thumb] [data-artifact-thumb]')).toHaveAttribute('data-thumb-state', 'fallback')
      await expect(card.locator('[data-card-thumb] img')).toHaveCount(0)
      await expect(card.locator('svg').first()).toBeVisible()
    }
    for (const kind of ['deck', 'spreadsheet', 'document']) {
      const colors = await page.locator(`[data-artifact-card="${kind}"] [data-card-primary]`).first().evaluate(inkColors)
      expect(colors.bg, `${kind} ${theme} ${JSON.stringify(colors)}`).toBe(colors.actionBg)
      expect(colors.fg, `${kind} ${theme} ${JSON.stringify(colors)}`).toBe(colors.onAction)
    }
    await ctx.close()
  }
})

test('blocks stay inside the column on a phone and have no serious or critical axe violation (both themes)', async ({ browser }) => {
  for (const variant of [{ theme: 'light', mobile: true }, { theme: 'dark', mobile: false }]) {
    const ctx = await newVariantContext(browser, variant)
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    await page.goto(`/#/chat/${ids.s1}`)
    await page.locator('[data-block="deck-questions"]').waitFor({ timeout: 15_000 })
    await page.locator('[data-artifact-card="deck"] iframe').first().waitFor({ timeout: 15_000 })
    await expect(page.locator(`[data-block="chart"] ${SURFACE}`).first()).toBeVisible({ timeout: 15_000 })
    const overflow = await page.evaluate(() =>
      [...document.querySelectorAll('[data-block], [data-artifact-card]')]
        .filter((e) => e.scrollWidth > e.clientWidth + 1)
        .map((e) => e.getAttribute('data-block') || e.getAttribute('data-artifact-card'))
    )
    expect(overflow, JSON.stringify(variant)).toEqual([])
    // axe on the chart drawn and in its table view
    for (const tab of ['Chart', 'Table']) {
      await page.locator('[data-block="chart"]').first().getByRole('tab', { name: tab }).click()
      const res = await new AxeBuilder({ page }).include('[data-block]').include('[data-artifact-card]').withTags(AXE_TAGS).analyze()
      const bad = res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id} (${v.nodes.length})`)
      expect(bad, `${variant.theme} ${tab}`).toEqual([])
    }
    expect(errors).toEqual([])
    await ctx.close()
  }
})

test('the deck thumbnail iframe is decorative to assistive technology', async ({ browser }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  try {
    const page = await ctx.newPage()
    await page.goto(`/#/chat/${ids.s1}`)
    const frame = page.locator('[data-artifact-card="deck"] [data-card-thumb] iframe').first()
    await frame.waitFor({ timeout: 15_000 })
    await expect(frame).toHaveAttribute('aria-hidden', 'true')
  } finally {
    await ctx.close()
  }
})

// ---- evidence: a screenshot of every type, light and dark, plain / highlight / labels / annotations -------------------------------------
// Only with CHART_EVIDENCE_DIR set (the screenshots are looked at by a person; nothing asserts pixels).
const EVIDENCE = process.env.CHART_EVIDENCE_DIR
const firstLabel = (spec) => {
  const d = spec.data
  if (d.series) return d.series[0].data[0].label
  if (d.items) return d.items.find((i) => i.parent)?.label ?? d.items[0].label
  if (d.nodes) return d.nodes[1].label
  if (d.bullets) return d.bullets[0].label
  if (d.points) return d.points.find((p) => p.label)?.label
  if (d.distributions) return d.distributions[0].name
  return undefined
}
function variantOf(type, kind) {
  const spec = structuredClone(FIXTURES[type])
  const f = (spec.format = { ...spec.format, title: `${type}: ${kind}` })
  const lab = firstLabel(spec)
  if (kind === 'highlight') {
    const d = spec.data
    if (d.series && d.series.length > 1 && !['heatmap', 'slope'].includes(type)) f.highlight = { series: [d.series.at(-1).name] }
    else if (d.series && type === 'slope') f.highlight = { series: [d.series[0].name] }
    else if (d.points && !d.points.some((p) => p.label)) f.highlight = { series: [d.points[0].group] }
    else if (lab !== undefined) f.highlight = { points: [{ label: lab }] }
  } else if (kind === 'labels') f.labels = { show: type === 'line' ? 'ends' : 'all' }
  else if (kind === 'annotations') {
    const cart = ['bar', 'line', 'area', 'combo', 'waterfall', 'histogram', 'scatter'].includes(type)
    if (cart) f.annotations = [{ kind: 'line', axis: 'y', value: 'mean', label: 'Mean' }, ...(spec.data.series ? [{ kind: 'note', at: { label: lab }, text: 'Note here' }] : [])]
  }
  return spec
}
test('evidence screenshots (only with CHART_EVIDENCE_DIR)', async ({ browser }) => {
  test.skip(!EVIDENCE, 'set CHART_EVIDENCE_DIR to write the screenshots')
  test.setTimeout(600_000)
  for (const theme of ['light', 'dark']) {
    for (const kind of ['plain', 'highlight', 'labels', 'annotations']) {
      const blocks = TYPES.map((t, i) => v2(kind === 'plain' ? { ...FIXTURES[t], format: { ...FIXTURES[t].format, title: `${t}: plain` } } : variantOf(t, kind), i))
      const { ctx, page } = await openBlocks(browser, { theme, mobile: false }, blocks, `[data-chart-type="${TYPES.at(-1)}"] ${SURFACE}`)
      const dir = path.join(EVIDENCE, theme, kind)
      mkdirSync(dir, { recursive: true })
      for (const t of TYPES) {
        const b = block(page, t)
        await b.scrollIntoViewIfNeeded()
        if (t !== 'kpi') await expect(surface(b)).toBeVisible()
        await page.waitForTimeout(450)
        await b.screenshot({ path: path.join(dir, `${t}.png`), animations: 'disabled' })
      }
      await ctx.close()
    }
  }
})
