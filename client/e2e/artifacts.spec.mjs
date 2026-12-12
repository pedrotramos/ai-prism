// The Artifacts tab (ui-polish-r3 SH3, design P3). /api/artifacts is answered with page.route (no backend): the mock keeps the list,
// answers like the real route (scope, kind, q, keyset cursor) and can be told to refuse the next call, so the filter, load-more,
// delete and failure paths are real UI paths. Keyboard, axe (desktop and mobile, dark), the three languages, and the screenshots
// for the PR (EVIDENCE_DIR) are taken here.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import fs from 'node:fs'
import path from 'node:path'
import { newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()
const DESKTOP = { theme: 'dark', mobile: false }
const MOBILE = { theme: 'dark', mobile: true }
const EVIDENCE = process.env.EVIDENCE_DIR || ''
const shot = async (page, name) => {
  if (!EVIDENCE) return
  fs.mkdirSync(EVIDENCE, { recursive: true })
  await page.screenshot({ path: path.join(EVIDENCE, `${name}.png`) })
}

const ME = 'e2e-user@example.com'
const at = (n) => new Date(Date.now() - n * 3600_000).toISOString()
const row = (kind, id, title, hours, over = {}) => ({ kind, id: String(id), title, updatedAt: at(hours), updatedBy: null, sessionId: String(ids.s1), projectId: null, share: null, readOnly: false, owner: ME, ...over })
const MINE = [
  row('deck', 11, 'Q3 revenue review', 1, { updatedBy: 'maria.souza@example.com' }),
  row('spreadsheet', 12, 'Churn by cohort', 5),
  row('document', 13, 'Onboarding runbook', 30),
  row('image', 14, 'A fox reading a map', 50),
  row('deck', 15, 'Board update, November', 100),
  row('document', 16, 'Pricing FAQ', 200),
]
const PROJECTS = [
  row('deck', 21, 'Launch plan', 2, { projectId: '3', owner: 'ana.lima@example.com', readOnly: true, sessionId: '9' }),
  row('spreadsheet', 22, 'Budget 2027', 6, { projectId: '3' }),
]

// the "Todos" tab (scope=all): by default the mock answers it with the caller's own artifacts, each carrying its access, like the real route; a test that wants
// shared, project and versions items passes `all`
const withAccess = (items, access = 'owner') => items.map((i) => ({ access, versionNo: i.kind === 'image' ? 1 : 2, versionCount: i.kind === 'image' ? 1 : 2, phase: 'idle', ...i }))
function makeServer({ mine = MINE, projects = PROJECTS, all = null, page: pageSize = 24 } = {}) {
  const server = { mine: [...mine], projects: [...projects], all, calls: [], deletes: [], fail: null, deleteFail: null, delay: 0 }
  server.install = async (page) => {
    await page.route('**/api/artifacts**', async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (req.method() === 'DELETE') {
        const [, , , kind, id] = url.pathname.split('/')
        server.deletes.push(`${kind}/${id}`)
        if (server.deleteFail) return route.fulfill({ status: server.deleteFail.status, json: { error: server.deleteFail.error } })
        for (const k of ['mine', 'projects', 'all']) if (server[k]) server[k] = server[k].filter((i) => !(i.kind === kind && i.id === id))
        return route.fulfill({ status: 204, body: '' })
      }
      server.calls.push(url.search)
      if (server.delay) await new Promise((r) => setTimeout(r, server.delay))
      if (server.fail) {
        const f = server.fail
        server.fail = null
        return route.fulfill({ status: f.status, json: { error: f.error } })
      }
      const q = url.searchParams
      const scope = q.get('scope')
      let items = scope === 'all' ? (server.all ?? withAccess(server.mine)) : server[scope === 'projects' ? 'projects' : 'mine']
      if (q.get('kind')) items = items.filter((i) => i.kind === q.get('kind'))
      if (q.get('q')) items = items.filter((i) => i.title.toLowerCase().includes(q.get('q').toLowerCase()))
      const start = q.get('cursor') ? Number(Buffer.from(q.get('cursor'), 'base64url').toString()) : 0
      const size = Math.min(Number(q.get('limit') || 30), pageSize)
      const slice = items.slice(start, start + size)
      const next = start + size < items.length ? Buffer.from(String(start + size)).toString('base64url') : null
      return route.fulfill({ json: { items: slice, nextCursor: next } })
    })
    // image thumbnails: a 1x1 png, so the card shows an image without a backend
    await page.route('**/api/images/*', (route) =>
      route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==', 'base64') })
    )
  }
  return server
}

async function open(browser, baseURL, server, variant = DESKTOP) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  await server.install(page)
  await SCREENS.welcome(page, baseURL, ids)
  return { ctx, page }
}
async function goToTab(page) {
  const nav = page.getByRole('button', { name: 'Artifacts', exact: true })
  await nav.click()
  await expect(page.getByRole('heading', { name: 'Artifacts', level: 1 })).toBeVisible()
  await expect(page).toHaveURL(/#\/artifacts$/)
}
const cards = (page) => page.getByRole('list', { name: 'Artifacts' }).getByRole('listitem')

test('the sidebar entry opens the tab: heading, scope and type filters, one card per artifact, newest first', async ({ browser, baseURL }) => {
  const server = makeServer()
  const { ctx, page } = await open(browser, baseURL, server)
  await goToTab(page)
  await expect(cards(page)).toHaveCount(6)
  await expect(cards(page).first()).toContainText('Q3 revenue review')
  await expect(cards(page).first()).toContainText('Decks')
  await expect(cards(page).first()).toContainText('edited by maria.souza')
  // "Todos" (scope=all) is the default tab
  await expect(page.getByRole('group', { name: 'Where' }).getByRole('button', { name: 'Everything' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('group', { name: 'Where' }).getByRole('button', { name: 'Mine' })).toHaveAttribute('aria-pressed', 'false')
  await expect(page.getByRole('button', { name: 'All', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect(server.calls[0]).toContain('scope=all')
  await page.waitForTimeout(400)
  await shot(page, 'after-desktop-list')
  await ctx.close()
})

// ---- thumbnails (v2-scope charts-c8): a lazy 16:9 <img> per card; the kind icon on 204, on an error and on a null thumbnailUrl ----
const THUMB_SVG = (label) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#f4f1ea"/><rect x="40" y="40" width="360" height="40" fill="#1f2a44"/><rect x="40" y="110" width="520" height="24" fill="#c9c3b3"/><rect x="40" y="150" width="440" height="24" fill="#c9c3b3"/><text x="40" y="300" font-size="32" font-family="sans-serif" fill="#1f2a44">${label}</text></svg>`
const T = (kind, id) => `/api/artifacts/${kind}/${id}/thumbnail?r=1`
const WITH_THUMBS = [
  row('deck', 11, 'Q3 revenue review', 1, { thumbnailUrl: T('deck', 11) }),
  row('spreadsheet', 12, 'Churn by cohort', 5, { thumbnailUrl: T('spreadsheet', 12) }), // the route answers 204
  row('document', 13, 'Onboarding runbook', 30, { thumbnailUrl: T('document', 13) }),
  row('image', 14, 'A fox reading a map', 50),
  row('deck', 15, 'Board update, November', 100, { thumbnailUrl: null }), // ARTIFACT_THUMBNAILS=off for the kind
  row('document', 16, 'Pricing FAQ', 200, { thumbnailUrl: T('document', 16) }), // the route fails
]
async function installThumbs(page, hits) {
  await page.route('**/api/artifacts/*/*/thumbnail**', async (route) => {
    const [, , , kind, id] = new URL(route.request().url()).pathname.split('/')
    hits.push(`${kind}/${id}`)
    if (kind === 'spreadsheet') return route.fulfill({ status: 204, headers: { 'Content-Type': 'image/svg+xml; charset=utf-8' }, body: '' })
    if (id === '16') return route.fulfill({ status: 404, json: { error: 'artifact_not_found' } })
    return route.fulfill({ status: 200, contentType: 'image/svg+xml; charset=utf-8', headers: { 'Cache-Control': 'private, max-age=31536000, immutable' }, body: THUMB_SVG(`${kind} ${id}`) })
  })
}
const THUMB_THEMES = [
  ['light', { theme: 'light', mobile: false }],
  ['dark', { theme: 'dark', mobile: false }],
]
for (const [name, variant] of THUMB_THEMES) {
  test(`thumbnails (${name}): a lazy decorative <img> per card in a uniform 16:9 frame; the icon tile on 204, on an error and without a URL; no layout shift`, async ({ browser, baseURL }) => {
    const server = makeServer({ mine: WITH_THUMBS })
    const hits = []
    const { ctx, page } = await open(browser, baseURL, server, variant)
    await installThumbs(page, hits)
    await goToTab(page)
    await expect(cards(page)).toHaveCount(6)
    const frames = page.locator('[data-artifact-thumb]')
    await expect(frames).toHaveCount(6)
    // settled: the three that can load are 'loaded', the 204, the 404 and the null one are 'fallback'
    const state = (title) => cards(page).filter({ hasText: title }).locator('[data-artifact-thumb]')
    await expect(state('Q3 revenue review')).toHaveAttribute('data-thumb-state', 'loaded')
    await expect(state('Onboarding runbook')).toHaveAttribute('data-thumb-state', 'loaded')
    await expect(state('Churn by cohort')).toHaveAttribute('data-thumb-state', 'fallback') // 204
    await expect(state('Pricing FAQ')).toHaveAttribute('data-thumb-state', 'fallback') // 404
    await expect(state('Board update, November')).toHaveAttribute('data-thumb-state', 'fallback') // thumbnailUrl null: no request
    expect(hits).not.toContain('deck/15')
    // decorative, lazy, async
    const img = state('Q3 revenue review').locator('img')
    await expect(img).toHaveAttribute('alt', '')
    await expect(img).toHaveAttribute('loading', 'lazy')
    await expect(img).toHaveAttribute('decoding', 'async')
    expect(await img.evaluate((el) => el.naturalWidth)).toBeGreaterThan(0) // the SVG decoded as an image
    // uniform 16:9, the same size loaded or not, and the cards' own heights agree (the title and meta are the same shape)
    const boxes = await frames.evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } }))
    for (const b of boxes) {
      expect(Math.abs(b.w / b.h - 16 / 9)).toBeLessThan(0.03)
      expect(b.w).toBe(boxes[0].w)
    }
    // the fallback tile shows a kind icon and nothing is a broken-image glyph
    await expect(state('Churn by cohort').locator('svg').first()).toBeVisible()
    await page.waitForTimeout(400)
    await shot(page, `thumbnails-grid-${name}`)
    await ctx.close()
  })
}

test('thumbnails: no layout shift while an image loads (the frame has its size before the bytes arrive)', async ({ browser, baseURL }) => {
  const server = makeServer({ mine: WITH_THUMBS.slice(0, 1) })
  const { ctx, page } = await open(browser, baseURL, server)
  let release
  const gate = new Promise((r) => (release = r))
  await page.route('**/api/artifacts/*/*/thumbnail**', async (route) => {
    await gate
    await route.fulfill({ status: 200, contentType: 'image/svg+xml; charset=utf-8', body: THUMB_SVG('slow') })
  })
  await goToTab(page)
  const card = cards(page).first()
  await expect(card.locator('[data-artifact-thumb]')).toHaveAttribute('data-thumb-state', 'loading')
  const before = await card.boundingBox()
  release()
  await expect(card.locator('[data-artifact-thumb]')).toHaveAttribute('data-thumb-state', 'loaded')
  const after = await card.boundingBox()
  expect(after.height).toBe(before.height)
  expect(after.width).toBe(before.width)
  await ctx.close()
})

test('thumbnails: the image kind keeps its own image in the same 16:9 frame, and the Artifacts tab asks for nothing but its cards\' thumbnails', async ({ browser, baseURL }) => {
  const server = makeServer({ mine: WITH_THUMBS })
  const hits = []
  const { ctx, page } = await open(browser, baseURL, server)
  await installThumbs(page, hits)
  await goToTab(page)
  await expect(cards(page)).toHaveCount(6)
  const fox = cards(page).filter({ hasText: 'A fox reading a map' })
  await expect(fox.locator('img')).toHaveAttribute('src', /\/api\/images\/14$/)
  await expect(fox.locator('[data-artifact-thumb]')).toHaveAttribute('data-thumb-state', 'loaded')
  await ctx.close()
})

test('type chips and the title search narrow the list on the server (kind and q reach the query, debounced)', async ({ browser, baseURL }) => {
  const server = makeServer()
  const { ctx, page } = await open(browser, baseURL, server)
  await goToTab(page)
  await page.getByRole('button', { name: 'Spreadsheets' }).click()
  await expect(cards(page)).toHaveCount(1)
  await expect(cards(page).first()).toContainText('Churn by cohort')
  expect(server.calls.at(-1)).toContain('kind=spreadsheet')
  await page.getByRole('button', { name: 'All', exact: true }).click()
  await expect(cards(page)).toHaveCount(6)
  const before = server.calls.length
  await page.getByRole('searchbox', { name: 'Search artifacts by title' }).pressSequentially('runbook', { delay: 30 })
  await expect(cards(page)).toHaveCount(1)
  expect(server.calls.length - before).toBeLessThanOrEqual(2) // typed 7 characters: debounced, not one request per key
  expect(server.calls.at(-1)).toContain('q=runbook')
  await page.getByRole('searchbox').fill('zzz')
  await expect(page.getByText('No artifact matches these filters.')).toBeVisible()
  await ctx.close()
})

test('scope Projects shows the project chats\' artifacts; one in another member\'s chat names its owner and has no delete', async ({ browser, baseURL }) => {
  const server = makeServer()
  const { ctx, page } = await open(browser, baseURL, server)
  await goToTab(page)
  await page.getByRole('group', { name: 'Where' }).getByRole('button', { name: 'Projects' }).click()
  await expect(cards(page)).toHaveCount(2)
  const other = cards(page).filter({ hasText: 'Launch plan' })
  await expect(other).not.toContainText('View only')
  await expect(other).toContainText('by ana.lima')
  await expect(other.getByRole('button', { name: /^Delete/ })).toHaveCount(0)
  await expect(cards(page).filter({ hasText: 'Budget 2027' }).getByRole('button', { name: /^Delete/ })).toHaveCount(1)
  await ctx.close()
})

test('the "Todos" tab lists owned, project and shared items with the right badge; a versions share shows only the numbers it was given', async ({ browser, baseURL }) => {
  const shared = (over) => ({ sessionId: null, readOnly: true, owner: 'bob@example.com', share: { token: 'tok-1', mode: 'live', myRole: 'edit' }, ...over })
  const all = [
    ...withAccess([row('deck', 31, 'My own deck', 1)], 'owner'),
    ...withAccess([row('deck', 32, 'Launch plan', 2, { projectId: '3', owner: 'ana.lima@example.com', readOnly: true, sessionId: '9' })], 'project'),
    ...withAccess([row('document', 33, 'Edited with me', 3, shared({}))], 'edit'),
    ...withAccess([row('document', 34, 'Two versions only', 4, shared({ share: { token: 'tok-2', mode: 'snapshot', myRole: 'view' } }))], 'versions').map((i) => ({ ...i, versionNo: 7, versionCount: 2, sharedVersionNos: [7, 3] })),
    ...withAccess([row('spreadsheet', 35, 'An old frozen copy', 5, shared({ share: { token: 'tok-3', mode: 'snapshot', myRole: 'view' } }))], 'legacy_snapshot'),
    ...withAccess([row('deck', 36, 'Being rewritten', 6, { phase: 'generating' })], 'owner').map((i) => ({ ...i, phase: 'generating' })),
  ]
  const server = makeServer({ all })
  const { ctx, page } = await open(browser, baseURL, server)
  await goToTab(page)
  await expect(cards(page)).toHaveCount(6)
  const badge = (title) => cards(page).filter({ hasText: title }).getByTestId('access-badge')
  await expect(badge('My own deck')).toHaveText('Mine')
  await expect(badge('Launch plan')).toHaveText('Project')
  await expect(badge('Edited with me')).toHaveText('Can edit')
  await expect(badge('Two versions only')).toHaveText('Selected versions')
  await expect(badge('An old frozen copy')).toHaveText('Copy')
  // the numbers a versions share lists, and the newest of them as the chip; no other version is named
  const two = cards(page).filter({ hasText: 'Two versions only' })
  await expect(two).toContainText('Versions 3, 7')
  await expect(two.getByTestId('version-chip')).toHaveText('v7')
  await expect(two).not.toContainText('v2')
  await expect(cards(page).filter({ hasText: 'Being rewritten' }).getByTestId('busy-badge')).toHaveText('Being edited now')
  // a received item is not hers to delete or share; her own is
  await expect(cards(page).filter({ hasText: 'Edited with me' }).getByRole('button', { name: /^Delete/ })).toHaveCount(0)
  await expect(cards(page).filter({ hasText: 'My own deck' }).getByRole('button', { name: /^Delete/ })).toHaveCount(1)
  await shot(page, 'after-desktop-all-badges-dark')
  expect(server.calls[0]).toContain('scope=all')
  if (EVIDENCE) {
    // the same tab in the light theme, for the PR screenshots
    const light = await open(browser, baseURL, server, { theme: 'light', mobile: false })
    await goToTab(light.page)
    await expect(cards(light.page)).toHaveCount(6)
    await shot(light.page, 'after-desktop-all-badges-light')
    await light.ctx.close()
  }
  // switching to Mine asks the server for that scope
  await page.getByRole('group', { name: 'Where' }).getByRole('button', { name: 'Mine' }).click()
  await expect(cards(page)).toHaveCount(6)
  expect(server.calls.at(-1)).toContain('scope=mine')
  await ctx.close()
})

test('Load more follows the server cursor, adds the next page once, and goes away at the end', async ({ browser, baseURL }) => {
  const many = Array.from({ length: 30 }, (_, i) => row('document', 100 + i, `Doc ${String(i).padStart(2, '0')}`, i + 1))
  const server = makeServer({ mine: many, page: 24 })
  const { ctx, page } = await open(browser, baseURL, server)
  await goToTab(page)
  await expect(cards(page)).toHaveCount(24)
  await page.getByRole('button', { name: 'Load more' }).click()
  await expect(cards(page)).toHaveCount(30)
  await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0)
  expect(server.calls.at(-1)).toContain('cursor=')
  await ctx.close()
})

test('states: loading skeleton, empty (with a way forward), and a failed list with Try again', async ({ browser, baseURL }) => {
  // no projects either: the Projects empty state must be the server's real answer. With the default PROJECTS rows
  // the text only showed in the one render between the click and the effect that starts the load (stale empty list,
  // new scope), which a slow runner can miss
  const server = makeServer({ mine: [], projects: [] })
  server.delay = 700
  const { ctx, page } = await open(browser, baseURL, server)
  await page.getByRole('button', { name: 'Artifacts', exact: true }).click()
  await expect(page.getByRole('status', { name: 'Loading artifacts' })).toBeVisible()
  await expect(page.getByText('No artifacts yet')).toBeVisible()
  await shot(page, 'after-desktop-empty')
  await expect(page.getByRole('button', { name: 'Start a chat' })).toBeVisible()
  server.delay = 0
  server.mine = [MINE[0]]
  await page.getByRole('group', { name: 'Where' }).getByRole('button', { name: 'Projects' }).click()
  await expect(page.getByText('No artifacts in your projects yet.')).toBeVisible()
  server.fail = { status: 500, error: 'internal_error' }
  await page.getByRole('group', { name: 'Where' }).getByRole('button', { name: 'Mine' }).click()
  await expect(page.getByRole('alert')).toContainText('Could not load your artifacts.')
  await shot(page, 'after-desktop-error')
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(cards(page)).toHaveCount(1)
  await ctx.close()
})

test('delete: confirm names the artifact, Cancel and Escape keep it, confirm removes it with a toast; a 403 says who may', async ({ browser, baseURL }) => {
  const server = makeServer()
  const { ctx, page } = await open(browser, baseURL, server)
  await goToTab(page)
  const del = page.getByRole('button', { name: 'Delete “Churn by cohort”' })
  await del.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('alertdialog', { name: 'Delete this artifact?' })
  await expect(dialog).toContainText('“Churn by cohort” is deleted for good')
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await shot(page, 'after-desktop-delete-confirm')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(del).toBeFocused() // focus returns to the control that opened it
  expect(server.deletes).toEqual([])

  server.deleteFail = { status: 403, error: 'not_owner' }
  await del.click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(page.getByRole('alertdialog').getByRole('alert')).toContainText('Only whoever created the chat can delete this artifact.')
  await expect(cards(page)).toHaveCount(6)
  server.deleteFail = null
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(cards(page)).toHaveCount(5)
  await expect(page.getByText('Artifact deleted')).toBeVisible()
  expect(server.deletes).toEqual(['spreadsheet/12', 'spreadsheet/12'])
  await ctx.close()
})

test('Open: a card opens its chat (hash), and the Back button returns to the chat', async ({ browser, baseURL }) => {
  const server = makeServer()
  const { ctx, page } = await open(browser, baseURL, server)
  await goToTab(page)
  await page.getByRole('button', { name: 'A fox reading a map', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${ids.s1}$`))
  await page.goBack()
  await expect(page).toHaveURL(/#\/artifacts$/)
  await expect(cards(page)).toHaveCount(6)
  await page.getByRole('button', { name: 'Back to chat' }).click()
  await expect(page).toHaveURL(/#\/chat/)
  await ctx.close()
})

test('Open on a deck opens its chat AND its studio on top (the studio survives the chat change)', async ({ browser, baseURL }) => {
  const server = makeServer({ mine: [row('deck', ids.deck, 'Recorded deck', 1, { sessionId: String(ids.s1) }), row('document', ids.doc, 'Recorded doc', 2, { sessionId: String(ids.s1) })] })
  const { ctx, page } = await open(browser, baseURL, server)
  await goToTab(page)
  await page.getByRole('button', { name: 'Recorded deck', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${ids.s1}$`))
  await expect(page.locator('[data-studio="deck"]')).toBeVisible({ timeout: 15_000 })
  await shot(page, 'after-desktop-open-deck')
  await ctx.close()
})

test('keyboard only: the filters, the cards and the delete buttons are all reachable with Tab', async ({ browser, baseURL }) => {
  const server = makeServer()
  // a slow list on purpose: the heading is up long before the cards. The test used to press Tab right after the heading, so Tab walked
  // past the last filter chip, out of the main column and into the sidebar (its many stops used up the 40 presses) before the cards
  // existed, and never came back: a list that landed mid-loop left every control in the DOM yet one never focused, a later list left
  // no cards at all. It only failed in a loaded full run, when the list lagged. The wait below is the real condition; the delay keeps
  // the race reproducible (every delay from 0 to 700 ms passes with the wait, 60 to 700 ms fail without it).
  server.delay = 700
  const { ctx, page } = await open(browser, baseURL, server)
  await goToTab(page)
  await expect(cards(page)).toHaveCount(6)
  const seen = new Set()
  await page.getByRole('button', { name: 'Back to chat' }).focus()
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Tab')
    seen.add(
      await page.evaluate(() => {
        const el = document.activeElement
        const by = (el?.getAttribute('aria-labelledby') || '').split(' ').map((id) => document.getElementById(id)?.textContent || '').join(' ').trim()
        return el?.getAttribute('aria-label') || by || el?.labels?.[0]?.textContent || el?.textContent?.trim().slice(0, 30) || ''
      })
    )
  }
  for (const want of ['Mine', 'Projects', 'Search artifacts by title', 'All', 'Decks', 'Q3 revenue review', 'Delete “Q3 revenue review”']) expect([...seen].some((s) => s === want || s.includes(want))).toBe(true)
  await ctx.close()
})

for (const [name, variant] of [['desktop', DESKTOP], ['mobile', MOBILE]]) {
  test(`axe: no WCAG 2 A/AA violation on the tab (${name}, dark), list and delete dialog`, async ({ browser, baseURL }) => {
    const server = makeServer()
    const { ctx, page } = await open(browser, baseURL, server, variant)
    if (variant.mobile) await page.getByRole('button', { name: 'Open menu' }).click()
    await page.getByRole('button', { name: 'Artifacts', exact: true }).click()
    await expect(cards(page)).toHaveCount(6)
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'))
    await shot(page, `after-${name}-list`)
    let res = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
    expect(res.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' | ')}`)).toEqual([])
    await page.getByRole('button', { name: /^Delete/ }).first().focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('alertdialog')).toBeVisible()
    res = await new AxeBuilder({ page }).include('[role="alertdialog"]').withTags(['wcag2a', 'wcag2aa']).analyze()
    expect(res.violations.map((v) => v.id)).toEqual([])
    await ctx.close()
  })
}

test('the tab has no horizontal overflow at 390 px and 1280x640', async ({ browser, baseURL }) => {
  const server = makeServer()
  for (const [variant, size] of [[MOBILE, { width: 390, height: 600 }], [DESKTOP, { width: 1280, height: 640 }]]) {
    const { ctx, page } = await open(browser, baseURL, server, variant)
    await page.setViewportSize(size)
    if (variant.mobile) await page.getByRole('button', { name: 'Open menu' }).click()
    await page.getByRole('button', { name: 'Artifacts', exact: true }).click()
    await expect(cards(page)).toHaveCount(6)
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(over).toBeLessThanOrEqual(0)
    await ctx.close()
  }
})

for (const [tag, locale, nav, heading] of [['pt-BR', 'pt-BR', 'Artefatos', 'Artefatos'], ['es', 'es-ES', 'Artefactos', 'Artefactos']]) {
  test(`i18n: the tab speaks ${tag} (sidebar entry, title, filters, empty state)`, async ({ browser, baseURL }) => {
    const server = makeServer({ mine: [] })
    const ctx = await browser.newContext({ locale, timezoneId: 'UTC', colorScheme: 'dark', viewport: { width: 1440, height: 900 } })
    await ctx.addInitScript(() => localStorage.setItem('prism-theme', 'dark'))
    const page = await ctx.newPage()
    await server.install(page)
    await page.goto(`${baseURL}/#/chat`)
    await page.getByRole('button', { name: nav, exact: true }).click()
    await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible()
    await expect(page.getByRole('searchbox')).toBeVisible()
    await expect(page.locator('main')).not.toContainText('artifacts.')
    await shot(page, `after-${tag}-empty`)
    await ctx.close()
  })
}
