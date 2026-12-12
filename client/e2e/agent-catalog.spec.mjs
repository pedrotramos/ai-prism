// The A2A catalog card of Settings → Agents (agents-t10): register an external agent, see what it runs as, check, turn on, remove.
// Every /api/admin/agent-catalog request is answered with page.route (no backend); the mock applies the same rules as the real routes.
//
// AC1 registering sends only the card URL, the strategy, a provider NAME and a display name: never a secret
// AC2 an app-credential agent names a Unity Catalog secret, shows the "Runs as the app" chip, the exact GRANT to run when the app cannot read it, and cannot be turned on until it can
// AC3 a ready agent is turned on, checked again and removed (with a confirmation)
// AC4 an error is shown through the catalogs by code, never the server's text
// AC5 axe is clean on the card, light and dark, desktop and phone
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync, readFileSync } from 'node:fs'
import { AXE_TAGS, VARIANTS, clickSettings, newVariantContext, variantName } from './lib.mjs'

const FX = JSON.parse(readFileSync(new URL('./fixtures/agents.json', import.meta.url), 'utf8'))
const SHOTS = process.env.A2A_SHOTS_DIR || ''

// A review screenshot (only when A2A_SHOTS_DIR is set): a tall desktop viewport shows the whole card, a phone scrolls the heading to the top
async function shoot(page, dialog, name, center = false) {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  if ((page.viewportSize()?.width ?? 1440) >= 768) await page.setViewportSize({ width: 1440, height: 1700 })
  if (center) await dialog.getByLabel('Statement to grant access').evaluate((h) => h.scrollIntoView({ block: 'center' }))
  else await dialog.getByRole('heading', { name: 'A2A agents' }).evaluate((h) => h.scrollIntoView({ block: 'start' }))
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

const GRANT = 'GRANT USE CATALOG ON CATALOG main TO `app-sp-1234`;\nGRANT USE SCHEMA, READ SECRET ON SCHEMA main.agents TO `app-sp-1234`;'
const entry = (over = {}) => ({
  id: 1, slug: 'eco-1', displayName: 'Support agent', description: 'Answers support questions.', cardUrl: 'https://agents.example.com/.well-known/agent-card.json',
  authStrategy: 'databricks-obo', providerId: null, configStatus: 'ok', configErrorCode: null, enabled: false, streaming: true,
  skills: [{ id: 'faq', name: 'FAQ', description: 'x' }], runsAs: 'invoker', secretRef: null, grant: null, createdAt: 1, updatedAt: 1, ...over,
})

function makeServer(entries = []) {
  const server = { entries, calls: [], bodies: [], refuse: null, nextId: 10 }
  return server
}

async function install(page, server) {
  const json = (route, body, status = 200) => route.fulfill({ status, json: body })
  await page.route('**/api/agents/status', (r) => json(r, { enabled: true }))
  await page.route(/\/api\/agents(\?.*)?$/, (r) => json(r, { agents: [], limits: { nameMax: 80, descriptionMax: 500, instructionsMax: 8000, promptMax: 4000, toolsMax: 12, agentsPerOwner: 10 } }))
  await page.route('**/api/agents/tool-options', (r) => json(r, FX.toolOptions))
  await page.route('**/api/admin/agents/settings', (r) => json(r, FX.settings))
  await page.route(/\/api\/admin\/agents(\?.*)?$/, (r) => json(r, { agents: [] }))
  await page.route('**/api/skills', (r) => json(r, { skills: [] }))
  await page.route('**/api/mcp/connections**', (r) => json(r, { connections: [] }))
  await page.route(/\/api\/admin\/agent-catalog(\/.*)?$/, async (r) => {
    const req = r.request()
    const method = req.method()
    const seg = new URL(req.url()).pathname.split('/').slice(4)
    server.calls.push(`${method} /${seg.join('/')}`)
    if (server.refuse) {
      const f = server.refuse
      server.refuse = null
      return json(r, { error: f.code, code: f.code, message: 'SECRET SERVER TEXT' }, f.status)
    }
    if (seg.length === 0 && method === 'GET') return json(r, { entries: server.entries })
    if (seg.length === 0 && method === 'POST') {
      const b = req.postDataJSON()
      server.bodies.push(b)
      const app = b.authStrategy === 'app-credential'
      const e = entry({ id: server.nextId++, displayName: b.displayName || 'New agent', authStrategy: b.authStrategy, providerId: b.providerId ?? null, runsAs: app ? 'app' : 'invoker', configStatus: app ? 'secret_forbidden' : 'ok', secretRef: app ? b.secretRef : null, grant: app ? GRANT : null })
      server.entries.unshift(e)
      return json(r, { entry: e }, 201)
    }
    const e = server.entries.find((x) => String(x.id) === seg[0])
    if (!e) return json(r, { error: 'not_found', code: 'not_found' }, 404)
    if (method === 'DELETE') return (server.entries.splice(server.entries.indexOf(e), 1), r.fulfill({ status: 204 }))
    if (seg[1] === 'enabled') return json(r, { entry: Object.assign(e, { enabled: req.postDataJSON().enabled }) })
    if (seg[1] === 'verify') return json(r, { entry: e })
    return json(r, { error: 'not_found', code: 'not_found' }, 404)
  })
}

async function open(browser, server, variant = { theme: 'dark', mobile: false }) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  await install(page, server)
  await page.goto('/#/agents')
  const phone = variant.mobile
  await clickSettings(page)
  const dialog = page.getByRole('dialog')
  if (phone) await dialog.getByRole('button', { name: 'Organization', exact: true }).click()
  await dialog.getByRole('button', { name: 'Tools', exact: true }).click()
  await expect(dialog.getByRole('heading', { name: 'A2A agents' })).toBeVisible()
  return { ctx, page, dialog }
}

test('AC1/AC2: registering an app-credential agent sends only the secret reference, shows the chip and the GRANT, and keeps it off', async ({ browser }) => {
  const server = makeServer([entry()])
  const { ctx, page, dialog } = await open(browser, server)
  const form = dialog.getByRole('form', { name: 'Register an agent' })
  await form.getByLabel('Agent card URL').fill('https://ext.example.com/.well-known/agent-card.json')
  await form.getByLabel('Display name (optional)').fill('CRM agent')
  await form.getByLabel('Who the call runs as').selectOption('app-credential')
  await form.getByLabel('Unity Catalog secret').fill('main.agents')
  await form.getByRole('button', { name: 'Register' }).click()
  await expect(form.getByText(/three names separated by dots/)).toBeVisible()
  expect(server.bodies).toEqual([])
  await form.getByLabel('Unity Catalog secret').fill('main.agents.crm_key')
  await form.getByRole('button', { name: 'Register' }).click()
  await expect(dialog.getByText('Registered. It stays off until you turn it on.')).toBeVisible()
  expect(server.bodies).toEqual([{ cardUrl: 'https://ext.example.com/.well-known/agent-card.json', authStrategy: 'app-credential', secretRef: 'main.agents.crm_key', displayName: 'CRM agent' }])
  const card = dialog.getByRole('article', { name: 'CRM agent' })
  await expect(card.getByText('Runs as the app')).toBeVisible()
  await expect(card.getByText('The app cannot read the secret').first()).toBeVisible()
  await expect(card.getByText('Secret: main.agents.crm_key')).toBeVisible()
  await expect(card.getByLabel('Statement to grant access')).toHaveText(GRANT)
  await expect(card.getByRole('switch', { name: 'Turn on CRM agent' })).toBeDisabled()
  await shoot(page, dialog, 'catalog-grant-dark-desktop', true)
  await ctx.close()
})

test('AC3: a ready agent is turned on, checked and removed after a confirmation', async ({ browser }) => {
  const server = makeServer([entry()])
  const { ctx, dialog } = await open(browser, server)
  const card = dialog.getByRole('article', { name: 'Support agent' })
  await expect(card.getByText('Runs as the person')).toBeVisible()
  await card.getByRole('switch', { name: 'Turn on Support agent' }).click()
  await expect(card.getByRole('switch', { name: 'Turn on Support agent' })).toBeChecked()
  await card.getByRole('button', { name: 'Check the card' }).click()
  await expect.poll(() => server.calls.includes('POST /1/verify')).toBe(true)
  await card.getByRole('button', { name: 'Remove' }).click()
  await expect(card.getByText('Remove this agent? People lose access at once.')).toBeVisible()
  expect(server.entries.length).toBe(1)
  await card.getByRole('button', { name: 'Remove' }).click()
  await expect(dialog.getByText('No A2A agent registered yet.')).toBeVisible()
  await ctx.close()
})

test('AC4: errors come from the catalogs by code, never the server text; the browser checks the form first', async ({ browser }) => {
  const server = makeServer([])
  const { ctx, dialog } = await open(browser, server)
  const form = dialog.getByRole('form', { name: 'Register an agent' })
  await form.getByRole('button', { name: 'Register' }).click()
  await expect(form.getByText('Enter the card address (https, up to 2,048 characters).')).toBeVisible()
  expect(server.calls.filter((c) => c.startsWith('POST')).length).toBe(0)
  await form.getByLabel('Agent card URL').fill('https://169.254.169.254/card')
  server.refuse = { status: 400, code: 'blocked_url' }
  await form.getByRole('button', { name: 'Register' }).click()
  await expect(form.getByText(/That address is not allowed/)).toBeVisible()
  await expect(dialog.getByText('SECRET SERVER TEXT')).toHaveCount(0)
  await ctx.close()
})

test('the card is there whether or not scheduled agents are on (it lives under Tools)', async ({ browser }) => {
  const server = makeServer([entry()])
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await install(page, server)
  await page.route('**/api/agents/status', (r) => r.fulfill({ status: 200, json: { enabled: false, reason: 'admin_off' } }))
  await page.goto('/#/chat')
  await clickSettings(page)
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('button', { name: 'Agents', exact: true })).toHaveCount(1) // the Studio share queue lives there (agents-t8)
  await dialog.getByRole('button', { name: 'Tools', exact: true }).click()
  await expect(dialog.getByRole('heading', { name: 'A2A agents' })).toBeVisible()
  await expect(dialog.getByRole('article', { name: 'Support agent' })).toBeVisible()
  await ctx.close()
})

for (const variant of VARIANTS) {
  test(`AC5: axe is clean on the A2A card (${variantName(variant)})`, async ({ browser }) => {
    const server = makeServer([entry(), entry({ id: 2, displayName: 'CRM agent', authStrategy: 'app-credential', providerId: 'crm-prod', runsAs: 'app', configStatus: 'secret_forbidden', secretRef: 'main.agents.crm_key', grant: GRANT })])
    const { ctx, page, dialog } = await open(browser, server, variant)
    await dialog.getByRole('heading', { name: 'A2A agents' }).scrollIntoViewIfNeeded()
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
    const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(r.violations.map((v) => `${v.id} ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([])
    await shoot(page, dialog, `catalog-${variantName(variant)}`)
    await shoot(page, dialog, `catalog-grant-${variantName(variant)}`, true)
    await ctx.close()
  })
}
