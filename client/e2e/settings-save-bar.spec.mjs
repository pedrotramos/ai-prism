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
