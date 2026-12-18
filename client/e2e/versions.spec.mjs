// versioning-v4: the studio version UI end to end (design-versioning.md §4.8, the V2 and V3 rulings): the version panel and the read-only view of an older version,
// Save version and Restore with If-Match, the lock banner (turn events, a 409 busy and the /state poll), the chat card badge and the live "edit refused" notice.
// The versions API is served from page.route with a small stateful model, so nothing here reaches the fixture server without a recording.
import { test, expect } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import AxeBuilder from '@axe-core/playwright'
import { loadFixtures, contextOptions, FETCH_SHIM, AXE_TAGS } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const SHOTS = process.env.E2E_SHOTS // a directory: the light/dark, pt/en/es screenshots of the PR land here
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const sessionBlocks = JSON.parse(fx.routes[`GET /api/sessions/${ids.s1}/messages`].body).messages.find((m) => m.id === '60').blocks
const deckBlock = sessionBlocks.find((b) => b.type === 'deck-html')
const slide = (title) => `<section style="width:1280px;height:720px;background:#0B2026;color:#fff;font-family:Inter,system-ui;padding:96px;box-sizing:border-box"><h1 style="font-size:76px">${title}</h1></section>`
const V1 = [slide('Version one alpha'), slide('Version one beta')]

/** A deck whose head is v3 with a draft on top, and sealed v1..v3. Stateful: PATCH, save version and restore move it. */
function freshModel(over = {}) {
  return {
    head: { id: ids.deck, sessionId: ids.s1, title: deckBlock.title, slides: [...deckBlock.slides], meta: { format: 'html' }, revision: 7 },
    versionNo: 3,
    draft: true,
    phase: 'idle',
    retryAfterMs: undefined,
    versions: {
      1: { versionNo: 1, title: 'First cut', source: 'chat_create', createdBy: 'ana@example.com', createdAt: new Date(Date.now() - 3 * 3600e3).toISOString(), sealed: true, review: 'none', baseVersionNo: null, bytes: 900, content: { slides: V1, meta: { format: 'html' } } },
      2: { versionNo: 2, title: 'Second', source: 'studio_save', createdBy: 'ana@example.com', createdAt: new Date(Date.now() - 2 * 3600e3).toISOString(), sealed: true, review: 'incomplete', baseVersionNo: 1, bytes: 950, content: { slides: [V1[0]], meta: { format: 'html' } } },
      3: { versionNo: 3, title: deckBlock.title, source: 'chat_edit', createdBy: 'ana@example.com', createdAt: new Date(Date.now() - 600e3).toISOString(), sealed: true, review: 'passed', baseVersionNo: 2, bytes: 1200, content: { slides: deckBlock.slides, meta: { format: 'html' } } },
    },
    calls: [],
    patches: [],
    busyOn: null,
    ...over,
  }
}

async function routeVersions(ctx, m) {
  const A = `**/api/artifacts/deck/${ids.deck}`
  await ctx.route(`**/api/decks/${ids.deck}`, async (route) => {
    const req = route.request()
    if (req.method() === 'PATCH') {
      const body = req.postDataJSON()
      m.patches.push({ baseRevision: body.baseRevision })
      if (m.busyOn === 'patch') return route.fulfill({ status: 409, json: { code: 'deck_busy', error: 'busy', phase: 'generating', retryAfterMs: 1000 } })
      if (body.baseRevision != null && body.baseRevision !== m.head.revision) return route.fulfill({ status: 409, json: { code: 'deck_conflict', error: 'conflict', deck: m.head } })
      m.head = { ...m.head, ...body, revision: m.head.revision + 1 }
      m.draft = true
      return route.fulfill({ json: { deck: m.head } })
    }
    return route.fulfill({ json: { deck: m.head } })
  })
  await ctx.route(`${A}/state`, (route) =>
    route.fulfill({ json: { phase: m.phase, phaseUntil: null, versionNo: m.versionNo, revision: m.head.revision, draft: m.draft, ...(m.phase !== 'idle' ? { retryAfterMs: 1500 } : {}) } }),
  )
  await ctx.route(`${A}/versions`, async (route) => {
    const req = route.request()
    if (req.method() === 'POST') {
      m.calls.push({ what: 'save', ifMatch: req.headers()['if-match'], lang: req.headers()['accept-language'] })
      if (m.busyOn === 'save') return route.fulfill({ status: 409, json: { code: 'deck_busy', phase: 'reviewing', retryAfterMs: 1500, message: 'busy' } })
      if (!m.draft) return route.fulfill({ json: { versionNo: m.versionNo, revision: m.head.revision, created: false } })
      m.versionNo += 1
      m.draft = false
      m.head.revision += 1
      m.versions[m.versionNo] = { ...m.versions[3], versionNo: m.versionNo, source: 'draft_seal', title: m.head.title, content: { slides: m.head.slides, meta: { format: 'html' } } }
      return route.fulfill({ json: { versionNo: m.versionNo, revision: m.head.revision, created: true } })
    }
    const items = Object.values(m.versions).sort((a, b) => b.versionNo - a.versionNo).map(({ content, ...meta }) => meta)
    return route.fulfill({ json: { items, draft: m.draft, phase: m.phase, nextCursor: null } })
  })
  await ctx.route(`${A}/versions/**`, async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const parts = url.pathname.split('/')
    const n = Number(parts[parts.indexOf('versions') + 1])
    const tail = parts.slice(parts.indexOf('versions') + 2).join('/')
    if (tail === 'restore') {
      m.calls.push({ what: 'restore', n, ifMatch: req.headers()['if-match'] })
      if (m.busyOn === 'restore') return route.fulfill({ status: 409, json: { code: 'deck_busy', phase: 'generating', retryAfterMs: 1500, message: 'busy' } })
      if (m.draft) {
        m.versionNo += 1
        m.versions[m.versionNo] = { ...m.versions[3], versionNo: m.versionNo, source: 'draft_seal' }
      }
      m.versionNo += 1
      m.draft = false
      m.head = { ...m.head, slides: m.versions[n].content.slides, revision: m.head.revision + 2 }
      m.versions[m.versionNo] = { ...m.versions[n], versionNo: m.versionNo, source: 'restore' }
      return route.fulfill({ json: { versionNo: m.versionNo, revision: m.head.revision, created: true } })
    }
    if (tail === 'export') {
      m.calls.push({ what: 'export', n, body: req.postDataJSON(), lang: req.headers()['accept-language'] })
      return route.fulfill({ status: 200, contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', body: 'PK' })
    }
    const v = m.versions[n]
    return v ? route.fulfill({ json: { kind: 'deck', artifactId: ids.deck, ...v } }) : route.fulfill({ status: 404, json: { code: 'version_not_found' } })
  })
}

// the turn stream hands its artifact frames to the studios as window events (lib/artifactEvents.ts): the tests inject the same events
const EMIT = `window.emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }))`

// a /api/chat stream the test feeds by hand
const HELD_STREAM = String.raw`(() => {
  const orig = window.fetch.bind(window)
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (/\/api\/chat$/.test(url)) {
      let ctrl
      const body = new ReadableStream({ start(c) { ctrl = c } })
      const enc = new TextEncoder()
      window.__held = { send: (o) => ctrl.enqueue(enc.encode('data: ' + JSON.stringify(o) + '\n\n')), end: () => ctrl.close() }
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
    return orig(input, init)
  }
})()`

async function open(browser, { theme = 'dark', locale = 'en-US', model = freshModel(), held = false, cardVersion } = {}) {
  const ctx = await browser.newContext({ ...contextOptions({ theme, mobile: false, locale }) })
  await ctx.addInitScript((th) => {
    try { localStorage.setItem('prism-theme', th) } catch {}
  }, theme)
  await ctx.addInitScript(FETCH_SHIM)
  await ctx.addInitScript(EMIT)
  if (held) await ctx.addInitScript(HELD_STREAM)
  await routeVersions(ctx, model)
  if (cardVersion != null) {
    // the chat card of an older answer: the deck block carries the version it was stamped with
    await ctx.route(`**/api/sessions/${ids.s1}/messages`, async (route) => {
      const r = await route.fetch()
      const body = await r.json()
      for (const msg of body.messages) for (const b of msg.blocks || []) if (b.type === 'deck-html') b.versionNo = cardVersion
      return route.fulfill({ response: r, json: body })
    })
  }
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  return { ctx, page, errors, model }
}

async function openDeckStudio(page, baseURL) {
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const btn = page.locator('[data-artifact-card="deck"] [data-card-primary]').first() // by role of the card, not by its (localized) label
  await btn.waitFor()
  await btn.scrollIntoViewIfNeeded()
  await btn.click()
  const root = page.locator('[data-studio="deck"]')
  await root.waitFor()
  await root.locator('iframe').first().waitFor()
  await page.waitForTimeout(400)
  return root
}
const openPanel = async (root) => {
  await root.locator('[data-versions-toggle]').click()
  await expect(root.locator('[data-versions-panel]')).toBeVisible()
}
const shot = async (page, name) => {
  if (!SHOTS) return
  await page.waitForTimeout(600) // the slide iframes paint after the studio's fade-in
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

for (const theme of ['light', 'dark']) {
  test(`the version panel lists the versions and opens one read-only, in the same renderer (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, { theme })
    const root = await openDeckStudio(page, baseURL)
    await openPanel(root)
    await expect(root.locator('[data-version-row="draft"]')).toBeVisible()
    for (const n of [1, 2, 3]) await expect(root.locator(`[data-version-row="${n}"]`)).toBeVisible()
    await expect(root.locator('[data-version-row="2"]')).toContainText('Review incomplete')
    await shot(page, `panel-${theme}-en`)
    await root.locator('[data-version-row="1"] button').click()
    const bar = root.locator('[data-version-viewing="1"]')
    await expect(bar).toContainText('Viewing v1')
    await expect(bar.getByRole('button', { name: 'Restore' })).toBeVisible()
    await expect(bar.getByRole('button', { name: 'Export' })).toBeVisible()
    // v1 has two slides, the head three: the rail shows the version
    await expect(root.getByRole('button', { name: /^Slide \d/ })).toHaveCount(2)
    // every edit affordance is off; navigation and Present stay
    await expect(root.getByRole('button', { name: 'Add slide' })).toBeDisabled()
    await expect(root.getByRole('button', { name: 'Delete slide' })).toBeDisabled()
    await expect(root.getByRole('textbox', { name: 'Presentation title' })).toHaveAttribute('readonly', '')
    await expect(root.locator('[data-studio-ai-panel]')).toHaveCount(0)
    await expect(root.locator('[data-studio-present]')).toBeEnabled()
    await root.getByRole('button', { name: 'Slide 2' }).click()
    await expect(root.getByText('Slide 2 of 2').first()).toBeVisible()
    await shot(page, `viewing-${theme}-en`)
    await bar.getByRole('button', { name: 'Back to the current version' }).click()
    await expect(root.getByRole('button', { name: /^Slide \d/ })).toHaveCount(3)
    await expect(root.locator('[data-version-viewing]')).toHaveCount(0)
    expect(errors).toEqual([])
    await ctx.close()
  })
}

test('opening a version never writes: no PATCH, and the head keeps its revision', async ({ browser, baseURL }) => {
  const { ctx, page, model } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await openPanel(root)
  await root.locator('[data-version-row="1"] button').click()
  await expect(root.locator('[data-version-viewing="1"]')).toBeVisible()
  await page.waitForTimeout(1200) // longer than the 500 ms autosave debounce
  expect(model.patches).toEqual([])
  expect(model.head.revision).toBe(7)
  await ctx.close()
})

test('Save version is enabled only with a draft, sends If-Match and Accept-Language, and a double click makes one version', async ({ browser, baseURL }) => {
  const { ctx, page, model } = await open(browser, { locale: 'es-ES' })
  const root = await openDeckStudio(page, baseURL)
  await openPanel(root)
  const save = root.locator('[data-version-save]')
  await expect(save).toBeEnabled()
  await save.dblclick()
  await expect(page.getByText('v4 guardada')).toBeVisible()
  expect(model.calls.filter((c) => c.what === 'save')).toHaveLength(1)
  expect(model.calls[0].ifMatch).toBe('7')
  expect(model.calls[0].lang).toBe('es')
  await expect(save).toBeDisabled() // no draft any more
  await ctx.close()
})

test('Save version with nothing to seal (created:false) shows no toast', async ({ browser, baseURL }) => {
  const { ctx, page, model } = await open(browser, { model: freshModel({ draft: true }) })
  const root = await openDeckStudio(page, baseURL)
  await openPanel(root)
  model.draft = false // another tab sealed it between the state read and the click
  await root.locator('[data-version-save]').click({ force: true })
  await page.waitForTimeout(500)
  await expect(page.getByText(/v\d+ saved/)).toHaveCount(0)
  await ctx.close()
})

test('Restore asks first, saves the draft as a version before, and the next autosave is based on the new revision (no conflict)', async ({ browser, baseURL }) => {
  const { ctx, page, model } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await openPanel(root)
  await root.locator('[data-version-row="1"] button').click()
  await root.locator('[data-version-restore]').click()
  const dialog = page.getByRole('alertdialog', { name: 'Restore v1?' })
  await expect(dialog).toContainText('The current draft will be saved as a version first.')
  await shot(page, 'restore-confirm-dark-en')
  await dialog.getByRole('button', { name: 'Restore' }).click()
  await expect(page.getByText('v1 restored as v5')).toBeVisible()
  expect(model.calls.find((c) => c.what === 'restore')).toMatchObject({ n: 1, ifMatch: '7' })
  await expect(root.locator('[data-version-viewing]')).toHaveCount(0)
  await expect(root.getByRole('button', { name: /^Slide \d/ })).toHaveCount(2)
  // an edit after the restore autosaves on the restore's revision and answers 200, not 409
  await root.getByRole('textbox', { name: 'Presentation title' }).fill('Renamed after restore')
  await expect.poll(() => model.patches.length).toBeGreaterThan(0)
  expect(model.patches.at(-1).baseRevision).toBe(model.head.revision - 1)
  await expect(page.getByRole('alertdialog', { name: /changed elsewhere/i })).toHaveCount(0)
  await ctx.close()
})

test('Restore is hidden on the version that equals a clean head', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, { model: freshModel({ draft: false }) })
  const root = await openDeckStudio(page, baseURL)
  await openPanel(root)
  await root.locator('[data-version-row="3"] button').click()
  await expect(root.locator('[data-version-viewing]')).toHaveCount(0) // the head itself: nothing to open
  await root.locator('[data-version-row="2"] button').click()
  await expect(root.locator('[data-version-restore]')).toBeVisible()
  await ctx.close()
})

test('Restore under another holder\'s lease (409 busy) enters the lock state and writes nothing', async ({ browser, baseURL }) => {
  const { ctx, page, model } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await openPanel(root)
  await root.locator('[data-version-row="1"] button').click()
  model.busyOn = 'restore'
  await root.locator('[data-version-restore]').click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Restore' }).click()
  await expect(root.locator('[data-version-lock="generating"]')).toBeVisible()
  expect(model.versionNo).toBe(3)
  expect(model.head.revision).toBe(7)
  expect(model.calls.filter((c) => c.what === 'restore')).toHaveLength(1) // never looped
  await ctx.close()
})

test('the /state poll unlocks the studio once the lease ends, and an unchanged revision needs no reload', async ({ browser, baseURL }) => {
  const { ctx, page, model } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await openPanel(root)
  model.busyOn = 'save'
  await root.locator('[data-version-save]').click()
  await expect(root.locator('[data-version-lock="reviewing"]')).toBeVisible()
  await expect(root.getByRole('button', { name: 'Add slide' })).toBeDisabled()
  model.busyOn = null
  model.phase = 'idle'
  await expect(root.locator('[data-version-lock]')).toHaveCount(0, { timeout: 15_000 })
  await expect(root.getByRole('button', { name: 'Add slide' })).toBeEnabled()
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`the turn's artifact_phase locks the studio (navigation and Present stay) and artifact_version unlocks it with a toast (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page, model, errors } = await open(browser, { theme })
    const root = await openDeckStudio(page, baseURL)
    await page.evaluate((id) => emit('prism:artifact-phase', { artifactKind: 'deck', artifactId: id, phase: 'generating' }), ids.deck)
    const banner = root.locator('[data-version-lock="generating"]')
    await expect(banner).toContainText('Generating…')
    await expect(root.getByRole('button', { name: 'Add slide' })).toBeDisabled()
    await expect(root.getByRole('button', { name: 'Duplicate slide' })).toBeDisabled()
    await expect(root.getByRole('textbox', { name: 'Presentation title' })).toHaveAttribute('readonly', '')
    await expect(root.locator('[data-studio-ai-panel]')).toHaveCount(0)
    await expect(root.locator('[data-studio-present]')).toBeEnabled()
    await root.getByRole('button', { name: 'Slide 2' }).click() // navigation stays
    await expect(root.getByText('Slide 2 of 3').first()).toBeVisible()
    await shot(page, `lock-generating-${theme}-en`)
    await page.evaluate((id) => emit('prism:artifact-phase', { artifactKind: 'deck', artifactId: id, phase: 'reviewing' }), ids.deck)
    await expect(root.locator('[data-version-lock="reviewing"]')).toContainText('Reviewing the deck visually')
    // the commit lands: the lease ended with it, so the studio unlocks on artifact_version (no wait for idle) and reloads the head
    model.versionNo = 5
    model.head = { ...model.head, revision: 12 }
    await page.evaluate((id) => emit('prism:artifact-version', { artifactKind: 'deck', artifactId: id, versionNo: 5, source: 'chat_edit' }), ids.deck)
    await expect(root.locator('[data-version-lock]')).toHaveCount(0)
    await expect(page.getByText('v5 created by the chat')).toBeVisible()
    await expect(root.getByRole('button', { name: 'Add slide' })).toBeEnabled()
    expect(errors).toEqual([])
    await ctx.close()
  })
}

test('QA RED: a version lock does not consume the HTML editor undo shortcut', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await root.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(root.getByRole('tablist', { name: 'Editor side panel' })).toBeVisible()
  await page.evaluate((id) => emit('prism:artifact-phase', { artifactKind: 'deck', artifactId: id, phase: 'reviewing' }), ids.deck)
  await expect(root.locator('[data-version-lock="reviewing"]')).toBeVisible()
  await expect(root.locator('[inert]')).not.toHaveCount(0)
  const consumed = await root.evaluate((studio) => {
    const stage = studio.querySelector('[data-deck-stage]')
    return ['z', 'v'].map((key) => {
      const event = new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true })
      stage.dispatchEvent(event)
      return event.defaultPrevented
    })
  })
  await page.evaluate((id) => emit('prism:artifact-version', { artifactKind: 'deck', artifactId: id, versionNo: 2, source: 'chat_edit' }), ids.deck)
  await expect(root.locator('[data-version-lock]')).toHaveCount(0)
  await expect(root.locator('[inert]')).toHaveCount(0)
  expect(consumed).toEqual([false, false])
  await ctx.close()
})

test('QA RED: a version lock removes the selected element AI quick actions', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await root.getByRole('button', { name: 'Edit', exact: true }).click()
  await root.getByRole('tablist', { name: 'Editor side panel' }).getByRole('tab', { name: 'Layers' }).click()
  const rows = root.getByRole('tabpanel').getByRole('treeitem')
  await rows.nth(1).click()
  const quick = root.getByRole('toolbar', { name: 'Quick actions for the selection' })
  await expect(quick).toBeVisible()
  await page.evaluate((id) => emit('prism:artifact-phase', { artifactKind: 'deck', artifactId: id, phase: 'reviewing' }), ids.deck)
  await expect(root.locator('[data-version-lock="reviewing"]')).toBeVisible()
  const blocked = await root.locator('[data-quick-actions]').evaluateAll((elements) =>
    elements.length === 0 || elements.every((el) => el.closest('[inert]') || [...el.querySelectorAll('button')].every((button) => button.disabled)),
  )
  expect(blocked).toBe(true)
  await ctx.close()
})

test('QA RED: a version lock makes an active document editor read-only', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const block = sessionBlocks.find((b) => b.type === 'document')
  await ctx.route(`**/api/documents/${ids.doc}`, (route) =>
    route.fulfill({ json: { document: { id: ids.doc, title: block.title, markdown: block.markdown, revision: 1 } } }),
  )
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const card = page.locator('[data-artifact-card="document"]').first()
  await card.locator('[data-card-primary]').click()
  const root = page.locator('[data-studio="doc"]')
  await root.getByRole('button', { name: 'Edit' }).click()
  await expect(root.getByRole('button', { name: 'Save' })).toBeEnabled()
  await page.evaluate((id) => emit('prism:artifact-phase', { artifactKind: 'document', artifactId: id, phase: 'reviewing' }), ids.doc)
  await expect(root.locator('[data-version-lock="reviewing"]')).toBeVisible()
  await expect(root.getByRole('button', { name: 'Save' })).toBeDisabled()
  await ctx.close()
})

test('a phase of another artifact does not lock this studio', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await page.evaluate(() => emit('prism:artifact-phase', { artifactKind: 'deck', artifactId: 99999, phase: 'generating' }))
  await page.waitForTimeout(300)
  await expect(root.locator('[data-version-lock]')).toHaveCount(0)
  await ctx.close()
})

test('exporting an older version posts the paint-ops of THAT version to its own route, never the head\'s', async ({ browser, baseURL }) => {
  const { ctx, page, model } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await openPanel(root)
  await root.locator('[data-version-row="1"] button').click()
  const download = page.waitForEvent('download')
  await root.locator('[data-version-export]').click()
  await download
  const call = model.calls.find((c) => c.what === 'export')
  expect(call.n).toBe(1)
  expect(call.body.slides).toHaveLength(2) // v1's two slides, not the head's three
  const texts = JSON.stringify(call.body.slides)
  expect(texts).toContain('Version one alpha')
  expect(texts).not.toContain('Revenue grew')
  expect(call.lang).toBe('en')
  await ctx.close()
})

test('QA RED: a legacy superseded chat card offers the current artifact', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  await ctx.route(`**/api/artifacts/deck/${ids.deck}/state`, (route) =>
    route.fulfill({ json: { phase: 'idle', phaseUntil: null, versionNo: 1, revision: 1, draft: false, supersededBy: '10' } }),
  )
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const card = page.locator('[data-artifact-card="deck"]').first()
  await expect(card.getByRole('button', { name: 'Old copy · open the current one' })).toBeVisible()
  await ctx.close()
})

test('QA RED: a version event refreshes a badge after an old state read is in flight', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, { cardVersion: 1 })
  let releaseFirst
  let markFirstStarted
  const gate = new Promise((resolve) => { releaseFirst = resolve })
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve })
  let calls = 0
  await ctx.route(`**/api/artifacts/deck/${ids.deck}/state`, async (route) => {
    calls++
    if (calls === 1) {
      markFirstStarted()
      await gate
      return route.fulfill({ json: { phase: 'idle', phaseUntil: null, versionNo: 1, revision: 1, draft: false } })
    }
    return route.fulfill({ json: { phase: 'idle', phaseUntil: null, versionNo: 2, revision: 2, draft: false } })
  })
  try {
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const badge = page.locator('[data-artifact-card="deck"] [data-version-badge="1"]').first()
    await firstStarted
    await page.evaluate((id) => emit('prism:artifact-version', { artifactKind: 'deck', artifactId: id, versionNo: 2, source: 'chat_edit' }), ids.deck)
    releaseFirst()
    await expect(badge.getByRole('button', { name: 'See current version (v2)' })).toBeVisible()
  } finally {
    releaseFirst()
    await ctx.close()
  }
})

test('the chat card shows its version and, when the head moved on, opens that version or the current one', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, { cardVersion: 1 })
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const badge = page.locator('[data-artifact-card="deck"] [data-version-badge="1"]').first()
  await expect(badge).toBeVisible()
  await expect(badge.getByRole('button', { name: 'v1' })).toBeVisible()
  await expect(badge.getByRole('button', { name: 'See current version (v3)' })).toBeVisible()
  await badge.scrollIntoViewIfNeeded()
  await shot(page, 'card-badge-dark-en')
  await badge.getByRole('button', { name: 'v1' }).click()
  const root = page.locator('[data-studio="deck"]')
  await expect(root.locator('[data-version-viewing="1"]')).toBeVisible()
  await root.locator('[data-studio-close]').click()
  await badge.getByRole('button', { name: 'See current version (v3)' }).click()
  await expect(root).toBeVisible()
  await expect(root.locator('[data-version-viewing]')).toHaveCount(0)
  await ctx.close()
})

test('a card on the current version shows only its badge', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, { cardVersion: 3 })
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const badge = page.locator('[data-artifact-card="deck"] [data-version-badge="3"]').first()
  await expect(badge).toBeVisible()
  await expect(badge.getByRole('button')).toHaveCount(0)
  await ctx.close()
})

for (const [locale, text] of [
  ['en-US', 'I did not change this artifact: it is being edited right now (in visual review). Nothing was changed.'],
  ['pt-BR', 'Não alterei este artefato: ele está sendo editado agora (em revisão visual). Nada foi mudado.'],
  ['es-ES', 'No cambié este artefacto: se está editando ahora (en revisión visual). No se cambió nada.'],
]) {
  test(`a refused chat edit shows one live notice, and the stored answer replaces it (${locale})`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, { held: true, locale })
    await page.goto(`${baseURL}/#/chat`)
    // Enter sends: the Send button's title is localized, this test runs in pt and es too
    await page.locator('textarea').first().fill('troque o slide 3')
    await page.locator('textarea').first().press('Enter')
    await page.waitForFunction(() => !!window.__held)
    await page.evaluate((sid) => window.__held.send({ type: 'meta', sessionId: sid, isNew: true }), ids.s2)
    const refused = { type: 'artifact_edit_refused', artifactKind: 'deck', artifactId: ids.deck, reason: 'busy', phase: 'reviewing', retryAfterMs: 5000 }
    await page.evaluate((e) => { window.__held.send(e); window.__held.send(e) }, refused) // a duplicate is one notice
    const live = page.locator('[data-edit-refused="busy"]')
    await expect(live).toHaveCount(1)
    await expect(live).toContainText(text)
    if (locale === 'en-US') await shot(page, 'refused-dark-en')
    if (locale === 'pt-BR') await shot(page, 'refused-dark-pt')
    if (locale === 'es-ES') await shot(page, 'refused-dark-es')
    // the stored content carries the same sentence as text: the live element is gone, the sentence shows once
    await page.evaluate((c) => window.__held.send({ type: 'blocks', blocks: [], content: c }), `Tentei.\n\n${text}`)
    await expect(live).toHaveCount(0)
    await expect(page.getByText(text)).toHaveCount(1)
    expect(errors).toEqual([])
    await ctx.close()
  })
}

// The CI flake of the test above, made deterministic: the composer is usable while the boot's first loads are in flight, so the user can type AND send before they settle.
// Typing then lost the draft (the boot opened "a new chat" over it), and a send then lost the streaming answer (the same reset ran under the stream), so the refusal had no bubble.
test('a turn sent before the first load settles keeps its stream: the refusal notice still shows', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser, { held: true })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let listed = false
  await ctx.route(/\/api\/sessions(\?.*)?$/, async (route) => {
    await gate
    listed = true
    await route.fallback()
  })
  try {
    await page.goto(`${baseURL}/#/chat`)
    await page.locator('textarea').first().fill('troque o slide 3')
    await page.locator('textarea').first().press('Enter')
    await page.waitForFunction(() => !!window.__held) // the stream is open while the boot is still waiting for the list
    release()
    await expect.poll(() => listed).toBe(true)
    await expect(page.getByText('Ambiente local de demonstração').first()).toBeVisible() // the boot reached applyRoute (the next microtask after the list)
    await page.evaluate((sid) => window.__held.send({ type: 'meta', sessionId: sid, isNew: true }), ids.s2)
    await page.evaluate((e) => window.__held.send(e), { type: 'artifact_edit_refused', artifactKind: 'deck', artifactId: ids.deck, reason: 'busy', phase: 'reviewing', retryAfterMs: 5000 })
    await expect(page.locator('[data-edit-refused="busy"]')).toHaveCount(1)
    expect(errors).toEqual([])
  } finally {
    release()
    await ctx.close()
  }
})

// the PR's screenshots: the panel with a version open, and the lock banner, in light and dark, in pt, en and es (only when E2E_SHOTS names a directory)
for (const [locale, lang] of [['pt-BR', 'pt'], ['en-US', 'en'], ['es-ES', 'es']]) {
  for (const theme of ['light', 'dark']) {
    test(`screenshots: panel, viewing and lock (${theme}, ${lang})`, async ({ browser, baseURL }) => {
      test.skip(!SHOTS, 'set E2E_SHOTS to a directory to write the screenshots')
      const { ctx, page } = await open(browser, { theme, locale })
      const root = await openDeckStudio(page, baseURL)
      await openPanel(root)
      await root.locator('[data-version-row="1"] button').click()
      await expect(root.locator('[data-version-viewing="1"]')).toBeVisible()
      await shot(page, `viewing-${theme}-${lang}`)
      await root.locator('[data-version-back]').click()
      await page.evaluate((id) => emit('prism:artifact-phase', { artifactKind: 'deck', artifactId: id, phase: 'reviewing' }), ids.deck)
      await expect(root.locator('[data-version-lock="reviewing"]')).toBeVisible()
      await shot(page, `lock-reviewing-${theme}-${lang}`)
      await ctx.close()
    })
  }
}

// The visual check of an exported old version (the V3 ruling): a deck edited up to v3, then v1 exported as .pptx from the client's paint-ops. This test only RECORDS the
// ops the client posts (for v1 to its version route, for the head to the head route), in light and dark, with a DS that has its own fonts and embedFonts on; a script
// renders both with renderPptxFromOps and the PNGs are looked at. Skipped unless E2E_OPS_DIR names a directory and E2E_FONT_DIR the DS's font folder.
const OPS_DIR = process.env.E2E_OPS_DIR
const FONT_DIR = process.env.E2E_FONT_DIR
for (const theme of ['light', 'dark']) {
  test(`visual: v1's .pptx ops come from v1, not the head (${theme}, DS fonts, embedFonts)`, async ({ browser, baseURL }) => {
    test.skip(!OPS_DIR || !FONT_DIR, 'set E2E_OPS_DIR and E2E_FONT_DIR to record the ops of the visual check')
    mkdirSync(OPS_DIR, { recursive: true })
    const face = (file, weight) => ({ family: 'DM Sans', weight, style: 'normal', dataUrl: `data:font/ttf;base64,${readFileSync(`${FONT_DIR}/${file}`).toString('base64')}` })
    const fontAssets = [face('dm-sans-regular.ttf', '400'), face('dm-sans-bold.ttf', '700')]
    const dsFont = (h) => h.replace(/font-family:Inter,system-ui/g, "font-family:'DM Sans',system-ui")
    const original = deckBlock.slides.map(dsFont)
    // the head moved on from v1: other words, another background
    const edited = original.map((h) => h.replace(/Revenue grew/g, 'EDITED IN V3: revenue fell').replace(/background:#0B2026/g, 'background:#5B1A8F').replace(/Where the growth came from/g, 'EDITED IN V3'))
    const model = freshModel()
    model.head.slides = edited
    model.versions[1].content = { slides: original, meta: { format: 'html' } }
    model.versions[3].content = { slides: edited, meta: { format: 'html' } }
    const { ctx, page } = await open(browser, { theme, model })
    const posted = {}
    await ctx.route('**/api/deck-templates/selected', (route) => {
      const hit = JSON.parse(fx.routes['GET /api/deck-templates/selected'].body)
      return route.fulfill({ json: { template: { ...hit.template, fontAssets } } })
    })
    await ctx.route(`**/api/decks/${ids.deck}/export-html`, (route) => {
      posted.head = route.request().postDataJSON()
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: 'PK' })
    })
    const root = await openDeckStudio(page, baseURL)
    // the head, exported from the open editor
    await root.locator('[data-studio-export]').click()
    let dl = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: /brand|marca/i }).click()
    await dl
    // v1, from the version panel: the ops are extracted from v1's rendered slides
    await openPanel(root)
    await root.locator('[data-version-row="1"] button').click()
    await expect(root.locator('[data-version-viewing="1"]')).toBeVisible()
    await root.locator('[data-studio-export]').click()
    dl = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: /brand|marca/i }).click()
    await dl
    posted.v1 = model.calls.find((c) => c.what === 'export' && c.n === 1)?.body
    expect(posted.v1.embedFonts).toBe(true)
    expect(posted.head.embedFonts).toBe(true)
    expect(JSON.stringify(posted.v1.slides)).not.toContain('EDITED IN V3')
    expect(JSON.stringify(posted.head.slides)).toContain('EDITED IN V3')
    writeFileSync(`${OPS_DIR}/v1-${theme}.json`, JSON.stringify(posted.v1))
    writeFileSync(`${OPS_DIR}/head-${theme}.json`, JSON.stringify(posted.head))
    await ctx.close()
  })
}

for (const theme of ['light', 'dark']) {
  test(`axe is clean with the version panel, the viewing bar and the lock banner open (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, { theme })
    const root = await openDeckStudio(page, baseURL)
    await openPanel(root)
    await root.locator('[data-version-row="2"] button').click()
    await expect(root.locator('[data-version-viewing="2"]')).toBeVisible()
    await page.evaluate((id) => emit('prism:artifact-phase', { artifactKind: 'deck', artifactId: id, phase: 'reviewing' }), ids.deck)
    await expect(root.locator('[data-version-lock="reviewing"]')).toBeVisible()
    const res = await new AxeBuilder({ page }).include('[data-studio="deck"]').exclude('iframe').withTags(AXE_TAGS).analyze()
    expect(res.violations.map((x) => `${x.id} (${x.nodes.length}): ${x.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([])
    await ctx.close()
  })
}

// ---- QA round 1 (B1, B3): the lock reaches every edit path; a stale /state answer never overrides newer news ---------------------------------------------------

test('a /state answer issued before a newer lock event never unlocks the studio', async ({ browser, baseURL }) => {
  const { ctx, page, model } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await openPanel(root)
  let armed = false
  let held = false
  let release
  let started
  const gate = new Promise((r) => (release = r))
  const startedP = new Promise((r) => (started = r))
  await ctx.route(`**/api/artifacts/deck/${ids.deck}/state`, async (route) => {
    if (armed && !held) {
      held = true
      started()
      await gate // the poll's read: issued while the lock is a busy answer, resolving after a newer event
      return route.fulfill({ json: { phase: 'idle', phaseUntil: null, versionNo: 3, revision: model.head.revision, draft: true } })
    }
    return route.fulfill({ json: { phase: 'reviewing', phaseUntil: null, versionNo: 3, revision: model.head.revision, draft: true, retryAfterMs: 60_000 } })
  })
  model.busyOn = 'save'
  await root.locator('[data-version-save]').click()
  await expect(root.locator('[data-version-lock="reviewing"]')).toBeVisible()
  armed = true
  await startedP // the first poll tick (2 s) is in flight
  await page.evaluate((id) => emit('prism:artifact-phase', { artifactKind: 'deck', artifactId: id, phase: 'generating' }), ids.deck)
  await expect(root.locator('[data-version-lock="generating"]')).toBeVisible()
  release() // the stale "idle" lands now
  await page.waitForTimeout(600)
  await expect(root.locator('[data-version-lock="generating"]')).toBeVisible()
  await ctx.close()
})

test('the lock does not consume Cmd+V either, and arrows keep navigating slides while the editor is locked', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const root = await openDeckStudio(page, baseURL)
  await root.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.evaluate((id) => emit('prism:artifact-phase', { artifactKind: 'deck', artifactId: id, phase: 'generating' }), ids.deck)
  await expect(root.locator('[data-version-lock="generating"]')).toBeVisible()
  const out = await root.evaluate((studio) => {
    const stage = studio.querySelector('[data-deck-stage]')
    const fire = (key, opts = {}) => {
      const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts })
      stage.dispatchEvent(e)
      return e.defaultPrevented
    }
    return { cmdX: fire('x', { metaKey: true }), cmdD: fire('d', { metaKey: true }), del: fire('Delete'), next: fire('ArrowRight') }
  })
  expect(out).toMatchObject({ cmdX: false, cmdD: false, del: false })
  expect(out.next).toBe(true) // navigation is the one thing the lock leaves on
  await expect(root.getByText('Slide 2 of 3').first()).toBeVisible()
  await ctx.close()
})

test('an unlock keeps typed-but-unsaved document edits instead of reloading over them', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const block = sessionBlocks.find((b) => b.type === 'document')
  await ctx.route(`**/api/documents/${ids.doc}`, (route) => route.fulfill({ json: { document: { id: ids.doc, title: block.title, markdown: block.markdown, revision: 1 } } }))
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  await page.locator('[data-artifact-card="document"] [data-card-primary]').first().click()
  const root = page.locator('[data-studio="doc"]')
  await root.getByRole('button', { name: 'Edit' }).click()
  await root.getByRole('button', { name: 'Edit as Markdown' }).click()
  const box = root.locator('#doc-studio-md')
  await box.fill('MY UNSAVED DRAFT')
  await page.evaluate((id) => emit('prism:artifact-phase', { artifactKind: 'document', artifactId: id, phase: 'reviewing' }), ids.doc)
  await expect(root.locator('[data-version-lock="reviewing"]')).toBeVisible()
  await expect(box).toHaveAttribute('readonly', '')
  await expect(root.getByRole('button', { name: 'Save' })).toBeDisabled()
  await page.evaluate((id) => emit('prism:artifact-version', { artifactKind: 'document', artifactId: id, versionNo: 2, source: 'chat_edit' }), ids.doc)
  await expect(root.locator('[data-version-lock]')).toHaveCount(0)
  await expect(box).toHaveValue('MY UNSAVED DRAFT')
  await expect(root.getByRole('button', { name: 'Save' })).toBeEnabled()
  await ctx.close()
})

test('spreadsheet: the selection quick actions go away under the lock and come back after it', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser)
  const sheetBlock = sessionBlocks.find((b) => b.type === 'spreadsheet')
  await ctx.route(`**/api/spreadsheets/${ids.sheet}`, (route) => route.fulfill({ json: { spreadsheet: { id: ids.sheet, title: sheetBlock.title, sheets: sheetBlock.sheets, revision: 1 } } }))
  await ctx.route('**/api/deck-templates/selected', (route) => route.fulfill({ json: { template: null } }))
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  await page.locator('[data-artifact-card="spreadsheet"] [data-card-primary]').first().click()
  const root = page.locator('[data-studio="sheet"]')
  const grid = root.locator('[data-ds-paper]')
  await grid.waitFor()
  await grid.focus()
  await page.keyboard.press('ArrowRight')
  await expect(root.locator('[data-quick-actions]')).toBeVisible()
  await page.evaluate((id) => emit('prism:artifact-phase', { artifactKind: 'spreadsheet', artifactId: id, phase: 'generating' }), ids.sheet)
  await expect(root.locator('[data-version-lock="generating"]')).toBeVisible()
  await expect(root.locator('[data-quick-actions]')).toHaveCount(0)
  await expect(root.locator('[data-studio-ai-panel]')).toHaveCount(0)
  await page.evaluate((id) => emit('prism:artifact-version', { artifactKind: 'spreadsheet', artifactId: id, versionNo: 2 }), ids.sheet)
  await expect(root.locator('[data-version-lock]')).toHaveCount(0)
  await expect(root.locator('[data-studio-ai-panel]')).toHaveCount(1)
  await ctx.close()
})

test('a superseded legacy card with a stamped version shows the old-copy action, and the action opens the surviving artifact', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, { cardVersion: 1 })
  await ctx.route(`**/api/artifacts/deck/${ids.deck}/state`, (route) =>
    route.fulfill({ json: { phase: 'idle', phaseUntil: null, versionNo: 3, revision: 4, draft: false, supersededBy: String(ids.deck) } }),
  )
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const badge = page.locator('[data-artifact-card="deck"] [data-version-badge="1"]').first()
  await expect(badge.getByRole('button', { name: 'Old copy · open the current one' })).toBeVisible()
  await expect(badge.getByRole('button', { name: /See current version/ })).toHaveCount(0)
  await badge.getByRole('button', { name: 'Old copy · open the current one' }).click()
  await expect(page.locator('[data-studio="deck"]')).toBeVisible()
  await ctx.close()
})
