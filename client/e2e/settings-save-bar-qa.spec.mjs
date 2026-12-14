import { mkdirSync } from 'node:fs'
import { test, expect } from '@playwright/test'
import { loadFixtures, contextOptions, FETCH_SHIM } from './lib.mjs'

const fx = loadFixtures()
const SHOTS = process.env.SAVE_BAR_SHOTS_DIR || ''

async function openApp(browser, baseURL, theme = 'light', catalogEntry = null, agentsEnabled = false) {
  const ctx = await browser.newContext({ ...contextOptions({ theme, locale: 'en-US' }), viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript((value) => localStorage.setItem('prism-theme', value), theme)
  await ctx.addInitScript(FETCH_SHIM)
  const page = await ctx.newPage()
  const catalogPuts = []
  const branding = JSON.parse(fx.routes['GET /api/branding'].body)
  branding.branding = { ...branding.branding, defaultTheme: theme }
  await page.route('**/api/me', (route) => route.fulfill({ json: { email: 'qa.admin@integration.invalid', isAdmin: true, isOwner: true } }))
  await page.route('**/api/branding', (route) => route.fulfill({ json: branding }))
  await page.route('**/api/admin/branding', (route) => route.fulfill({ json: { branding: { ...branding.branding, ...route.request().postDataJSON?.() } } }))
  await page.route('**/api/deck-templates', (route) => route.fulfill({ json: { templates: [] } }))
  await page.route('**/api/skills', (route) => route.fulfill({ json: { skills: [], isAdmin: true } }))
  await page.route('**/api/admins', (route) => route.fulfill({ json: { owner: 'qa.owner@example.invalid', admins: [] } }))
  await page.route('**/api/admins/candidates', (route) => route.fulfill({ json: { candidates: [] } }))
  await page.route('**/api/admin/agent-catalog', (route) => route.fulfill({ json: { entries: [] } }))
  await page.route('**/api/admin/mcp-catalog', (route) => route.fulfill({ json: { entries: catalogEntry ? [catalogEntry] : [], suggestions: [] } }))
  await page.route('**/api/admin/mcp-catalog/*', (route) => {
    const body = route.request().postDataJSON()
    if (route.request().method() === 'PUT') catalogPuts.push(body)
    return route.fulfill({ json: { entry: { ...catalogEntry, ...body } } })
  })
  if (agentsEnabled) {
    await page.route('**/api/agents/status', (route) => route.fulfill({ json: { enabled: true } }))
    await page.route('**/api/admin/agents/settings', (route) => route.fulfill({ json: {
      enabled: true,
      maxRunCostUsd: 1,
      approvalDays: 90,
      ranges: { maxRunCostUsd: [0.05, 50], approvalDays: [1, 365] },
    } }))
    await page.route('**/api/admin/agents', (route) => route.fulfill({ json: { agents: [] } }))
    await page.route('**/api/admin/agent-share-requests**', (route) => route.fulfill({ json: { requests: [] } }))
  }
  await page.goto(`${baseURL}/`)
  await expect(page.locator('#app-sidebar [data-testid="sidebar-account"]')).toBeVisible()
  return { ctx, page, catalogPuts }
}

async function openSettingsTab(page, tab) {
  await page.locator('#app-sidebar [data-user-menu-trigger]').click()
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: tab, exact: true }).click()
  return dialog
}

test('QA probe: unsubmitted A2A registration on Tools is guarded before Settings closes', async ({ browser, baseURL }) => {
  const { ctx, page } = await openApp(browser, baseURL)
  try {
    const dialog = await openSettingsTab(page, 'Tools')
    await dialog.getByLabel('Agent card URL').fill('https://agent.example.invalid/.well-known/agent-card.json')
    await dialog.getByRole('button', { name: 'Done' }).click()
    await expect(page.getByRole('alertdialog')).toBeVisible()
    await expect(dialog.getByLabel('Agent card URL')).toHaveValue('https://agent.example.invalid/.well-known/agent-card.json')
  } finally {
    await ctx.close()
  }
})

test('QA probe: an edited Skills draft asks before Escape closes its modal', async ({ browser, baseURL }) => {
  const { ctx, page } = await openApp(browser, baseURL)
  try {
    const settings = await openSettingsTab(page, 'Skills')
    await settings.getByRole('button', { name: 'Add', exact: true }).click()
    await settings.getByRole('button', { name: 'Write instructions' }).click()
    const editor = page.getByRole('dialog', { name: 'Write skill instructions' })
    await editor.getByLabel('Title').fill('QA draft')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('alertdialog')).toBeVisible()
    await expect(editor.getByLabel('Title')).toHaveValue('QA draft')
  } finally {
    await ctx.close()
  }
})

test('QA probe: an edited Agents setting asks before Settings closes', async ({ browser, baseURL }) => {
  const { ctx, page } = await openApp(browser, baseURL, 'light', null, true)
  try {
    const dialog = await openSettingsTab(page, 'Agents')
    const cost = dialog.getByLabel('Maximum cost per run (USD)')
    await cost.fill('2')
    await dialog.getByRole('button', { name: 'Done' }).click()
    await expect(page.getByRole('alertdialog')).toBeVisible()
    await expect(cost).toHaveValue('2')
  } finally {
    await ctx.close()
  }
})

test('QA probe: a pending administrator addition asks before switching tabs', async ({ browser, baseURL }) => {
  const { ctx, page } = await openApp(browser, baseURL)
  try {
    const dialog = await openSettingsTab(page, 'Administrators')
    const principal = dialog.getByLabel('Add an administrator')
    await principal.fill('qa.user@example.invalid')
    await dialog.getByRole('button', { name: 'Tools', exact: true }).click()
    await expect(page.getByRole('alertdialog')).toBeVisible()
    await expect(principal).toHaveValue('qa.user@example.invalid')
  } finally {
    await ctx.close()
  }
})

test('QA verification: MCP catalog footer Save persists the edited fields', async ({ browser, baseURL }) => {
  const entry = { connectionName: 'qa-mcp', displayName: 'Original label', comment: 'Original description', source: 'custom', hidden: false }
  const { ctx, page, catalogPuts } = await openApp(browser, baseURL, 'light', entry)
  try {
    const dialog = await openSettingsTab(page, 'Tools')
    await dialog.getByRole('button', { name: 'Edit', exact: true }).click()
    await dialog.getByPlaceholder('Qa Mcp').fill('Updated label')
    await dialog.getByPlaceholder('What it’s for — helps users (and search) find it').fill('Updated description')
    const bar = dialog.getByTestId('settings-unsaved-bar')
    await expect(bar).toBeVisible()
    await bar.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(bar).toHaveCount(0)
    expect(catalogPuts).toEqual([{ displayName: 'Updated label', description: 'Updated description', hidden: false }])
  } finally {
    await ctx.close()
  }
})

test('QA verification: the backdrop prompts before dropping a Branding draft', async ({ browser, baseURL }) => {
  const { ctx, page } = await openApp(browser, baseURL)
  try {
    const dialog = await openSettingsTab(page, 'Branding & UI')
    await dialog.getByLabel('App name').fill('Backdrop draft')
    await page.locator('.fixed.inset-0.z-modal > [aria-hidden="true"]').click({ position: { x: 5, y: 5 } })
    await expect(page.getByRole('alertdialog')).toBeVisible()
    await expect(dialog.getByLabel('App name')).toHaveValue('Backdrop draft')
  } finally {
    await ctx.close()
  }
})

for (const theme of ['light', 'dark']) {
  test(`QA visual: Branding preview title keeps descenders and ellipsizes (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page } = await openApp(browser, baseURL, theme)
    try {
      const dialog = await openSettingsTab(page, 'Branding & UI')
      const input = dialog.getByPlaceholder('Leave blank for dynamic time greeting')
      await input.fill('Pague Menos AI')
      const title = dialog.locator('div.text-title.max-w-64.truncate').first()
      await expect(title).toHaveText('Pague Menos AI')
      const normal = await title.evaluate((el) => {
        const style = getComputedStyle(el)
        return { lineHeight: parseFloat(style.lineHeight), fontSize: parseFloat(style.fontSize), overflow: style.textOverflow }
      })
      expect(normal.lineHeight / normal.fontSize).toBeGreaterThanOrEqual(1.2)
      await input.fill('Pague Menos Assistente Corporativo de Inteligência Artificial')
      const long = await title.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, overflow: getComputedStyle(el).textOverflow }))
      expect(long.overflow).toBe('ellipsis')
      expect(long.scrollWidth).toBeGreaterThan(long.clientWidth)
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true })
        await title.scrollIntoViewIfNeeded()
        await page.screenshot({ path: `${SHOTS}/branding-preview-title-${theme}.png` })
      }
    } finally {
      await ctx.close()
    }
  })
}

test('QA audit omission: an edited OAuth provider asks before Settings closes', async ({ browser, baseURL }) => {
  const { ctx, page } = await openApp(browser, baseURL)
  try {
    const provider = { id: 'qa', displayName: 'QA provider', authorizeUrl: 'https://login.example.invalid/auth', tokenUrl: 'https://login.example.invalid/token', clientId: 'qa-client', scopes: ['read'], hostPatterns: ['api.example.invalid'], clientSecretRef: null, clientAuth: 'post', redirectUri: 'https://prism.example.invalid/callback' }
    await page.route('**/api/admin/a2a-oauth-providers**', (route) => route.fulfill({ json: { providers: [provider], redirectConfigured: true } }))
    const dialog = await openSettingsTab(page, 'Tools')
    const card = dialog.locator('[data-a2a-providers]')
    await card.getByRole('button', { name: 'Edit', exact: true }).click()
    await card.getByLabel('Client secret (Unity Catalog)').fill('main.agents.qa_secret')
    await dialog.getByRole('button', { name: 'Done' }).click()
    await expect(page.getByRole('alertdialog')).toBeVisible({ timeout: 3000 })
  } finally {
    await ctx.close()
  }
})

test('QA audit omission: an inspected MCP publish draft asks before Settings closes', async ({ browser, baseURL }) => {
  test.setTimeout(30_000)
  const { ctx, page } = await openApp(browser, baseURL)
  try {
    await page.route('**/api/admin/mcp-catalog/inspect', (route) => route.fulfill({ json: { serviceName: 'qa-service', status: 'connected', comment: 'Original description', tools: [{ name: 'ping', description: 'health check' }] } }))
    const dialog = await openSettingsTab(page, 'Tools')
    const addSection = dialog.getByRole('heading', { name: 'Add an MCP Service' }).locator('xpath=..')
    await addSection.getByRole('textbox', { name: 'Add an MCP Service' }).fill('https://gateway.example.invalid/service')
    await addSection.getByRole('button', { name: 'Check', exact: true }).click()
    await addSection.getByLabel('Display name').fill('Unpublished custom service')
    await addSection.getByLabel('Description').fill('Unpublished description')
    await dialog.getByRole('button', { name: 'Done' }).click()
    await expect(page.getByRole('alertdialog')).toBeVisible({ timeout: 3000 })
  } finally {
    await ctx.close()
  }
})
