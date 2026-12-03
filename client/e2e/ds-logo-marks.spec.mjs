// ui-polish-r2 T2: choose the brand logos among the uploaded design-system assets (Settings > Design system > Assets).
//   - the importer's guess shows as the initial suggestion; marking any asset as a logo persists the full list
//   - several logos with a variant (color / light / dark) and an optional label; unmarking removes one
//   - a design system the user cannot edit shows the logos read-only
// Built client + page.route stubs (no backend). E2E_EVIDENCE_DIR/E2E_EVIDENCE_PHASE save screenshots for the PR.
import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS } from './lib.mjs'

const svg = (fill) => 'data:image/svg+xml;utf8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" rx="6" fill="${fill}"/></svg>`)
const COLOR = svg('#0E6B5C')
const WHITE = svg('#F5F5F5')
const BLACK = svg('#111111')

const template = (over = {}) => ({
  id: 21,
  name: 'Brand kit',
  scope: 'user',
  canEdit: true,
  isSelected: true,
  primaryColor: '#0B1D26',
  backgroundColor: '#FFFFFF',
  logoDataUrl: WHITE, // the importer's guess
  logoLightDataUrl: COLOR,
  palette: [],
  iconAssets: [
    { id: 'i1', kind: 'icon', label: 'Symbol color', dataUrl: COLOR },
    { id: 'i2', kind: 'icon', label: 'Symbol white', dataUrl: WHITE },
    { id: 'i3', kind: 'icon', label: 'Symbol black', dataUrl: BLACK },
    { id: 'l1', kind: 'lockup', label: 'Lockup black', dataUrl: BLACK },
  ],
  ...over,
})

async function open(browser, tpl, onLogoPatch) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const templates = Array.isArray(tpl) ? tpl : [tpl]
  const state = { tpl: templates[0], templates, patches: [] }
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: 'e2e-user@example.com', isAdmin: true, isOwner: true } }))
  await page.route('**/api/deck-templates', (r) => r.fulfill({ json: { templates: state.templates } }))
  await page.route('**/api/deck-templates/*/select', (r) => r.fulfill({ json: { ok: true } }))
  await page.route('**/api/deck-templates/*/logos', (r) => {
    const marks = r.request().postDataJSON().marks
    state.patches.push(marks)
    if (onLogoPatch) return onLogoPatch(r, marks, state)
    const urlOf = { i1: COLOR, i2: WHITE, i3: BLACK, l1: BLACK, logo: WHITE, 'logo-light': COLOR }
    const logoMarks = marks.map((m) => ({ id: `logo:${m.assetId}`, assetId: m.assetId, variant: m.variant, label: m.label, dataUrl: urlOf[m.assetId] }))
    return r.fulfill({ json: { ok: true, logoMarks, logoDataUrl: logoMarks.find((m) => m.variant === 'light')?.dataUrl || '', logoLightDataUrl: logoMarks.find((m) => m.variant === 'color')?.dataUrl || '' } })
  })
  await page.route('**/api/skills', (r) => r.fulfill({ json: { skills: [], isAdmin: true } }))
  await page.route('**/api/mcp/connections*', (r) => r.fulfill({ json: { connections: [] } }))
  await page.route('**/api/admin/**', (r) => r.fulfill({ json: {} }))
  await SCREENS.welcome(page, 'http://127.0.0.1:' + (process.env.E2E_PORT || 4173))
  await page.locator('button[title="Settings"]').first().click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await dialog.getByRole('button', { name: 'Design system', exact: true }).click()
  await dialog.getByRole('tab', { name: 'Assets' }).click()
  return { ctx, page, dialog, state }
}

const shot = async (page, name) => {
  const dir = process.env.E2E_EVIDENCE_DIR
  if (dir) await page.screenshot({ path: `${dir}/${process.env.E2E_EVIDENCE_PHASE || 'after'}-${name}.png` })
}

test('the guessed logos are only a suggestion; marking, a variant, a label and unmarking persist', async ({ browser }) => {
  const { ctx, page, dialog, state } = await open(browser, template())
  await shot(page, 'assets-suggested')
  if (process.env.E2E_EVIDENCE_PHASE === 'before') return ctx.close() // screenshot of the base build only
  await expect(dialog.getByText('Suggested by the import')).toBeVisible()

  // mark a black symbol as one more logo: the whole list (the two suggestions + the new one) is saved
  // the two suggestions are the bytes of i1/i2, so their tiles already read as marked: the first unmarked tile is i3
  await expect(dialog.getByRole('button', { name: 'Marked as logo', exact: true })).toHaveCount(2)
  await dialog.getByRole('button', { name: 'Mark as logo', exact: true }).first().click()
  await expect.poll(() => state.patches.length).toBe(1)
  expect(state.patches[0]).toEqual([
    { assetId: 'logo', variant: 'light', label: '' },
    { assetId: 'logo-light', variant: 'color', label: '' },
    { assetId: 'i3', variant: 'color', label: '' },
  ])
  // The imported white and colour suggestions resolve to uploaded i2 and i1.
  // Once saved as marks, the same assets must appear marked in their tiles.
  const iconMarkButtons = dialog.locator('section[aria-labelledby=\"ds-icons\"] button[aria-pressed]')
  await expect(iconMarkButtons.nth(0)).toHaveAttribute('aria-pressed', 'true')
  await expect(iconMarkButtons.nth(1)).toHaveAttribute('aria-pressed', 'true')
  await expect(iconMarkButtons.nth(2)).toHaveAttribute('aria-pressed', 'true')
  // the new logo's variant -> dark, with a label
  const variant = dialog.getByLabel('Variant of the logo i3')
  await variant.selectOption('dark')
  await expect.poll(() => state.patches.length).toBe(2)
  expect(state.patches[1][2]).toEqual({ assetId: 'i3', variant: 'dark', label: '' })
  await dialog.getByLabel('Label (optional)').nth(2).fill('Mono black')
  await dialog.getByLabel('Label (optional)').nth(2).blur()
  await expect.poll(() => state.patches.length).toBe(3)
  expect(state.patches[2][2]).toEqual({ assetId: 'i3', variant: 'dark', label: 'Mono black' })
  await expect(dialog.getByText('Suggested by the import')).toHaveCount(0)
  await shot(page, 'assets-marked')

  // unmark the first (the guessed white one): it leaves the list, the others stay
  await dialog.getByRole('button', { name: 'Unmark as logo', exact: true }).first().click()
  await expect.poll(() => state.patches.length).toBe(4)
  expect(state.patches[3].map((m) => m.assetId)).toEqual(['logo-light', 'i3'])
  await expect(dialog.getByRole('button', { name: 'Unmark as logo', exact: true })).toHaveCount(2)
  await ctx.close()
})

test('a design system the user cannot edit shows its logos read-only', async ({ browser }) => {
  const { ctx, dialog } = await open(browser, template({ canEdit: false, scope: 'global', logoMarks: [{ id: 'logo:i1', assetId: 'i1', variant: 'color', label: '', dataUrl: COLOR }] }))
  await expect(dialog.getByRole('heading', { name: 'Logo' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Mark as logo', exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Unmark as logo', exact: true })).toHaveCount(0)
  await expect(dialog.getByLabel('Variant of the logo i1')).toHaveCount(0)
  await expect(dialog.getByLabel('Label (optional)')).toHaveCount(0)
  // the logo is still shown, as a plain image, and the header offers no way into the editing form
  await expect(dialog.getByRole('img', { name: 'i1' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
  await ctx.close()
})

test('an older failed logo save does not roll back a later successful mark', async ({ browser }) => {
  let firstArrived
  const firstRequestArrived = new Promise((resolve) => { firstArrived = resolve })
  let releaseFirst
  const firstRequestRelease = new Promise((resolve) => { releaseFirst = resolve })
  let secondSaved = false
  const onLogoPatch = async (route, marks, state) => {
    if (state.patches.length === 1) {
      firstArrived()
      await firstRequestRelease
      return route.fulfill({ status: 500, json: { error: 'save failed' } })
    }
    const urlOf = { i1: COLOR, i2: WHITE, i3: BLACK, l1: BLACK }
    const logoMarks = marks.map((m) => ({ id: `logo:${m.assetId}`, assetId: m.assetId, variant: m.variant, label: m.label.replace(/[\r\n\t]+/g, ' ').trim(), dataUrl: urlOf[m.assetId] }))
    const response = await route.fulfill({ json: { ok: true, logoMarks, logoDataUrl: '', logoLightDataUrl: '' } })
    secondSaved = true
    return response
  }
  const { ctx, dialog, state } = await open(browser, template({ logoMarks: [] }), onLogoPatch)
  const tileButtons = dialog.locator('section[aria-labelledby="ds-icons"] button[aria-pressed]')

  await dialog.getByRole('button', { name: 'Mark as logo', exact: true }).nth(2).click() // i3; request stays pending
  await firstRequestArrived
  await dialog.getByRole('button', { name: 'Mark as logo', exact: true }).nth(0).click() // i1; sends i3 + i1
  await expect.poll(() => state.patches.length).toBe(2)
  await expect.poll(() => secondSaved).toBe(true)
  await expect(tileButtons.nth(0)).toHaveAttribute('aria-pressed', 'true')
  await expect(tileButtons.nth(2)).toHaveAttribute('aria-pressed', 'true')
  await dialog.getByLabel('Label (optional)').nth(1).fill('i1\tserver')
  await dialog.getByLabel('Label (optional)').nth(1).blur()
  await expect.poll(() => state.patches.length).toBe(3)
  await expect(dialog.getByLabel('Variant of the logo i1 server')).toBeVisible()

  releaseFirst()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(tileButtons.nth(0)).toHaveAttribute('aria-pressed', 'true')
  await expect(tileButtons.nth(2)).toHaveAttribute('aria-pressed', 'true')
  await ctx.close()
})


test('a failed save on another design system does not leave stale optimistic marks', async ({ browser }) => {
  let firstArrived
  const firstRequestArrived = new Promise((resolve) => { firstArrived = resolve })
  let releaseFirst
  const firstRequestRelease = new Promise((resolve) => { releaseFirst = resolve })
  let secondSaved = false
  const onLogoPatch = async (route, marks, state) => {
    const templateId = new URL(route.request().url()).pathname.match(/\/deck-templates\/(\d+)\/logos/)?.[1]
    if (templateId === '21') {
      firstArrived()
      await firstRequestRelease
      return route.fulfill({ status: 500, json: { error: 'save failed' } })
    }
    const urlOf = { i1: COLOR, i2: WHITE, i3: BLACK, l1: BLACK }
    const logoMarks = marks.map((m) => ({ id: `logo:${m.assetId}`, assetId: m.assetId, variant: m.variant, label: m.label, dataUrl: urlOf[m.assetId] }))
    const response = await route.fulfill({ json: { ok: true, logoMarks, logoDataUrl: '', logoLightDataUrl: '' } })
    secondSaved = true
    return response
  }
  const firstTemplate = template({ id: 21, name: 'Brand kit A', logoMarks: [] })
  const secondTemplate = template({ id: 22, name: 'Brand kit B', isSelected: false, logoMarks: [] })
  const { ctx, dialog } = await open(browser, [firstTemplate, secondTemplate], onLogoPatch)
  const picker = dialog.locator('select[aria-label="Design system"]')
  const tileButtons = dialog.locator('section[aria-labelledby="ds-icons"] button[aria-pressed]')
  try {
    await dialog.getByRole('button', { name: 'Mark as logo', exact: true }).nth(2).click()
    await firstRequestArrived
    await picker.selectOption('22')
    await expect(picker).toHaveValue('22')
    await dialog.getByRole('button', { name: 'Mark as logo', exact: true }).nth(2).click()
    await expect.poll(() => secondSaved).toBe(true)
    await expect(tileButtons.nth(2)).toHaveAttribute('aria-pressed', 'true')

    releaseFirst()
    await expect(dialog.getByRole('alert')).toBeVisible()
    await picker.selectOption('21')
    await expect(picker).toHaveValue('21')
    // The first request failed, so the tile must be unmarked when returning to template A.
    await expect(tileButtons.nth(2)).toHaveAttribute('aria-pressed', 'false')
  } finally {
    releaseFirst()
    await ctx.close()
  }
})

// D90: several global design systems; the admin marks which one users with no selection start on.
test('an admin picks the default among several global design systems; the badge and the request follow', async ({ browser }) => {
  const g = (id, name, over = {}) => template({ id, name, scope: 'global', canEdit: true, isSelected: false, ...over })
  const list = [g(31, 'Brand A', { isSelected: true }), g(32, 'Brand B'), template({ id: 33, name: 'Personal kit' })]
  const { ctx, page, dialog, state } = await open(browser, list)
  const puts = []
  await page.route('**/api/deck-templates/default', (r) => {
    puts.push(r.request().postDataJSON())
    return r.fulfill({ json: { ok: true } })
  })
  const picker = dialog.getByRole('combobox', { name: 'Design system' })
  await expect(picker.locator('option')).toHaveText(['Brand A — Shared with everyone', 'Brand B — Shared with everyone', 'Personal kit'])
  const make = dialog.getByRole('button', { name: 'Make the default for users who have not chosen one' })
  await make.click()
  await expect.poll(() => puts.length).toBe(1)
  expect(puts[0]).toEqual({ id: 31 })
  await expect(picker.locator('option').first()).toHaveText('Brand A — Shared with everyone · Default for users')
  const unset = dialog.getByRole('button', { name: /Default for users who have not chosen one \(click to remove\)/ })
  await expect(unset).toHaveAttribute('aria-pressed', 'true')
  // switching to the other global DS: its button is off; making it the default moves the badge
  await picker.selectOption('32')
  await dialog.getByRole('button', { name: 'Make the default for users who have not chosen one' }).click()
  await expect.poll(() => puts.length).toBe(2)
  expect(puts[1]).toEqual({ id: 32 })
  await expect(picker.locator('option').nth(1)).toHaveText('Brand B — Shared with everyone · Default for users')
  await expect(picker.locator('option').first()).toHaveText('Brand A — Shared with everyone')
  // a personal design system has no default control
  await picker.selectOption('33')
  await expect(dialog.getByRole('button', { name: /Make the default for users/ })).toHaveCount(0)
  void state
  await ctx.close()
})
