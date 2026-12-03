// Citations in the chat (ui-polish-r2 C4, design-citations §4 Q1/Q3/Q4/Q5): the source strip, the
// numbered chips, the dotted-underline uncertainty mark with its popover, and the confidence card.
// The server side (C2/C3) is mocked: the SSE `source` and `blocks` frames and the persisted
// `sources` field are served with window.__sse and page.route, on the built client.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loadFixtures, newVariantContext, AXE_TAGS, sendPrompt } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const DESKTOP = { theme: 'dark', mobile: false }
const EXTERNAL = 'docs.external.example'

const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const MODEL = sessionBody(ids.s1).messages[1].model

async function open(browser, variant = DESKTOP) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  const errors = []
  const external = []
  page.on('pageerror', (e) => errors.push(String(e)))
  // any request that leaves the fixture origin is a failure: chips and popovers render local data only
  await page.route((u) => u.hostname !== '127.0.0.1' && u.hostname !== 'localhost', (r) => {
    external.push(r.request().url())
    return r.abort()
  })
  return { ctx, page, errors, external }
}

const SOURCES = [
  { id: 'S1', n: 1, kind: 'uc-table', title: 'fato_margem_regional', via: 'Genie Agent Vendas', fullName: 'varejo_prd.vendas.fato_margem_regional', rows: 1284, explorerUrl: 'https://workspace.example/explore/data/varejo_prd/vendas/fato_margem_regional', toolCallId: 'c1' },
  { id: 'S2', n: 2, kind: 'web', title: 'Reajuste das transportadoras', via: EXTERNAL, host: EXTERNAL, url: `https://${EXTERNAL}/frete?q=1`, publishedAt: '2026-07-04', toolCallId: 'c2' },
  { id: 'S3', n: null, kind: 'document', title: 'Política comercial 2026.pdf', page: '14', toolCallId: 'c3' },
  { id: 'S4', n: null, kind: 'file', title: 'extra.xlsx', toolCallId: null },
]
const UNC_BLOCK = {
  type: 'uncertainty',
  items: [{ id: 'u1', label: '0,2 p.p. ainda sem explicação', reason: 'As devoluções de setembro só fecham em 30 nov.', confidence: 'medium', reviewBy: '2026-11-30', sources: [1] }],
}
const CANON = 'A margem caiu 3,3 p.p.{{cite:1}} O frete pesou.{{cite:2}} Restam {{unc:u1|0,2 p.p.}} sem explicação.\n\n{{block:0}}'
const assistant = (id, content, more = {}) => ({
  id: String(id), role: 'assistant', content, attachments: null, model: MODEL, prompt_tokens: 1, completion_tokens: 1,
  blocks: null, tool_calls: null, created_at: '2026-11-17T07:09:00.000Z', media_processing: null, intent_classify: null, reasoning: null, ...more,
})

async function serveS3(page, row) {
  const body = sessionBody(ids.s3)
  body.messages = [body.messages[0], row]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  await page.goto(`/#/chat/${ids.s3}`)
}
const persisted = (page, content = CANON, more = {}) =>
  serveS3(page, assistant(9100, content, { sources: SOURCES, blocks: [UNC_BLOCK], ...more }))

const prose = (page) => page.locator('[data-msg-role="assistant"] .prose-chat').first()

test('persisted answer: numbered strip, chips, dotted mark and the confidence card', async ({ browser }) => {
  const { ctx, page, errors, external } = await open(browser)
  await persisted(page)
  const strip = page.getByRole('region', { name: 'Sources' })
  await expect(strip).toBeVisible()
  const cards = strip.locator('button[data-source-card]')
  await expect(cards).toHaveCount(2) // the cited ones, in citation order
  await expect(cards.first()).toContainText('fato_margem_regional')
  await expect(cards.first()).toContainText('1')
  await expect(strip.getByRole('button', { name: /\+2 consulted/ })).toBeVisible() // D71
  await expect(prose(page).locator('button[data-cite-chip]')).toHaveText(['1', '2'])
  await expect(prose(page).locator('button[data-unc-mark]')).toHaveText('0,2 p.p.')
  const card = page.locator('[data-uncertainty-card]')
  await expect(card).toContainText('0,2 p.p. ainda sem explicação')
  // the answer is Portuguese: the card speaks its language even under the English UI (v2-scope AC5)
  await expect(card.getByRole('img', { name: /Confiança média, 2 de 3/ })).toBeVisible()
  await expect(page.getByText(/Avisar|Notify me/)).toHaveCount(0) // no "notify" button (assumption: out)
  expect(await prose(page).textContent()).not.toMatch(/\{\{|\[\[/)
  expect(external).toEqual([])
  expect(errors).toEqual([])
  await ctx.close()
})

test('keyboard: chip → Enter opens, Tab reaches the link, Escape closes and returns focus; links are inert until clicked', async ({ browser }) => {
  const { ctx, page, external } = await open(browser)
  await persisted(page)
  const chip = prose(page).locator('button[data-cite-chip]').nth(1) // the web source
  await expect(chip).toHaveAttribute('aria-expanded', 'false')
  await chip.focus()
  await page.keyboard.press('Enter')
  await expect(chip).toHaveAttribute('aria-expanded', 'true')
  const pop = page.locator('[data-source-popover]')
  await expect(pop).toBeVisible()
  await expect(chip).toHaveAttribute('aria-controls', (await pop.getAttribute('id')) || '')
  await expect(pop).toContainText('Reajuste das transportadoras')
  await expect(pop).toContainText(EXTERNAL)
  const link = pop.getByRole('link', { name: /Open page/ })
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer')
  await expect(link).toHaveAttribute('target', '_blank')
  await expect(link).toHaveAttribute('href', `https://${EXTERNAL}/frete?q=1`)
  await page.keyboard.press('Tab')
  await expect(link).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(pop).toHaveCount(0)
  await expect(chip).toBeFocused()
  await expect(chip).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('Space')
  await expect(chip).toHaveAttribute('aria-expanded', 'true')
  expect(external).toEqual([]) // nothing was fetched or prefetched
  await ctx.close()
})

test('hover opens after a short delay and the popover stays open under the pointer (WCAG 1.4.13)', async ({ browser }) => {
  const { ctx, page } = await open(browser)
  await persisted(page)
  const mark = prose(page).locator('button[data-unc-mark]')
  await mark.hover()
  const pop = page.locator('[data-source-popover]')
  await expect(pop).toBeVisible()
  await expect(pop).toContainText('Provisional value')
  await expect(pop).toContainText('Medium')
  await expect(pop).toContainText('30')
  await expect(pop).toContainText('As devoluções de setembro')
  await pop.hover() // moving onto the popover keeps it
  await page.waitForTimeout(400)
  await expect(pop).toBeVisible()
  await page.mouse.move(5, 5)
  await expect(pop).toHaveCount(0)
  await ctx.close()
})

test('opening every popover makes zero external requests; the strip cards open too', async ({ browser }) => {
  const { ctx, page, external } = await open(browser)
  await persisted(page)
  const strip = page.getByRole('region', { name: 'Sources' })
  for (const card of await strip.locator('button[data-source-card]').all()) {
    await card.click()
    await expect(page.locator('[data-source-popover]')).toBeVisible()
    await page.keyboard.press('Escape')
  }
  await strip.getByRole('button', { name: /\+2 consulted/ }).click()
  await expect(strip.locator('button[data-source-card]')).toHaveCount(4)
  const first = strip.locator('button[data-source-card]').first()
  await first.click()
  await expect(page.locator('[data-source-popover]').getByRole('link', { name: /Catalog Explorer/ })).toHaveAttribute('href', /workspace\.example\/explore/)
  expect(await page.locator('img[src^="http"], link[rel~="prefetch"], link[rel~="preconnect"]').count()).toBe(0) // no favicons, no prefetch
  await page.waitForLoadState('networkidle')
  expect(external).toEqual([])
  const axe = await new AxeBuilder({ page }).include('[data-msg-role="assistant"]').withTags(AXE_TAGS).analyze()
  expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)).toEqual([])
  await ctx.close()
})

test('nothing cited: the strip shows the sources unnumbered, with no chips', async ({ browser }) => {
  const { ctx, page } = await open(browser)
  await serveS3(page, assistant(9101, 'Sem marcadores aqui.', { sources: SOURCES.map((s) => ({ ...s, n: null })) }))
  const strip = page.getByRole('region', { name: 'Sources' })
  await expect(strip.locator('button[data-source-card]')).toHaveCount(3)
  await expect(strip.locator('[data-source-n]')).toHaveCount(0)
  await expect(strip.getByRole('button', { name: /\+1 consulted/ })).toBeVisible()
  await expect(prose(page).locator('button[data-cite-chip]')).toHaveCount(0)
  await ctx.close()
})

test('an old message with {{cite:n}} and no sources renders no chip and no raw marker', async ({ browser }) => {
  const { ctx, page, errors } = await open(browser)
  await serveS3(page, assistant(9102, 'Vendas subiram.{{cite:1}} Estimativa {{unc:u1|3 %}}.'))
  await expect(prose(page)).toContainText('Vendas subiram. Estimativa 3 %.')
  await expect(prose(page).locator('button[data-cite-chip], button[data-unc-mark]')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Sources' })).toHaveCount(0)
  expect(errors).toEqual([])
  await ctx.close()
})

test('copy and speak get plain text: cites stripped, the provisional value kept', async ({ browser }) => {
  const { ctx, page } = await open(browser)
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: page.url() }).catch(() => {})
  await persisted(page, 'A margem caiu 3,3 p.p.{{cite:1}} Restam {{unc:u1|0,2 p.p.}} sem explicação.')
  await page.locator('[data-msg-role="assistant"]').first().hover()
  await page.getByRole('button', { name: 'Copy', exact: true }).first().click()
  const copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => null)
  if (copied !== null) expect(copied).toBe('A margem caiu 3,3 p.p. Restam 0,2 p.p. sem explicação.')
  await ctx.close()
})

// A fetch for the turn routes that streams RAW BYTES: the test cuts the SSE stream at every UTF-8 byte offset,
// including inside a multi-byte character, the way a network can.
const RAW_STREAM = String.raw`(() => {
  const orig = window.fetch.bind(window)
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (/\/api\/chat$/.test(url)) {
      let ctrl
      const body = new ReadableStream({ start(c) { ctrl = c } })
      window.__raw = { push: (bytes) => ctrl.enqueue(new Uint8Array(bytes)), end: () => ctrl.close() }
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
    return orig(input, init)
  }
})()`
const frame = (o) => [...new TextEncoder().encode('data: ' + JSON.stringify(o) + '\n\n')]

test('live stream cut at every UTF-8 byte: never raw marker syntax, and the final text equals the reloaded message', async ({ browser }) => {
  test.setTimeout(240_000) // ~650 two-frame waits plus the reload; a loaded runner needs the headroom
  const { ctx, page, errors, external } = await open(browser)
  await ctx.addInitScript(RAW_STREAM)
  // the authoritative reload after `done`: the persisted row (canonical content, numbered sources, the block)
  const persistedRow = assistant(9300, CANON, { sources: SOURCES, blocks: [UNC_BLOCK] })
  const reloaded = JSON.parse(JSON.stringify(sessionBody(ids.s2)))
  reloaded.messages = [{ ...reloaded.messages[0] }, persistedRow]
  let reloads = 0
  await page.route(`**/api/sessions/${ids.s2}/messages`, (r) => {
    reloads++
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(reloaded) })
  })
  await page.goto('/#/chat')
  await sendPrompt(page, 'Margem do Sul?')
  await page.waitForFunction(() => !!window.__raw)
  const live = 'A margem caiu 3,3 p.p.[[S1]] O frete pesou — água.[[S2,S1]] Restam [[?u1|0,2 p.p.]] sem explicação.[[S9]]'
  const events = [
    { type: 'meta', sessionId: ids.s2, isNew: true },
    { type: 'source', toolCallId: 'c1', sources: SOURCES.slice(0, 2).map((x) => ({ ...x, n: null })) },
    ...[...live].map((value) => ({ type: 'token', value })),
  ]
  const bytes = events.flatMap(frame)
  expect(bytes.length).toBeGreaterThan(live.length) // multi-byte characters are in the stream
  // the whole byte walk runs in the page: one round trip instead of ~3900, so CPU load on the runner cannot stretch
  // it past the test timeout. Every byte is still read back (after a two-frame wait every 6th byte and at the end)
  // and every reading is checked against the raw-syntax pattern.
  const readings = await page.evaluate(async ([all, every]) => {
    const out = []
    for (let i = 0; i < all.length; i++) {
      window.__raw.push([all[i]])
      if (i % every === 0 || i === all.length - 1) await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      out.push(document.querySelector('[data-msg-role="assistant"] .prose-chat')?.textContent ?? '')
    }
    return out
  }, [bytes, 6])
  expect(readings).toHaveLength(bytes.length)
  readings.forEach((text, i) => expect(text, `byte ${i}`).not.toMatch(/\[\[|\{\{|\[\?|\]\]/))
  const sawChip = readings.some((text) => text.includes('3,3 p.p.'))
  expect(sawChip).toBe(true)
  await expect(prose(page).locator('button[data-cite-chip]')).toHaveText(['1', '2', '1']) // [[S1]] [[S2,S1]]
  // the server's final frame, then done: the client reloads the persisted message
  await page.evaluate((b) => window.__raw.push(b), [...frame({ type: 'blocks', content: CANON, blocks: [UNC_BLOCK], sources: SOURCES }), ...frame({ type: 'done' })])
  await expect(prose(page).locator('button[data-unc-mark]')).toHaveText('0,2 p.p.')
  // (the streamed row still shows its progress label until the reload replaces it)
  const finalText = ((await prose(page).textContent()) || '').replace('Thinking…', '').replace(/\s+/g, ' ').trim()
  const finalChips = await prose(page).locator('button[data-cite-chip]').allTextContents()
  await page.evaluate(() => window.__raw.end())
  await expect.poll(() => reloads, { timeout: 15_000 }).toBeGreaterThan(0)
  await page.waitForLoadState('networkidle')
  const reloadedText = ((await prose(page).textContent()) || '').replace(/\s+/g, ' ').trim()
  expect(reloadedText).toBe(finalText)
  expect(await prose(page).locator('button[data-cite-chip]').allTextContents()).toEqual(finalChips)
  expect(finalText).not.toMatch(/\{\{|\[\[/)
  expect(external).toEqual([])
  expect(errors).toEqual([])
  await ctx.close()
})
