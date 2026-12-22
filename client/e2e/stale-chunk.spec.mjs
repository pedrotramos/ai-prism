// A tab left open across a redeploy points at a lazy chunk that is gone: one app-wide notice with a Reload button, the
// download's localized message, and never an automatic reload (it would drop unsaved edits).
import { test, expect } from '@playwright/test'
import { clickSettings, loadFixtures, newVariantContext, SCREENS } from './lib.mjs'

const { ids } = loadFixtures()
const chatBlocks = JSON.parse(loadFixtures().routes[`GET /api/sessions/${ids.s1}/messages`].body).messages.find((m) => m.id === '60').blocks
const docBlock = chatBlocks.find((b) => b.type === 'document')

async function openDs(browser, baseURL, chunk) {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/deck-templates', (r) => r.fulfill({ json: { templates: [] } }))
  await page.route('**/api/skills', (r) => r.fulfill({ json: { skills: [], isAdmin: true } }))
  await page.route('**/assets/starterKit-*.js', (r) => (chunk.fail() ? r.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' }) : r.continue()))
  const reopen = async () => {
    await SCREENS.welcome(page, baseURL)
    await clickSettings(page)
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('button', { name: 'Design system', exact: true }).click()
    return dialog
  }
  return { ctx, page, reopen }
}

test('a vanished starterKit chunk shows one notice, reloads nothing by itself, and Reload then makes the download work', async ({ browser, baseURL }) => {
  let failures = 1
  const { ctx, page, reopen } = await openDs(browser, baseURL, { fail: () => failures-- > 0 })
  try {
    const dialog = await reopen()
    let loads = 0
    page.on('load', () => loads++)
    await dialog.getByRole('button', { name: /starter kit/i }).click()
    const notice = page.getByTestId('stale-chunk-notice')
    await expect(notice).toBeVisible()
    await expect(notice).toHaveAttribute('role', 'status')
    await expect(notice).toContainText('The app was updated. Reload to continue.')
    await expect(page.getByTestId('stale-chunk-notice')).toHaveCount(1)
    await expect(dialog.getByRole('alert')).not.toContainText('Failed to fetch')
    await page.waitForTimeout(500)
    expect(loads).toBe(0)
    const button = notice.getByRole('button', { name: 'Reload' })
    const box = await button.boundingBox()
    expect(box.width).toBeGreaterThanOrEqual(24)
    expect(box.height).toBeGreaterThanOrEqual(24)
    const reloaded = page.waitForEvent('load')
    await button.click()
    await reloaded
    await expect(page.getByTestId('stale-chunk-notice')).toHaveCount(0)
    const dialog2 = await reopen()
    const download = page.waitForEvent('download')
    await dialog2.getByRole('button', { name: /starter kit/i }).click()
    expect((await download).suggestedFilename()).toMatch(/\.zip$/)
  } finally {
    await ctx.close()
  }
})

test('a chunk that keeps failing never reloads on its own: repeated clicks keep one notice and the message', async ({ browser, baseURL }) => {
  const { ctx, page, reopen } = await openDs(browser, baseURL, { fail: () => true })
  try {
    const dialog = await reopen()
    let loads = 0
    page.on('load', () => loads++)
    for (let i = 0; i < 3; i++) await dialog.getByRole('button', { name: /starter kit/i }).click()
    await expect(dialog.getByRole('alert')).toHaveText('The app was updated. Reload to continue.')
    await expect(page.getByTestId('stale-chunk-notice')).toHaveCount(1)
    expect(loads).toBe(0)
  } finally {
    await ctx.close()
  }
})

test('a stale chunk does not discard unsaved document edits (notice, no reload)', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  let failedChunkRequests = 0
  await page.route('**/api/deck-templates', (r) => r.fulfill({ json: { templates: [] } }))
  await page.route('**/api/skills', (r) => r.fulfill({ json: { skills: [], isAdmin: true } }))
  await page.route(`**/api/documents/${ids.doc}`, (r) => r.fulfill({ json: { document: { id: ids.doc, title: docBlock.title, markdown: docBlock.markdown } } }))
  await page.route('**/assets/starterKit-*.js', (r) => {
    failedChunkRequests++
    return r.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' })
  })
  try {
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const card = page.locator('[data-artifact-card="document"] [data-card-primary]').first()
    await expect(card).toBeVisible()
    await card.click()
    const studio = page.locator('[data-studio="doc"]')
    await expect(studio).toBeVisible()
    await studio.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = studio.getByRole('textbox', { name: 'Document text editor' })
    await editor.click()
    await page.keyboard.type(' unsaved QA change')
    await expect(studio).toHaveAttribute('data-studio-dirty', '')
    await clickSettings(page)
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('button', { name: 'Design system', exact: true }).click()
    const outcomePromise = Promise.race([
      page.waitForEvent('load').then(() => 'reloaded'),
      dialog.getByRole('alert').waitFor({ state: 'visible' }).then(() => 'message'),
    ])
    const clickPromise = dialog.getByRole('button', { name: /starter kit/i }).click()
    const outcome = await outcomePromise
    await clickPromise
    expect(failedChunkRequests).toBe(1)
    expect(outcome).toBe('message')
    await expect(page.getByTestId('stale-chunk-notice')).toBeVisible()
    await expect(studio).toBeVisible()
    await expect(editor).toContainText('unsaved QA change')
  } finally {
    await ctx.close()
  }
})
