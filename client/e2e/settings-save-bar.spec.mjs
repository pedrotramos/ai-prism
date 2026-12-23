// Settings: a tab with an explicit Save shows an always-visible unsaved-changes
// bar in the modal footer (no scrolling to find Save), and closing the modal
// (Done, X, Esc, scrim) or switching tabs with unsaved edits asks first:
// save, discard or keep editing. Also: the sidebar brand name never clips
// descenders ("Pague Menos AI") and still ends in an ellipsis when long.
import { test, expect } from '@playwright/test'
import { loadFixtures, contextOptions, FETCH_SHIM } from './lib.mjs'
import { mkdirSync } from 'node:fs'

const fx = loadFixtures()
const SHOTS = process.env.SAVE_BAR_SHOTS_DIR || ''
const SAVED = { version: 1, enabled: true, appName: 'Pague Menos AI' }

async function open(browser, baseURL, { theme = 'light', brandName = '' } = {}) {
  const ctx = await browser.newContext({ ...contextOptions({ theme, locale: 'en-US' }), viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript((th) => localStorage.setItem('prism-theme', th), theme)
  await ctx.addInitScript(FETCH_SHIM)
  const page = await ctx.newPage()
  const puts = []
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: 'qa.admin@integration.invalid', isAdmin: true, isOwner: true } }))
  const body = JSON.parse(fx.routes['GET /api/branding'].body)
  body.branding = { ...body.branding, defaultTheme: theme } // the Branding live preview applies the saved default theme
  if (brandName) body.branding = { ...body.branding, ...SAVED, appName: brandName }
  await page.route('**/api/branding', (r) => r.fulfill({ json: body }))
  await page.route('**/api/admin/branding', (r) => {
    if (r.request().method() === 'PUT') {
      puts.push(r.request().postDataJSON())
      return r.fulfill({ json: { branding: { ...body.branding, ...r.request().postDataJSON() } } })
    }
    return r.fulfill({ json: body })
  })
  await page.route('**/api/deck-templates', (r) => r.fulfill({ json: { templates: [] } }))
  await page.route('**/api/skills', (r) => r.fulfill({ json: { skills: [], isAdmin: true } }))
  await page.goto(`${baseURL}/`)
  await expect(page.locator('#app-sidebar [data-testid="sidebar-account"]')).toBeVisible()
  return { ctx, page, puts }
}

async function openSettingsTab(page, tabName) {
  await page.locator('#app-sidebar [data-user-menu-trigger]').click()
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: tabName }).click()
  return dialog
}

const inViewport = (page, loc) =>
  loc.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return r.top >= 0 && r.bottom <= window.innerHeight && r.height > 0
  })

for (const theme of ['light', 'dark']) {
  test(`Branding: unsaved bar is in view without scrolling, close asks first (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page, puts } = await open(browser, baseURL, { theme })
    const dialog = await openSettingsTab(page, 'Branding & UI')
    const bar = dialog.getByTestId('settings-unsaved-bar')
    await expect(bar).toHaveCount(0)

    await dialog.getByLabel('App name').fill('Pague Menos AI')
    await expect(bar).toBeVisible()
    expect(await inViewport(page, bar)).toBe(true)
    await expect(bar).toContainText('unsaved changes')
    await expect(bar.getByRole('button', { name: 'Save' })).toBeVisible()
    await expect(bar.getByRole('button', { name: 'Discard' })).toBeVisible()
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true })
      await page.screenshot({ path: `${SHOTS}/branding-bar-${theme}.png` })
    }

    // Done, X, Esc each ask first; "Keep editing" keeps the draft
    for (const how of ['done', 'x', 'esc']) {
      if (how === 'done') await dialog.getByRole('button', { name: 'Done' }).click()
      if (how === 'x') await dialog.getByRole('button', { name: 'Close settings' }).click()
      if (how === 'esc') await page.keyboard.press('Escape')
      const prompt = page.getByRole('alertdialog')
      await expect(prompt).toBeVisible()
      if (how === 'done' && SHOTS) await page.screenshot({ path: `${SHOTS}/close-prompt-${theme}.png` })
      await prompt.getByRole('button', { name: 'Keep editing' }).click()
      await expect(prompt).toHaveCount(0)
      await expect(dialog).toBeVisible()
      await expect(dialog.getByLabel('App name')).toHaveValue('Pague Menos AI')
    }

    // switching tab asks too
    await dialog.getByRole('button', { name: 'Models (LLM)' }).click()
    await expect(page.getByRole('alertdialog')).toBeVisible()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Keep editing' }).click()

    // Discard from the prompt closes and nothing was saved
    await dialog.getByRole('button', { name: 'Done' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click()
    await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0)
    expect(puts).toEqual([])
    await ctx.close()
  })
}

test('Branding: Save from the footer bar reuses the existing handler and clears the bar', async ({ browser, baseURL }) => {
  const { ctx, page, puts } = await open(browser, baseURL)
  const dialog = await openSettingsTab(page, 'Branding & UI')
  await dialog.getByLabel('App name').fill('Pague Menos AI')
  await dialog.getByTestId('settings-unsaved-bar').getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByTestId('settings-unsaved-bar')).toHaveCount(0)
  expect(puts).toHaveLength(1)
  expect(puts[0].appName).toBe('Pague Menos AI')
  // saved: closing no longer asks
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0)
  await ctx.close()
})

test('Design system: the template form shows the unsaved bar and asks before closing', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL)
  const dialog = await openSettingsTab(page, 'Design system')
  await dialog.getByRole('button', { name: 'New template' }).click()
  await expect(dialog.getByTestId('settings-unsaved-bar')).toHaveCount(0)
  await dialog.getByPlaceholder(/Design system name/).fill('Acme')
  const bar = dialog.getByTestId('settings-unsaved-bar')
  await expect(bar).toBeVisible()
  expect(await inViewport(page, bar)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Keep editing' }).click()
  // Discard in the bar drops the form
  await bar.getByRole('button', { name: 'Discard' }).click()
  await expect(bar).toHaveCount(0)
  await expect(dialog.getByPlaceholder(/Design system name/)).toHaveCount(0)
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`sidebar brand name: descenders are not clipped and long names ellipsize (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, baseURL, { theme, brandName: 'Pague Menos AI' })
    const brand = page.locator('#app-sidebar .font-brand-heading').first()
    await expect(brand).toHaveText('Pague Menos AI')
    const m = await brand.evaluate((el) => {
      const cs = getComputedStyle(el)
      return { sh: el.scrollHeight, ch: el.clientHeight, lh: parseFloat(cs.lineHeight), fs: parseFloat(cs.fontSize), ov: cs.textOverflow }
    })
    expect(m.sh).toBeLessThanOrEqual(m.ch)
    // line box tall enough for the g/p descenders (ink is clipped by overflow even when scrollHeight matches)
    expect(m.lh / m.fs, `line-height ${m.lh} vs font-size ${m.fs}`).toBeGreaterThanOrEqual(1.2)
    expect(m.ov).toBe('ellipsis')
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true })
      await page.locator('#app-sidebar').screenshot({ path: `${SHOTS}/sidebar-brand-${theme}.png` })
    }
    await ctx.close()
  })
}

test('sidebar brand name: a very long name still ends in an ellipsis', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL, { brandName: 'Pague Menos Assistente Corporativo de Inteligência Artificial' })
  const brand = page.locator('#app-sidebar .font-brand-heading').first()
  const m = await brand.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, ov: getComputedStyle(el).textOverflow }))
  expect(m.ov).toBe('ellipsis')
  expect(m.sw).toBeGreaterThan(m.cw)
  await ctx.close()
})

test.describe("settings-save-bar-qa", () => {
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
})
