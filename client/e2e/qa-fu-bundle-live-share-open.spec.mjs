import { test, expect } from '@playwright/test'
import { clickSettings, loadFixtures, newVariantContext } from './lib.mjs'

const TOKEN = 'QaFuBundleLiveArtifact'
const fixtures = loadFixtures()
const { ids } = fixtures
const chatBlocks = JSON.parse(fixtures.routes[`GET /api/sessions/${ids.s1}/messages`].body).messages.find((message) => message.id === '60').blocks
const docBlock = chatBlocks.find((block) => block.type === 'document')

test('QA: opening a live shared artifact fetches and shows its lazy studio', async ({ browser, baseURL }) => {
  for (const item of [
    { kind: 'deck', id: ids.deck, studio: 'deck', chunk: 'DeckStudio' },
    { kind: 'spreadsheet', id: ids.sheet, studio: 'sheet', chunk: 'SpreadsheetStudio' },
    { kind: 'document', id: ids.doc, studio: 'doc', chunk: 'DocumentStudio' },
  ]) {
    const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
    const page = await ctx.newPage()
    const chunks = []
    try {
      await page.route('**/api/shares/**', (route) => {
        const url = new URL(route.request().url())
        if (route.request().method() === 'GET' && url.pathname === `/api/shares/${TOKEN}`) {
          return route.fulfill({ json: { mode: 'live', kind: 'artifact', title: `Shared ${item.kind}`, myRole: 'edit', artifact: { kind: item.kind, id: String(item.id) } } })
        }
        return route.continue()
      })
      page.on('request', (request) => {
        if (new RegExp(`/assets/${item.chunk}-[^/]+\\.js$`).test(new URL(request.url()).pathname)) chunks.push(request.url())
      })
      await page.goto(`${baseURL}/#/s/${TOKEN}`)
      await expect(page.getByRole('button', { name: 'Open', exact: true })).toBeVisible()
      expect(chunks).toHaveLength(0)
      await page.getByRole('button', { name: 'Open', exact: true }).click()
      await expect(page.locator(`[data-studio="${item.studio}"]`)).toBeVisible({ timeout: 15_000 })
      expect(chunks.length).toBeGreaterThan(0)
    } finally {
      await ctx.close()
    }
  }
})

test('QA: switching chats while a deck chunk is pending keeps the unopened studio closed', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  let releaseChunk
  const chunkGate = new Promise((resolve) => { releaseChunk = resolve })
  try {
    await page.route('**/assets/DeckStudio-*.js', async (route) => {
      await chunkGate
      await route.continue()
    })
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const card = page.locator('[data-artifact-card="deck"] [data-card-primary]').first()
    await expect(card).toBeVisible()
    const chunkRequest = page.waitForRequest((request) => /\/assets\/DeckStudio-[^/]+\.js$/.test(new URL(request.url()).pathname))
    await card.click()
    await chunkRequest
    await page.evaluate((sessionId) => { window.location.hash = `#/chat/${sessionId}` }, ids.s2)
    await expect(page).toHaveURL(new RegExp(`#/chat/${ids.s2}$`))
    const chunkResponse = page.waitForResponse((response) => /\/assets\/DeckStudio-[^/]+\.js$/.test(new URL(response.url()).pathname) && response.status() === 200)
    releaseChunk()
    await chunkResponse
    await expect(page.locator('[data-studio="deck"]')).toHaveCount(0)
  } finally {
    releaseChunk()
    await ctx.close()
  }
})

test('QA: a Settings lazy-chunk 404 does not reload or discard a dirty document', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  const settingsChunkRequests = []
  let documentNavigations = 0
  let watchNavigations = false
  try {
    page.on('request', (request) => {
      if (/\/assets\/SettingsModal-[^/]+\.js$/.test(new URL(request.url()).pathname)) settingsChunkRequests.push(request.url())
      if (watchNavigations && request.isNavigationRequest()) documentNavigations++
    })
    await page.route('**/api/documents/**', (route) => route.fulfill({ json: { document: { id: ids.doc, title: docBlock.title, markdown: docBlock.markdown } } }))
    await page.route('**/assets/SettingsModal-*.js', (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' }))
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const card = page.locator('[data-artifact-card="document"] [data-card-primary]').first()
    await expect(card).toBeVisible()
    await card.click()
    const studio = page.locator('[data-studio="doc"]')
    await expect(studio).toBeVisible()
    await studio.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = studio.getByRole('textbox', { name: 'Document text editor' })
    await editor.click()
    await page.keyboard.type(' unsaved before Settings chunk failure')
    await expect(studio).toHaveAttribute('data-studio-dirty', '')

    watchNavigations = true
    await clickSettings(page)
    const settingsDialog = page.getByRole('dialog', { name: 'Settings' })
    const staleNotice = page.getByTestId('stale-chunk-notice')
    const result = await Promise.race([
      settingsDialog.waitFor({ state: 'visible' }).then(() => 'settings'),
      staleNotice.waitFor({ state: 'visible' }).then(() => 'stale-chunk'),
    ])
    if (result === 'stale-chunk') {
      expect(settingsChunkRequests).toHaveLength(1)
      await expect(staleNotice).toHaveCount(1)
    } else {
      expect(settingsChunkRequests).toHaveLength(0)
      await expect(settingsDialog).toBeVisible()
    }
    await expect(studio).toHaveAttribute('data-studio-dirty', '')
    await expect(editor).toContainText('unsaved before Settings chunk failure')
    expect(documentNavigations).toBe(0)
  } finally {
    await ctx.close()
  }
})
