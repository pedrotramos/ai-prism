// The admin card "OAuth connection" (D60, runner-t7): the header is always there and says the feature needs an OAuth integration, the
// checkboxes of an unsupported feature are disabled with the reason, Verify makes one call, and the status line follows the answer.
// With OAUTH_SHOTS=<dir> the spec also writes light and dark screenshots of the card and of the menu notices (for the visual check).
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { AXE_TAGS } from './lib.mjs'
import { loadFixtures, newVariantContext, clickSettings } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const SHOTS = process.env.OAUTH_SHOTS || ''
const admin = (over = {}) => ({ ...JSON.parse(fx.routes['GET /api/admin/oauth-connection'].body), ...over })

async function open(browser, theme, adminBody, { supported, lang = 'en' } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  if (lang !== 'en') await ctx.addInitScript((l) => localStorage.setItem('prism-ui-lang', l), lang)
  const page = await ctx.newPage()
  await page.addInitScript(() => { globalThis.__AI_PRISM_OAUTH_UI__ = true }) // D67: the UI is off by default in 2.0.0
  const puts = []
  const verifies = []
  const body = supported ? { ...adminBody, supported } : adminBody
  await page.route('**/api/admin/oauth-connection', (r) => {
    if (r.request().method() === 'PUT') {
      puts.push(r.request().postDataJSON())
      return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
  await page.route('**/api/admin/oauth-connection/verify', (r) => {
    verifies.push(1)
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, code: 'invalid_client' }) })
  })
  await page.route('**/api/admins', (r) => r.fulfill({ json: { owner: 'owner@example.com', admins: [] } }))
  await page.route('**/api/admins/candidates', (r) => r.fulfill({ json: { candidates: [] } }))
  await page.goto(`/#/chat/${ids.s1}`)
  if (lang === 'en') await clickSettings(page)
  else {
    await page.locator('#app-sidebar [data-user-menu-trigger]').click()
    await page.getByRole('menuitem', { name: 'Configurações', exact: true }).click()
  }
  const dialog = page.getByRole('dialog', { name: lang === 'en' ? 'Settings' : 'Configurações' })
  await dialog.getByRole('button', { name: lang === 'en' ? 'Administrators' : 'Administradores', exact: true }).click()
  return { ctx, page, dialog, puts, verifies, card: dialog.getByTestId('oauth-connection-card') }
}
const shot = async (locator, name) => {
  if (SHOTS) await locator.screenshot({ path: `${SHOTS}/${name}.png` })
}

for (const theme of ['light', 'dark']) {
  test(`shipped state (${theme}): header and disabled checkboxes with the reason; the switch is the only live control`, async ({ browser }) => {
    const { ctx, card } = await open(browser, theme, admin())
    await expect(card).toBeVisible()
    await card.scrollIntoViewIfNeeded()
    await expect(card.getByTestId('oauth-connection-header')).toContainText('requires an OAuth integration')
    await expect(card.getByTestId('oauth-connection-header')).toContainText('/api/oauth-connection/callback')
    await expect(card.getByTestId('oauth-connection-header')).toContainText('offline_access')
    // sched-g-t6: the card is back for offline schedules only; the budget row is not offered
    await expect(card.getByTestId('oauth-feature-offlineSchedules')).toBeDisabled()
    await expect(card.getByTestId('oauth-feature-offlineSchedules')).not.toBeChecked()
    await expect(card.getByTestId('oauth-feature-budgetUsage')).toHaveCount(0)
    await expect(card.getByText('Not available in this version yet.')).toHaveCount(1)
    await expect(card.getByTestId('oauth-connection-status')).toHaveAttribute('data-status', 'disabled')
    await expect(card.getByTestId('oauth-connection-status')).toContainText('Off.')
    await shot(card, `admin-card-${theme}-shipped`)
    await ctx.close()
  })
}

test('the switch saves the whole setting; an unsupported feature can never be sent on', async ({ browser }) => {
  const { ctx, card, puts } = await open(browser, 'light', admin())
  await card.getByRole('switch', { name: 'Enable OAuth connection' }).click()
  await expect.poll(() => puts.length).toBe(1)
  expect(puts[0]).toEqual({ enabled: true, features: { offlineSchedules: false, budgetUsage: false } })
  await ctx.close()
})

test('a supported feature can be chosen and is saved with the switch state', async ({ browser }) => {
  const body = admin({ settings: { enabled: true, features: { offlineSchedules: false, budgetUsage: false } }, org: 'ready', orgCode: 'unverified' })
  const { ctx, card, puts } = await open(browser, 'light', body, { supported: { offlineSchedules: true, budgetUsage: false } })
  await expect(card.getByTestId('oauth-feature-offlineSchedules')).toBeEnabled()
  await expect(card.getByTestId('oauth-feature-budgetUsage')).toHaveCount(0)
  await card.getByTestId('oauth-feature-offlineSchedules').click()
  await expect.poll(() => puts.length).toBe(1)
  expect(puts[0]).toEqual({ enabled: true, features: { offlineSchedules: true, budgetUsage: false } })
  await expect(card.getByTestId('oauth-connection-status')).toHaveAttribute('data-status', 'unverified')
  await ctx.close()
})

test('Verify makes one call and shows its fixed code', async ({ browser }) => {
  const body = admin({ settings: { enabled: true, features: { offlineSchedules: false, budgetUsage: false } }, org: 'ready', orgCode: 'unverified' })
  const { ctx, card, verifies } = await open(browser, 'light', body)
  await card.getByTestId('oauth-verify').click()
  await expect(card.getByRole('status').filter({ hasText: 'invalid_client' })).toBeVisible()
  expect(verifies).toHaveLength(1)
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`status lines (${theme}): not configured names what is missing; unreachable shows the code`, async ({ browser }) => {
    const nc = admin({ settings: { enabled: true, features: { offlineSchedules: false, budgetUsage: false } }, org: 'not_configured', orgCode: 'missing_client_secret', config: { clientId: false, clientSecret: false, tokenKeys: false } })
    const a = await open(browser, theme, nc)
    await expect(a.card.getByTestId('oauth-connection-status')).toHaveAttribute('data-status', 'not_configured')
    // zero-ops (design 15.15): the integration is public and the keys are app-owned, so only the client ID can be missing
    await expect(a.card.getByTestId('oauth-connection-status')).toContainText('the client ID is missing')
    await expect(a.card.getByTestId('oauth-connection-status')).not.toContainText(/secret|encryption key/i)
    await shot(a.card, `admin-card-${theme}-not-configured`)
    await a.ctx.close()
    const un = admin({ settings: { enabled: true, features: { offlineSchedules: false, budgetUsage: false } }, org: 'unreachable', orgCode: 'http_5xx', health: { lastOkAt: null, lastErrorAt: Date.UTC(2026, 11, 6, 12, 0, 0), lastErrorCode: 'http_5xx' } })
    const b = await open(browser, theme, un)
    await expect(b.card.getByTestId('oauth-connection-status')).toContainText('http_5xx')
    await shot(b.card, `admin-card-${theme}-unreachable`)
    await b.ctx.close()
  })
}

test('zero-ops card: the public integration, the key ring and the audit link; nothing to rotate', async ({ browser }) => {
  const keyRing = { primary: 'k2', createdAt: Date.UTC(2026, 11, 1), nextRotationAt: Date.UTC(2027, 2, 1), lastResult: 'ok' }
  const body = admin({ settings: { enabled: true, features: { offlineSchedules: true, budgetUsage: false } }, org: 'ready', orgCode: 'unverified', schedules: { clientId: 'cid-abc', ucSecrets: true, keyRing } })
  const { ctx, card } = await open(browser, 'light', body, { supported: { offlineSchedules: true, budgetUsage: false } })
  await expect(card.getByTestId('oauth-integration')).toContainText('cid-abc')
  await expect(card.getByTestId('oauth-integration')).toContainText(/public/i)
  await expect(card.getByTestId('oauth-key-ring')).toContainText('k2')
  await expect(card.getByTestId('oauth-audit-link')).toHaveAttribute('href', /schedules/)
  await expect(card.getByTestId('oauth-uc-secrets-unavailable')).toHaveCount(0)
  await expect(card).not.toContainText(/client secret|rotate the secret/i)
  await ctx.close()
})

test('"Rotacionar chave agora": a confirm step, then ONE POST, and the card shows the new primary; a failure says so', async ({ browser }) => {
  const keyRing = { primary: 'k2', createdAt: Date.UTC(2026, 11, 1), nextRotationAt: Date.UTC(2027, 2, 1), lastResult: 'ok' }
  const body = admin({ settings: { enabled: true, features: { offlineSchedules: true, budgetUsage: false } }, org: 'ready', orgCode: 'unverified', schedules: { clientId: 'cid-abc', ucSecrets: true, keyRing } })
  const posts = []
  let fail = false
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  await page.addInitScript(() => { globalThis.__AI_PRISM_OAUTH_UI__ = true })
  await page.route('**/api/admin/oauth-connection', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...body, supported: { offlineSchedules: true, budgetUsage: false } }) }))
  await page.route('**/api/admin/schedules/rotate-key', (r) => {
    posts.push(r.request().method())
    if (fail) return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'rotation_failed', code: 'uc_unavailable' }) })
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ primary: 'k3', createdAt: Date.UTC(2026, 11, 16) }) })
  })
  await page.route('**/api/admins', (r) => r.fulfill({ json: { owner: 'owner@example.com', admins: [] } }))
  await page.route('**/api/admins/candidates', (r) => r.fulfill({ json: { candidates: [] } }))
  await page.goto(`/#/chat/${ids.s1}`)
  await clickSettings(page)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Administrators', exact: true }).click()
  const card = dialog.getByTestId('oauth-connection-card')
  await card.getByTestId('oauth-rotate-key').click()
  expect(posts).toHaveLength(0) // a click alone never rotates
  await card.getByTestId('oauth-rotate-cancel').click()
  expect(posts).toHaveLength(0)
  await card.getByTestId('oauth-rotate-key').click()
  await card.getByTestId('oauth-rotate-confirm').click()
  await expect(card.getByTestId('oauth-key-ring')).toContainText('k3')
  expect(posts).toEqual(['POST'])
  fail = true
  await card.getByTestId('oauth-rotate-key').click()
  await card.getByTestId('oauth-rotate-confirm').click()
  await expect(card.getByTestId('oauth-rotate-result')).toContainText('uc_unavailable')
  expect(posts).toHaveLength(2)
  await ctx.close()
})

test('D-7: without UC secrets the card says schedules are disabled and why', async ({ browser }) => {
  const body = admin({ settings: { enabled: true, features: { offlineSchedules: true, budgetUsage: false } }, org: 'ready', orgCode: 'unverified', schedules: { clientId: 'cid-abc', ucSecrets: false } })
  const { ctx, card } = await open(browser, 'light', body, { supported: { offlineSchedules: true, budgetUsage: false } })
  await expect(card.getByTestId('oauth-uc-secrets-unavailable')).toContainText('UC secrets')
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`menu notices (${theme}): the shipped notice and the admin line`, async ({ browser }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    const page = await ctx.newPage()
    await page.addInitScript(() => { globalThis.__AI_PRISM_OAUTH_UI__ = true })
    const broken = { org: 'unreachable', orgCode: 'http_5xx', user: 'not_consented', features: { offline_schedules: { available: false, reason: 'unreachable' }, budget_usage: { available: false, reason: 'unreachable' } } }
    await page.route('**/api/oauth-connection', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(broken) }))
    await page.goto(`/#/chat/${ids.s1}`)
    await page.locator('#app-sidebar [data-user-menu-trigger]').click()
    const menu = page.getByRole('menu', { name: 'Account menu' }).first()
    await expect(page.getByTestId('oauth-admin-line')).toBeVisible()
    if (SHOTS) await menu.screenshot({ path: `${SHOTS}/menu-${theme}-broken-admin.png` })
    await ctx.close()
  })
}

for (const theme of ['light', 'dark']) {
  test(`menu in the shipped state (${theme}): no budget element and no admin line`, async ({ browser }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    const page = await ctx.newPage()
    await page.addInitScript(() => { globalThis.__AI_PRISM_OAUTH_UI__ = true })
    await page.goto(`/#/chat/${ids.s1}`)
    await page.locator('#app-sidebar [data-user-menu-trigger]').click()
    const menu = page.getByRole('menu', { name: 'Account menu' }).first()
    await expect(menu.getByRole('menuitem', { name: 'Settings' })).toBeVisible()
    await expect(page.getByTestId('oauth-budget-notice')).toHaveCount(0)
    await expect(page.getByTestId('oauth-admin-line')).toHaveCount(0)
    if (SHOTS) await menu.screenshot({ path: `${SHOTS}/menu-${theme}-shipped.png` })
    await ctx.close()
  })
}

// sched-k4 QA r1 fix 2: the card renders the keyStore block (backend, location, reason, and the meaning of the ring state with its action); en and pt, light and dark
const KS = (over = {}) => ({ backend: 'secret_scope', location: 'aiprism-ai-prism-schedule-keys', reason: 'privilege_model_1_0', draining: 0, warnings: [], unreadable: [], exposedPrincipals: [], ...over })
const CASES = [
  ['ok', { keyRingState: 'ok', keyStore: KS() }, ['aiprism-ai-prism-schedule-keys', 'privilege_model_1_0']],
  ['draining', { keyRingState: 'ok', keyStore: KS({ draining: 2 }) }, ['2']],
  ['exposed', { keyRingState: 'ok', keyStore: KS({ warnings: ['key_store_exposed'], exposedPrincipals: ['x@example.com', 'group:contractors'] }) }, ['x@example.com', 'group:contractors']],
  ['missing', { keyRingState: 'key_unavailable', keyStore: KS({ backend: 'uc', location: 'main.default', reason: null }) }, ['main.default']],
]
const cardBody = (schedules) => admin({ settings: { enabled: true, features: { offlineSchedules: true, budgetUsage: false } }, org: 'ready', orgCode: 'unverified', schedules: { clientId: 'cid-abc', ucSecrets: true, ...schedules } })
for (const [name, schedules, texts] of CASES) {
  test(`sched-k4: the card shows the key store (${name})`, async ({ browser }) => {
    const { ctx, card } = await open(browser, 'light', cardBody(schedules), { supported: { offlineSchedules: true, budgetUsage: false } })
    const box = card.getByTestId('oauth-key-store')
    await expect(box).toBeVisible()
    await expect(box).toHaveAttribute('data-state', name)
    for (const x of texts) await expect(box).toContainText(x)
    if (name !== 'ok') await expect(card.getByTestId('oauth-key-store-action')).toBeVisible()
    else await expect(card.getByTestId('oauth-key-store-action')).toHaveCount(0)
    await ctx.close()
  })
}
for (const theme of ['light', 'dark']) {
  test(`sched-k4: the key store block in pt, ${theme}`, async ({ browser }) => {
    for (const [name, schedules] of CASES) {
      const { ctx, card } = await open(browser, theme, cardBody(schedules), { supported: { offlineSchedules: true, budgetUsage: false }, lang: 'pt' })
      await expect(card.getByTestId('oauth-key-store')).toBeVisible()
      await expect(card.getByTestId('oauth-key-store')).toContainText('Armazenamento de chaves')
      await card.getByTestId('oauth-key-store').scrollIntoViewIfNeeded()
      await shot(card, `key-store-${name}-${theme}-pt`)
      await ctx.close()
    }
  })
}

// sched-k6: the reason depends on the backend, the exposed principals are listed, and the secret scope gets the quiet audit line
test('sched-k6 (1): privilege_model_1_0 on uc says schema, never secret scope; on a scope it says scope', async ({ browser }) => {
  const uc = await open(browser, 'light', cardBody({ keyRingState: 'ok', keyStore: KS({ backend: 'uc', location: 'main.ai_prism_keys', reason: 'privilege_model_1_0' }) }), { supported: { offlineSchedules: true, budgetUsage: false } })
  await expect(uc.card.getByTestId('oauth-key-store-reason')).toContainText('schema')
  await expect(uc.card.getByTestId('oauth-key-store-reason')).not.toContainText(/secret scope/i)
  await expect(uc.card.getByTestId('oauth-key-store-audit')).toHaveCount(0)
  await uc.ctx.close()
  const sc = await open(browser, 'light', cardBody({ keyRingState: 'ok', keyStore: KS() }), { supported: { offlineSchedules: true, budgetUsage: false } })
  await expect(sc.card.getByTestId('oauth-key-store-reason')).toContainText(/secret scope/i)
  await expect(sc.card.getByTestId('oauth-key-store-audit')).toContainText('workspace admins can read this scope')
  await expect(sc.card.getByTestId('oauth-key-store-audit').getByRole('link')).toHaveAttribute('href', /docs\/schedules\.md#audit/)
  await sc.ctx.close()
})

test('sched-k6 (2): the exposed principals are listed with the action', async ({ browser }) => {
  const body = cardBody({ keyRingState: 'ok', keyStore: KS({ warnings: ['key_store_exposed'], exposedPrincipals: ['x@example.com', 'group:contractors'] }) })
  const { ctx, card } = await open(browser, 'light', body, { supported: { offlineSchedules: true, budgetUsage: false } })
  const list = card.getByTestId('oauth-key-store-principals')
  await expect(list.getByRole('listitem')).toHaveText(['x@example.com', 'group:contractors'])
  await expect(card.getByTestId('oauth-key-store-action')).toContainText('remove')
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`sched-k6: exposed with principals, pt, ${theme} (axe, screenshot)`, async ({ browser }) => {
    const body = cardBody({ keyRingState: 'ok', keyStore: KS({ warnings: ['key_store_exposed'], exposedPrincipals: ['ana@example.com', 'group:contractors'] }) })
    const { ctx, page, card } = await open(browser, theme, body, { supported: { offlineSchedules: true, budgetUsage: false }, lang: 'pt' })
    await expect(card.getByTestId('oauth-key-store-principals')).toBeVisible()
    await expect(card.getByTestId('oauth-key-store-audit')).toBeVisible()
    await card.getByTestId('oauth-key-store').scrollIntoViewIfNeeded()
    // the card itself: another section of the Administrators tab shares a landmark name with a sibling (landmark-unique on `.p-4`, there before this change)
    const r = await new AxeBuilder({ page }).include('[data-testid=oauth-connection-card]').withTags(AXE_TAGS).analyze()
    expect(r.violations.map((v) => `${v.id} ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([])
    await shot(card, `key-store-exposed-principals-${theme}-pt`)
    await ctx.close()
    const u = await open(browser, theme, cardBody({ keyRingState: 'ok', keyStore: KS({ backend: 'uc', location: 'main.ai_prism_keys', reason: 'privilege_model_1_0' }) }), { supported: { offlineSchedules: true, budgetUsage: false }, lang: 'pt' })
    await shot(u.card, `key-store-uc-owned-schema-${theme}-pt`)
    await u.ctx.close()
  })
}
