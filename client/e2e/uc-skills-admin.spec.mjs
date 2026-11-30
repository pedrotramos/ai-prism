// SK1: the admin side of Unity Catalog skills, inside Settings > Skills (admins only). The admin lists the source schemas,
// sees what each one holds with its state (new / released / changed at source), releases a skill (the server pins its text),
// reviews a diff when the source changed, un-releases, and re-syncs. When the skills API answers 404 the tab says so
// honestly: "preview off" and "schema missing" look the same, so the message names both.
// Built client + recorded fixtures; the admin endpoints are answered with page.route.
import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS } from './lib.mjs'

const SOURCE = 'uc-skills:main.skills'
const release = (over = {}) => ({
  id: 7, source: SOURCE, skillName: 'sales-review', name: 'uc:main.skills/sales-review', title: 'sales-review', description: 'Review a sales deck',
  status: 'changed', sha256: 'a'.repeat(64), latestSha256: 'b'.repeat(64), sizeChars: 120, releasedAt: '2026-11-30T10:00:00Z', ...over,
})

async function open(browser, { probe = { state: 'on' }, skills, releases = [release()] } = {}) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const calls = []
  await page.route('**/api/skills', (r) => r.fulfill({ json: { skills: [], isAdmin: true } }))
  await page.route('**/api/deck-templates', (r) => r.fulfill({ json: { templates: [] } }))
  await page.route('**/api/admin/uc-skills', (r) => r.fulfill({ json: { sources: [SOURCE], releases, probes: { [SOURCE]: probe } } }))
  await page.route('**/api/admin/uc-skills/discover*', (r) =>
    r.fulfill({ json: { source: SOURCE, skills: skills || [{ name: 'sales-review', state: 'changed', releaseId: 7 }, { name: 'brand-voice', state: 'new' }] } })
  )
  await page.route('**/api/admin/uc-skills/7/diff', (r) =>
    r.fulfill({ json: { lines: [{ t: 'same', text: '# Steps' }, { t: 'del', text: 'Read the deck' }, { t: 'add', text: 'Read the deck twice' }] } })
  )
  await page.route('**/api/admin/uc-skills/release', (r) => {
    calls.push({ m: 'POST release', body: r.request().postDataJSON() })
    return r.fulfill({ json: { release: release({ id: 8, skillName: 'brand-voice', name: 'uc:main.skills/brand-voice', status: 'released' }) } })
  })
  await page.route('**/api/admin/uc-skills/resync', (r) => {
    calls.push({ m: 'POST resync' })
    return r.fulfill({ json: { changed: 0, checked: 1 } })
  })
  return { ctx, page, calls }
}

async function openSkills(page, baseURL) {
  await SCREENS.welcome(page, baseURL)
  await page.locator('button[title="Settings"]').first().click()
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Skills', exact: true }).click()
  return dialog
}

test('admin: the UC skills section lists the source with each skill and its state; no new Settings tab is added', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const dialog = await openSkills(page, baseURL)
  const region = dialog.getByRole('region', { name: 'Unity Catalog skills' })
  await expect(region).toBeVisible()
  await expect(region.getByText('main.skills', { exact: true })).toBeVisible()
  const changed = region.getByRole('listitem').filter({ hasText: 'sales-review' })
  await expect(changed.getByText('Changed at source')).toBeVisible()
  const fresh = region.getByRole('listitem').filter({ hasText: 'brand-voice' })
  await expect(fresh.getByText('New')).toBeVisible()
  await ctx.close()
})

test('admin: Release posts the source and skill; a changed release opens a diff to review before re-releasing', async ({ browser, baseURL }) => {
  const { ctx, page, calls } = await open(browser)
  const dialog = await openSkills(page, baseURL)
  const region = dialog.getByRole('region', { name: 'Unity Catalog skills' })
  await region.getByRole('listitem').filter({ hasText: 'brand-voice' }).getByRole('button', { name: 'Release' }).click()
  await expect.poll(() => calls.find((c) => c.m === 'POST release')?.body).toEqual({ source: SOURCE, skill: 'brand-voice' })

  await region.getByRole('listitem').filter({ hasText: 'sales-review' }).getByRole('button', { name: 'Review changes' }).click()
  const diff = page.getByRole('group', { name: 'Changes since the release' })
  await expect(diff).toBeVisible()
  await expect(diff.getByText('Read the deck twice')).toBeVisible()
  await expect(diff.getByRole('button', { name: 'Release this version' })).toBeVisible()
  await ctx.close()
})

test('admin: re-sync calls the server; a 404 from the skills API says "preview off or schema missing" (not one of them)', async ({ browser, baseURL }) => {
  const { ctx, page, calls } = await open(browser, { probe: { state: 'not_found' } })
  const dialog = await openSkills(page, baseURL)
  const region = dialog.getByRole('region', { name: 'Unity Catalog skills' })
  await expect(region.getByText(/preview is off in this workspace, or the schema does not exist/i)).toBeVisible()
  await region.getByRole('button', { name: 'Re-sync' }).click()
  await expect.poll(() => calls.some((c) => c.m === 'POST resync')).toBe(true)
  await ctx.close()
})

test('admin: an unavailable source skill remains manageable so its pinned release can be removed', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, { skills: [] })
  const dialog = await openSkills(page, baseURL)
  const region = dialog.getByRole('region', { name: 'Unity Catalog skills' })
  const pinned = region.getByRole('listitem').filter({ hasText: 'sales-review' })
  await expect(pinned).toBeVisible()
  await expect(pinned.getByRole('button', { name: 'Remove release' })).toBeVisible()
  await ctx.close()
})

test('admin: when the source cannot be listed, the pinned release is still listed as "Source unavailable" with Remove release', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await page.route('**/api/admin/uc-skills/discover*', (r) => r.fulfill({ json: { source: SOURCE, skills: [], error: 'unavailable' } }))
  const dialog = await openSkills(page, baseURL)
  const region = dialog.getByRole('region', { name: 'Unity Catalog skills' })
  const pinned = region.getByRole('listitem').filter({ hasText: 'sales-review' })
  await expect(pinned.getByText('Source unavailable')).toBeVisible()
  await expect(pinned.getByRole('button', { name: 'Remove release' })).toBeVisible()
  await ctx.close()
})

test('admin: an active pinned release remains manageable after its source is removed from configured sources', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await page.unroute('**/api/admin/uc-skills')
  await page.route('**/api/admin/uc-skills', (r) => r.fulfill({ json: { sources: [], releases: [release()], probes: {} } }))
  const dialog = await openSkills(page, baseURL)
  const region = dialog.getByRole('region', { name: 'Unity Catalog skills' })
  const pinned = region.getByRole('listitem').filter({ hasText: 'sales-review' })
  await expect(pinned).toBeVisible()
  await expect(pinned.getByText('Source unavailable')).toBeVisible()
  await expect(pinned.getByRole('button', { name: 'Remove release' })).toBeVisible()
  await ctx.close()
})

test('admin: a removed source with an active pin shows "removed from the configuration" and its pin keeps the remove action', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await page.unroute('**/api/admin/uc-skills')
  await page.route('**/api/admin/uc-skills', (r) => r.fulfill({ json: { sources: [], releases: [release(), release({ id: 9, skillName: 'old', status: 'unreleased' })], probes: {} } }))
  const dialog = await openSkills(page, baseURL)
  const region = dialog.getByRole('region', { name: 'Unity Catalog skills' })
  await expect(region.getByText(/removed from the configuration/i)).toBeVisible()
  await expect(region.getByText('No source yet')).toHaveCount(0)
  await expect(region.getByRole('listitem').filter({ hasText: 'old' })).toHaveCount(0) // an un-released pin is not listed
  await expect(region.getByRole('listitem').filter({ hasText: 'sales-review' }).getByText('The pinned copy is still in use.')).toBeVisible()
  await ctx.close()
})

test('admin: removing a source that still has releases shows the server refusal in plain words', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await page.route('**/api/admin/uc-skills/sources', (r) => r.fulfill({ status: 409, json: { error: 'source_has_releases', code: 'source_has_releases' } }))
  const dialog = await openSkills(page, baseURL)
  const region = dialog.getByRole('region', { name: 'Unity Catalog skills' })
  await region.getByRole('button', { name: /Remove source/ }).click()
  await expect(region.getByRole('alert')).toContainText('Remove their releases first')
  await ctx.close()
})
