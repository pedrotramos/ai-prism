// Smart Routing client (v2-scope routing T5): the Auto entry of the picker, the "Auto → model · level" chip with the router cost,
// and the admin section of the Models tab. Mocked /api only (page.route + the SSE shim of lib.mjs); no live call.
// EVIDENCE_DIR, when set, saves the light and dark screenshots.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { AXE_TAGS, newVariantContext, SCREENS, clickSettings, loadFixtures } from './lib.mjs'

const base = JSON.parse(loadFixtures().routes['GET /api/models'].body)
const ROUTED = base.models[1]
const tiersOf = (ids) => Object.fromEntries(['complex', 'balanced', 'fast'].map((k, i) => [k, { id: ids[i].id, label: ids[i].label }]))
const ROUTING_ON = { available: true, tiers: tiersOf([base.models[0], base.models[1], base.models[2]]) }
const PORT = 'http://127.0.0.1:' + (process.env.E2E_PORT || 4173)
const shot = async (page, name) => {
  if (process.env.EVIDENCE_DIR) await page.setViewportSize({ width: 1280, height: 900 }) // the review size
  if (process.env.EVIDENCE_DIR) await page.screenshot({ path: `${process.env.EVIDENCE_DIR}/${name}.png` })
}

async function open(browser, { routing = ROUTING_ON, theme = 'dark', locale, mobile = false } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile, locale })
  const page = await ctx.newPage()
  await page.route('**/api/models', (r) => r.fulfill({ json: { ...base, routing } }))
  await page.addInitScript(() => {
    const prev = window.fetch
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (/\/api\/chat$/.test(url) && init?.body instanceof FormData) window.__payload = JSON.parse(init.body.get('payload'))
      return prev(input, init)
    }
  })
  return { ctx, page }
}
const BRAIN_PATH = 'M12 5a3 3 0 1 0-5.997.125'
async function expectBrain(scope) {
  const icon = scope.locator('svg[data-icon="brain"]').first()
  await expect(icon).toBeVisible()
  await expect(icon.locator('path').first()).toHaveAttribute('d', new RegExp('^' + BRAIN_PATH.replace(/[.]/g, '\\.')))
  await expect(scope.locator('[data-icon="sparkle"]')).toHaveCount(0)
}
const modelButton = (page) => page.locator('[data-composer]').getByRole('button', { name: /^Model:/ })
const openPicker = async (page) => {
  await SCREENS.welcome(page, PORT)
  await modelButton(page).click()
  return page.getByRole('dialog', { name: /model/i })
}

test('Auto is offered only when routing is available', async ({ browser }) => {
  const off = await open(browser, { routing: { available: false, tiers: { complex: null, balanced: null, fast: null } } })
  let panel = await openPicker(off.page)
  await expect(panel.locator('[data-model-item]').first()).toBeVisible()
  await expect(panel.locator('[data-model-item]', { hasText: /^Auto/ })).toHaveCount(0)
  await off.ctx.close()

  const on = await open(browser)
  panel = await openPicker(on.page)
  await expect(panel.locator('[data-model-item]', { hasText: /^Auto/ })).toHaveCount(1)
  await on.ctx.close()
})

test('a new chat starts on Auto; the effort control gives way to the router hint; an explicit pick brings the control back', async ({ browser }) => {
  const { ctx, page } = await open(browser)
  const panel = await openPicker(page)
  await expect(page.locator('[data-composer]').getByRole('button', { name: 'Model: Auto' })).toBeVisible()
  await expect(panel.locator('[data-model-item][aria-pressed="true"]')).toContainText('Auto')
  await expect(panel.getByTestId('effort-control')).toHaveCount(0)
  await expect(panel.getByTestId('effort-auto-hint')).toBeVisible()
  await panel.locator('[data-model-item]:not([data-auto-item])').first().click() // a pinned model, not the "More models" fold
  await modelButton(page).click()
  await expect(page.getByTestId('effort-auto-hint')).toHaveCount(0)
  await ctx.close()
})

test('deep-linking an existing chat keeps its stored model when routing is available', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const stored = base.models[2]
  const id = '25'
  const sessions = JSON.parse(loadFixtures().routes['GET /api/sessions'].body)
  sessions.sessions = sessions.sessions.map((s) => String(s.id) === id ? { ...s, model: stored.id } : s)
  await ctx.addInitScript(() => localStorage.setItem('prism-model', 'auto'))
  await page.route('**/api/sessions', (r) => r.fulfill({ json: sessions }))
  await page.goto(`${baseURL}/#/chat/${id}`)
  await expect(page.locator('textarea').first()).toBeVisible()
  await expect(page.getByRole('button', { name: `Model: ${stored.label}` })).toBeVisible()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('prism-model'))).toBe(stored.id)
  await ctx.close()
})

test('picking Auto stores it and a turn sends model "auto" with no reasoning_effort', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const panel = await openPicker(page)
  await panel.locator('[data-model-item]:not([data-auto-item])').first().click()
  expect(await page.evaluate(() => localStorage.getItem('prism-model'))).not.toBe('auto')
  await modelButton(page).click()
  await page.getByRole('dialog', { name: /model/i }).locator('[data-auto-item]').click()
  expect(await page.evaluate(() => localStorage.getItem('prism-model'))).toBe('auto')
  await page.locator('textarea').first().fill('hello')
  await page.keyboard.press('Enter')
  await expect.poll(() => page.evaluate(() => !!window.__payload)).toBe(true)
  const payload = await page.evaluate(() => window.__payload)
  expect(payload.model).toBe('auto')
  expect('reasoning_effort' in payload).toBe(false)
  await ctx.close()
})

const ROUTE = { v: 1, mode: 'on', questions: 'r1', route: 'chat', applied: true, decision: { tier: 'balanced', model: ROUTED.id, reasoningEffort: 'high' }, router: { endpoint: 'databricks-openjev', status: 'ok', ms: 380 }, usage: { prompt_tokens: 180, completion_tokens: 12 } }
const thread = (assistant) => ({ messages: [{ id: '901', role: 'user', content: 'hello', model: null }, { id: '902', role: 'assistant', content: 'Hi there', prompt_tokens: 20, completion_tokens: 4, ...assistant }] })

test('an owner reopening a chat gets its routed chip from the stored message record', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const id = '25'
  const sessions = JSON.parse(loadFixtures().routes['GET /api/sessions'].body)
  await page.route('**/api/sessions', (r) => r.fulfill({ json: sessions }))
  await page.route(`**/api/sessions/${id}/messages`, (r) => r.fulfill({ json: thread({ model: ROUTED.id, model_route: ROUTE }) }))
  let receivedRecord
  page.on('response', async (r) => {
    if (new URL(r.url()).pathname === `/api/sessions/${id}/messages`) {
      receivedRecord = (await r.json()).messages?.at(-1)?.model_route
    }
  })
  await page.goto(`${baseURL}/#/chat/${id}`)
  await expect.poll(() => receivedRecord?.applied).toBe(true)
  await expect(page.getByTestId('route-chip')).toHaveText(`Auto → ${ROUTED.label} · High`)
  await expect(page.getByTestId('route-cost')).toBeVisible()
  await ctx.close()
})

async function runTurn(page, assistant) {
  await page.route('**/api/sessions/900/messages', (r) => r.fulfill({ json: thread(assistant) }))
  await SCREENS.welcome(page, PORT)
  await page.locator('textarea').first().fill('hello')
  await page.keyboard.press('Enter')
  await expect.poll(() => page.evaluate(() => !!window.__sse)).toBe(true)
  await page.evaluate((m) => {
    window.__sse.push({ type: 'meta', sessionId: 900, isNew: true })
    window.__sse.push({ type: 'model_route', model: m, tier: 'balanced', reasoning: 'high' })
    window.__sse.push({ type: 'token', value: 'Hi there' })
    window.__sse.end()
  }, ROUTED.id)
}

test('the answer chip reads "Auto → model · level" with the router cost; a viewer without model_route sees the plain chip', async ({ browser }) => {
  const { ctx, page } = await open(browser)
  await runTurn(page, { model: ROUTED.id, model_route: ROUTE })
  const chip = page.getByTestId('route-chip')
  await expect(chip).toHaveText(`Auto → ${ROUTED.label} · High`)
  await expectBrain(chip)
  await expect(page.getByTestId('route-cost')).toBeVisible()
  await expect(page.getByTestId('route-cost')).toHaveAttribute('title', /OpenJev/)
  await page.waitForTimeout(450) // the message fades in
  await page.locator('[data-testid="route-chip"]').scrollIntoViewIfNeeded()
  await shot(page, 'chip-dark')
  await ctx.close()

  const viewer = await open(browser)
  await runTurn(viewer.page, { model: ROUTED.id, model_route: null })
  await expect(viewer.page.getByText('Hi there').first()).toBeVisible()
  await expect(viewer.page.getByTestId('route-chip')).toHaveCount(0)
  await expect(viewer.page.getByTestId('model-chip').first()).toContainText(ROUTED.label) // the plain model chip
  await viewer.ctx.close()
})

test('the chip drops the effort segment when the router sent none / no effort (never a raw key), and a shadow record stays the plain chip', async ({ browser }) => {
  const a = await open(browser, { theme: 'light' })
  await runTurn(a.page, { model: ROUTED.id, model_route: { ...ROUTE, decision: { ...ROUTE.decision, reasoningEffort: null } } })
  await expect(a.page.getByTestId('route-chip')).toHaveText(`Auto → ${ROUTED.label}`)
  await a.page.waitForTimeout(450)
  await shot(a.page, 'chip-light')
  await a.ctx.close()
  const n = await open(browser, { theme: 'light' })
  await runTurn(n.page, { model: ROUTED.id, model_route: { ...ROUTE, decision: { ...ROUTE.decision, reasoningEffort: 'none' } } })
  await expect(n.page.getByTestId('route-chip')).toHaveText(`Auto → ${ROUTED.label}`)
  await expect(n.page.getByTestId('route-chip')).not.toContainText('modelPicker.')
  await n.ctx.close()
  const b = await open(browser)
  await runTurn(b.page, { model: ROUTED.id, model_route: { ...ROUTE, mode: 'shadow', applied: false } })
  await expect(b.page.getByText('Hi there').first()).toBeVisible()
  await expect(b.page.getByTestId('route-chip')).toHaveCount(0)
  await b.ctx.close()
})

test('the picker and the chip are translated (pt, es)', async ({ browser }) => {
  for (const [locale, auto, hint] of [['pt-BR', 'Automático', 'nível de raciocínio'], ['es-ES', 'Automático', 'nivel de razonamiento']]) {
    const { ctx, page } = await open(browser, { locale })
    await SCREENS.welcome(page, PORT)
    await page.locator('[data-composer]').getByRole('button', { name: /^Modelo?:/ }).click()
    const panel = page.getByRole('dialog')
    await expect(panel.locator('[data-model-item]', { hasText: auto }).first()).toBeVisible()
    await expect(panel.getByTestId('effort-auto-hint')).toContainText(hint)
    await ctx.close()
  }
})

// ---- the admin section of the Models tab ----
const EP = (id, displayName, extra = {}) => ({ id, displayName, blurb: '', provider: 'Anthropic', modality: 'chat', enabled: true, sortOrder: 0, priceIn: 1, priceOut: 2, inferredPriceIn: null, inferredPriceOut: null, curated: true, discovered: true, removed: false, ...extra })
const ENDPOINTS = [EP('m-big', 'Big Model'), EP('m-bal', 'Balanced Model'), EP('m-fast', 'Fast Model'), EP('m-img', 'Pixel', { modality: 'image' }), EP('m-off', 'Disabled Model', { enabled: false })]

async function adminSetup(browser, { policy, putStatus = 200, putBody = { ok: true }, theme = 'dark' } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  const page = await ctx.newPage()
  const puts = []
  let current = policy || { mode: 'shadow', effectiveMode: 'shadow', tiers: { complex: null, balanced: null, fast: null }, tierStatus: { complex: 'unset', balanced: 'unset', fast: 'unset' } }
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: 'admin@example.com', isAdmin: true, isOwner: true } }))
  await page.route('**/api/admin/model-endpoints', (r) => r.fulfill({ json: { endpoints: ENDPOINTS, recommended: [] } }))
  await page.route('**/api/admin/mcp-catalog', (r) => r.fulfill({ json: { entries: [], services: [] } }))
  await page.route('**/api/admin/model-routing', (r) => {
    if (r.request().method() === 'PUT') {
      puts.push(r.request().postDataJSON())
      return r.fulfill({ status: putStatus, json: putBody })
    }
    return r.fulfill({ json: current })
  })
  await SCREENS.welcome(page, PORT)
  await clickSettings(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Models (LLM)', exact: true }).click()
  const section = dialog.getByRole('region', { name: 'Smart routing' })
  await section.scrollIntoViewIfNeeded()
  return { ctx, page, dialog, section, puts, setPolicy: (p) => (current = p) }
}

test('admin: mode off / shadow / on with a beta badge on "on", 3 selects of enabled chat models, and a PUT', async ({ browser }) => {
  const { ctx, page, section, puts } = await adminSetup(browser)
  const modes = section.getByRole('radiogroup', { name: 'Mode' })
  await expect(modes.getByRole('radio')).toHaveCount(3)
  await expect(modes.getByRole('radio', { name: /Shadow/ })).toBeChecked()
  await expect(modes.locator('label', { hasText: /^On/ })).toContainText('Beta')
  for (const tier of ['Complex', 'Balanced', 'Fast']) {
    const sel = section.getByLabel(tier, { exact: true })
    await expect(sel.locator('option')).toHaveText(['Choose a model', 'Big Model', 'Balanced Model', 'Fast Model'])
  }
  await section.getByLabel('Complex', { exact: true }).selectOption('m-big')
  await section.getByLabel('Balanced', { exact: true }).selectOption('m-bal')
  await section.getByLabel('Fast', { exact: true }).selectOption('m-fast')
  await modes.getByRole('radio', { name: /^On/ }).check()
  await shot(page, 'admin-dark')
  await section.getByRole('button', { name: 'Save routing' }).click()
  await expect.poll(() => puts.length).toBe(1)
  expect(puts[0]).toEqual({ mode: 'on', tiers: { complex: 'm-big', balanced: 'm-bal', fast: 'm-fast' } })
  await expect(section.getByRole('status')).toContainText('Saved')
  await ctx.close()
})

test('admin: "on" with a tier missing is held back before any request; tierStatus warnings are shown', async ({ browser }) => {
  const { ctx, section, puts } = await adminSetup(browser, {
    policy: { mode: 'shadow', effectiveMode: 'shadow', tiers: { complex: 'm-big', balanced: 'm-gone', fast: 'm-fast' }, tierStatus: { complex: 'ok', balanced: 'disabled', fast: 'no_vision' } },
  })
  await expect(section.getByText('This model is no longer enabled')).toBeVisible()
  await expect(section.getByText('Does not accept images')).toBeVisible()
  await section.getByLabel('Balanced', { exact: true }).selectOption('') // a tier left empty
  await section.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: /^On/ }).check()
  await section.getByRole('button', { name: 'Save routing' }).click()
  await expect(section.getByRole('alert')).toContainText('all three')
  expect(puts).toHaveLength(0)
  await ctx.close()
})

test('admin: a 503 catalog_unavailable says nothing was saved, in plain words', async ({ browser }) => {
  const { ctx, section, puts } = await adminSetup(browser, { putStatus: 503, putBody: { error: 'catalog_unavailable', code: 'catalog_unavailable' } })
  await section.getByLabel('Balanced', { exact: true }).selectOption('m-bal')
  await section.getByRole('button', { name: 'Save routing' }).click()
  await expect.poll(() => puts.length).toBe(1)
  await expect(section.getByRole('alert')).toContainText('could not be read')
  await expect(section.getByRole('alert')).toContainText('nothing was saved')
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`admin and picker: no axe violations, ${theme}`, async ({ browser }) => {
    const { ctx, page, section } = await adminSetup(browser, {
      theme,
      policy: { mode: 'on', effectiveMode: 'on', tiers: { complex: 'm-big', balanced: 'm-bal', fast: 'm-fast' }, tierStatus: { complex: 'ok', balanced: 'ok', fast: 'ok' } },
    })
    await expect(section.getByLabel('Complex', { exact: true })).toHaveValue('m-big')
    await shot(page, `admin-${theme}`)
    const res = await new AxeBuilder({ page }).withTags(AXE_TAGS).include('section[role="region"]').analyze()
    expect(res.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' | ')}`)).toEqual([])
    await ctx.close()

    const p = await open(browser, { theme })
    await openPicker(p.page)
    await p.page.waitForTimeout(450) // the panel fades in (250 ms): axe must see the final paint
    await shot(p.page, `picker-${theme}`)
    const r2 = await new AxeBuilder({ page: p.page }).withTags(AXE_TAGS).include('[role="dialog"]').analyze()
    expect(r2.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' | ')}`)).toEqual([])
    await p.ctx.close()
  })
}

for (const theme of ['light', 'dark']) {
  test(`picker: the Auto trigger and entry wear the brain glyph (${theme})`, async ({ browser }) => {
    const { ctx, page } = await open(browser, { theme })
    const panel = await openPicker(page)
    // the glyph itself, not just "some icon": the brain's identity and its first path, and never the sparkle
    for (const scope of [modelButton(page), panel.locator('[data-auto-item]')]) {
      await expectBrain(scope)
    }
    await expect(panel.locator('[data-icon="sparkle"]')).toHaveCount(0)
    await expect(modelButton(page).locator('[data-icon="sparkle"]')).toHaveCount(0)
    await expect(panel.locator('[data-auto-item]')).toBeVisible() // painted before the screenshot
    await shot(page, `picker-open-${theme}`)
    await ctx.close()
  })
}

// default = Auto while routing is on (the "Padrão" badge moves off the first model); routing off keeps today's default
const badge = (panel) => panel.locator('[data-model-item]', { has: panel.page().locator('text=/^Default$/') })
for (const theme of ['light', 'dark']) {
  test(`routing on: the Default badge is on Auto and nowhere else; a new chat uses Auto (${theme})`, async ({ browser }) => {
    const { ctx, page } = await open(browser, { theme })
    const panel = await openPicker(page)
    await expect(panel.getByText('Default', { exact: true })).toHaveCount(1)
    await expect(panel.locator('[data-auto-item]').getByText('Default', { exact: true })).toHaveCount(1)
    await expect(panel.locator('[data-model-item]:not([data-auto-item])').getByText('Default', { exact: true })).toHaveCount(0)
    await expect(page.locator('[data-composer]').getByRole('button', { name: 'Model: Auto' })).toBeVisible()
    await expect(panel.locator('[data-auto-item]')).toBeVisible()
    await shot(page, `picker-default-${theme}`)
    await ctx.close()
  })
}

test('routing off: the badge stays on the first catalog model, no Auto entry', async ({ browser }) => {
  const { ctx, page } = await open(browser, { routing: { available: false, tiers: { complex: null, balanced: null, fast: null } } })
  const panel = await openPicker(page)
  await expect(panel.getByText('Default', { exact: true })).toHaveCount(1)
  await expect(panel.locator('[data-model-item]').first()).toContainText('Default')
  await expect(panel.locator('[data-auto-item]')).toHaveCount(0)
  await ctx.close()
})

test('an explicit user preference keeps its model for a new chat even with routing on', async ({ browser }) => {
  const { ctx, page } = await open(browser)
  await ctx.addInitScript((id) => localStorage.setItem('prism-model-pref', id), base.models[2].id)
  await openPicker(page)
  await expect(page.locator('[data-composer]').getByRole('button', { name: `Model: ${base.models[2].label}` })).toBeVisible()
  await ctx.close()
})
