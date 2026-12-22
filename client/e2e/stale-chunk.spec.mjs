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

test.describe("qa-stale-chunk-r2", () => {
  const { ids } = loadFixtures()

  test('QA: stale notice on a 390px chat view stays clear of composer and supports keyboard', async ({ browser, baseURL }, testInfo) => {
    const ctx = await newVariantContext(browser, { theme: 'light', mobile: true })
    const page = await ctx.newPage()
    try {
      await page.goto(`${baseURL}/#/chat/${ids.s1}`)
      await page.locator('textarea').first().waitFor()
      await page.evaluate(() => window.dispatchEvent(new Event('vite:preloadError')))
      const notice = page.getByTestId('stale-chunk-notice')
      await expect(notice).toBeVisible()
      await expect(notice).toHaveAttribute('role', 'status')
      const reload = notice.getByRole('button', { name: 'Reload' })
      const metrics = await page.evaluate(() => {
        const rect = (el) => {
          const r = el.getBoundingClientRect()
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
        }
        const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
        const notice = document.querySelector('[data-testid="stale-chunk-notice"]')
        const composer = document.querySelector('textarea')
        const send = document.querySelector('button[title="Send"]')
        const composerAncestors = []
        for (let el = composer; el && composerAncestors.length < 6; el = el.parentElement) {
          composerAncestors.push({ tag: el.tagName, className: String(el.className).slice(0, 100), rect: rect(el) })
        }
        const bottomButtons = [...document.querySelectorAll('button')].map((el) => ({
          name: el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText,
          rect: rect(el),
        })).filter((x) => x.rect.bottom > 650 && x.rect.top < innerHeight)
        return {
          viewport: { width: innerWidth, height: innerHeight },
          notice: rect(notice),
          composer: rect(composer),
          send: rect(send),
          composerOverlap: overlaps(rect(notice), rect(composer)),
          sendOverlap: overlaps(rect(notice), rect(send)),
          composerAncestors,
          bottomButtons,
          composerControlOverlaps: bottomButtons.filter((x) =>
            x.name !== 'Reload' && x.rect.right > 0 && x.rect.left < innerWidth && x.rect.top >= 700 && x.rect.bottom <= 780 && overlaps(rect(notice), x.rect),
          ),
        }
      })
      console.log('QA_MOBILE_LAYOUT', JSON.stringify(metrics))
      await page.screenshot({ path: testInfo.outputPath('stale-mobile-390.png'), fullPage: false })
      const buttonBox = await reload.boundingBox()
      expect(buttonBox.width).toBeGreaterThanOrEqual(24)
      expect(buttonBox.height).toBeGreaterThanOrEqual(24)
      await reload.focus()
      await expect(reload).toBeFocused()
      const loaded = page.waitForEvent('load')
      await page.keyboard.press('Enter')
      await loaded
      expect(metrics.composerOverlap).toBe(false)
      expect(metrics.sendOverlap).toBe(false)
      expect(metrics.composerControlOverlaps).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  test('QA: failed lazy route chunk still displays the non-blocking stale notice', async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
    const page = await ctx.newPage()
    let chunk404s = 0
    await page.route('**/api/agents/status', (r) => r.fulfill({ json: { enabled: false, reason: 'env_off' } }))
    await page.route('**/api/agent-catalog**', (r) => r.fulfill({ json: { agents: [], sources: [{ source: 'studio', ok: true }] } }))
    await page.route('**/assets/AgentStudioEntry-*.js', (r) => {
      chunk404s++
      return r.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' })
    })
    try {
      await page.goto(`${baseURL}/#/agents`)
      await page.getByRole('button', { name: 'Create agent' }).click()
      await expect(page.getByRole('alert')).toBeVisible()
      expect(chunk404s).toBe(1)
      await expect(page.getByTestId('stale-chunk-notice')).toBeVisible()
    } finally {
      await ctx.close()
    }
  })

  test('QA: a fetch 500 and unrelated unhandled rejection do not show the stale notice', async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
    const page = await ctx.newPage()
    await page.route('**/api/qa-fail', (r) => r.fulfill({ status: 500, json: { error: 'server failure' } }))
    try {
      await page.goto(`${baseURL}/#/chat`)
      await page.locator('textarea').first().waitFor()
      const status = await page.evaluate(async () => (await fetch('/api/qa-fail')).status)
      expect(status).toBe(500)
      await page.evaluate(() => {
        window.__qaUnhandledReason = null
        window.addEventListener('unhandledrejection', (event) => {
          window.__qaUnhandledReason = event.reason?.message || String(event.reason)
        }, { once: true })
        void Promise.reject(new Error('unrelated unhandled rejection'))
      })
      await page.waitForFunction(() => window.__qaUnhandledReason === 'unrelated unhandled rejection')
      await expect(page.getByTestId('stale-chunk-notice')).toHaveCount(0)
    } finally {
      await ctx.close()
    }
  })
})
