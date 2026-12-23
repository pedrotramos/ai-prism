// F1 pins: pin and unpin chats, projects, agents and artifacts. /api/pins (and the lists a page orders) are answered with page.route; the mock keeps
// the pins like the real route (newest first, one per target, a 409 past the cap), so the optimistic toggle, the rollback and the reload are real UI paths.
//
// J1 pin a chat from its row: it moves to "Pinned", is not shown twice, and survives a reload; unpinning puts it back
// J2 the sidebar group exists only with a pinned chat or project (none: no group)
// J3 a project is pinned on its card and leads the page; an agent is pinned on its card and sorts first
// J4 the "Pinned" filter on the Artifacts page narrows the cards to the pinned ones
// J5 a refused pin is put back and the user is told
// J6 touch targets are at least 24 px, and axe is clean with pins on
// Screenshots (sidebar with and without pins) go to PINS_SHOTS when set.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { AXE_TAGS, newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()
const SHOTS = process.env.PINS_SHOTS
const DESKTOP = { theme: 'light', mobile: false }
const ME = 'e2e-user@example.com'
const at = (n) => new Date(Date.now() - n * 3600_000).toISOString()

const agent = (key, name) => ({ key, source: 'studio', subtype: 'studio', name, description: '', access: 'owner', state: 'ready', streaming: false, runsAs: 'invoker', toolName: 'agent_' + key.replace(/\W/g, '_'), updatedAt: '2026-12-01T00:00:00.000Z' })
const AGENTS = [agent('studio:1', 'Alpha agent'), agent('studio:2', 'Beta agent'), agent('studio:3', 'Gamma agent')]
const art = (kind, id, title, hours) => ({ kind, id: String(id), title, updatedAt: at(hours), updatedBy: null, sessionId: String(ids.s1), projectId: null, share: null, readOnly: false, owner: ME, access: 'owner', versionNo: 1, versionCount: 1, phase: 'idle' })
const ARTIFACTS = [art('deck', 11, 'Q3 revenue review', 1), art('spreadsheet', 12, 'Churn by cohort', 5), art('document', 13, 'Onboarding runbook', 30)]

async function open(browser, baseURL, { pins = [], limit = false, variant = DESKTOP, page: pageSize = 24, moreFailure = false } = {}) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  let resolveFirstMoreFailure
  const server = { pins: [...pins], calls: [], artifactMoreCalls: 0, firstMoreFailed: new Promise((resolve) => { resolveFirstMoreFailure = resolve }) }
  await page.route('**/api/pins**', (route) => {
    const req = route.request()
    const m = new URL(req.url()).pathname.match(/^\/api\/pins\/([^/]+)\/(.+)$/)
    server.calls.push(`${req.method()} ${new URL(req.url()).pathname}`)
    if (req.method() === 'GET') return route.fulfill({ json: { pins: server.pins } })
    const [kind, ref] = [m[1], decodeURIComponent(m[2])]
    if (req.method() === 'PUT') {
      if (limit) return route.fulfill({ status: 409, json: { error: 'pin_limit', code: 'pin_limit' } })
      let p = server.pins.find((x) => x.kind === kind && x.ref === ref)
      if (!p) server.pins.unshift((p = { kind, ref, pinnedAt: new Date().toISOString() }))
      return route.fulfill({ json: { pin: p } })
    }
    server.pins = server.pins.filter((x) => !(x.kind === kind && x.ref === ref))
    return route.fulfill({ json: { ok: true } })
  })
  await page.route('**/api/agents/status', (r) => r.fulfill({ status: 200, json: { enabled: false, reason: 'env_off' } }))
  await page.route('**/api/agent-catalog**', (r) => r.fulfill({ json: { agents: AGENTS, sources: [{ source: 'studio', ok: true }] } }))
  await page.route('**/api/artifacts**', (r) => {
    if (r.request().method() !== 'GET') return r.fallback()
    const url = new URL(r.request().url())
    if (url.searchParams.has('cursor')) {
      server.artifactMoreCalls += 1
      if (moreFailure) {
        void r.fulfill({ status: 503, json: { error: 'internal_error' } }).then(() => {
          if (server.artifactMoreCalls === 1) resolveFirstMoreFailure()
        })
        return
      }
    }
    return r.fulfill({ json: { items: ARTIFACTS.slice(0, pageSize), nextCursor: moreFailure ? 'next-page' : null } })
  })
  await SCREENS.welcome(page, baseURL, ids)
  return { ctx, page, server }
}
const shot = async (page, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))))
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}
const pinned = (page) => page.getByTestId('sidebar-pinned')
const chatRow = (page, title) => page.locator('li', { has: page.getByRole('button', { name: title, exact: true }) }).first()

test('J1+J2: no group without pins; pinning a chat moves it to Pinned, once, and survives a reload', async ({ browser, baseURL }) => {
  const { ctx, page, server } = await open(browser, baseURL)
  await expect(page.getByText('Q3 revenue by region — analysis').first()).toBeVisible()
  await expect(pinned(page)).toHaveCount(0)
  await shot(page, 'sidebar-without-pins')
  const row = chatRow(page, 'Q3 revenue by region — analysis')
  await row.hover()
  await row.getByTestId('pin-toggle').click()
  await expect(pinned(page)).toBeVisible()
  await expect(pinned(page).getByRole('button', { name: 'Q3 revenue by region — analysis', exact: true })).toBeVisible()
  // not shown twice
  await expect(page.getByRole('button', { name: 'Q3 revenue by region — analysis', exact: true })).toHaveCount(1)
  await shot(page, 'sidebar-with-pins')
  expect(server.pins.map((p) => `${p.kind}:${p.ref}`)).toEqual([`chat:${ids.s1}`])
  await page.reload()
  await expect(pinned(page)).toBeVisible()
  await expect(pinned(page).getByRole('button', { name: 'Q3 revenue by region — analysis', exact: true })).toBeVisible()
  // unpin: the group goes, the chat is back in its date group
  const prow = pinned(page).locator('li').first()
  await prow.hover()
  await prow.getByTestId('pin-toggle').click()
  await expect(pinned(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Q3 revenue by region — analysis', exact: true })).toHaveCount(1)
  expect(server.pins).toEqual([])
  await ctx.close()
})

test('J3: a pinned project leads the Projects page and joins the sidebar group; a pinned agent sorts first', async ({ browser, baseURL }) => {
  const { ctx, page, server } = await open(browser, baseURL)
  await page.goto(`${baseURL}/#/projects`)
  const list = page.locator('main ul').first()
  await expect(list.locator('li').first()).toContainText('Revenue analytics')
  const second = list.locator('li', { hasText: 'Onboarding kit' })
  await second.getByTestId('pin-toggle').click()
  await expect(list.locator('li').first()).toContainText('Onboarding kit')
  await expect(second.getByTestId('pin-toggle')).toHaveAttribute('aria-pressed', 'true')
  await page.goto(`${baseURL}/#/chat`)
  await expect(pinned(page).getByTestId('sidebar-pinned-project')).toContainText('Onboarding kit')
  // agents: Gamma pinned sorts above Alpha and Beta
  await page.goto(`${baseURL}/#/agents`)
  const cards = page.getByRole('list', { name: 'Agents you can use' }).getByRole('listitem')
  await expect(cards.first()).toContainText('Alpha agent')
  await cards.filter({ hasText: 'Gamma agent' }).getByTestId('pin-toggle').click()
  await expect(cards.first()).toContainText('Gamma agent')
  await page.reload()
  await expect(cards.first()).toContainText('Gamma agent')
  expect(server.pins.map((p) => `${p.kind}:${p.ref}`).sort()).toEqual(['agent:studio:3', 'project:12'])
  await ctx.close()
})

test('J4: the Pinned filter on the Artifacts page shows only the pinned cards', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL, { pins: [{ kind: 'artifact', ref: 'spreadsheet:12', pinnedAt: at(0) }] })
  await page.goto(`${baseURL}/#/artifacts`)
  const cards = page.getByRole('list', { name: 'Artifacts' }).getByRole('listitem')
  await expect(cards).toHaveCount(3)
  const filter = page.getByTestId('artifacts-pinned-filter')
  await filter.click()
  await expect(filter).toHaveAttribute('aria-pressed', 'true')
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText('Churn by cohort')
  // pin another from its card; unpin the first: the filtered list follows
  await filter.click()
  await cards.filter({ hasText: 'Q3 revenue review' }).getByTestId('pin-toggle').click({ force: true })
  await filter.click()
  await expect(cards).toHaveCount(2)
  await cards.filter({ hasText: 'Churn by cohort' }).getByTestId('pin-toggle').click({ force: true })
  await expect(cards).toHaveCount(1)
  await ctx.close()
})

test('QA: a failed pinned-artifact page does not retry without user input', async ({ browser, baseURL }) => {
  const { ctx, page, server } = await open(browser, baseURL, { pins: [{ kind: 'artifact', ref: 'spreadsheet:12', pinnedAt: at(0) }], page: 1, moreFailure: true })
  await page.goto(`${baseURL}/#/artifacts`)
  await expect(page.getByText('Q3 revenue review')).toBeVisible()
  let cursorRequests = 0
  const automaticRetry = page.waitForRequest((request) => {
    if (!new URL(request.url()).searchParams.has('cursor')) return false
    cursorRequests += 1
    return cursorRequests > 1
  }, { timeout: 1000 }).then(() => true, () => false)
  await page.getByTestId('artifacts-pinned-filter').click()
  await server.firstMoreFailed
  expect(await automaticRetry).toBe(false)
  await expect(page.getByRole('button', { name: 'Load more' })).toBeEnabled()
  await ctx.close()
})

test('J5: a pin the server refuses is put back and the user is told', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL, { limit: true })
  await page.goto(`${baseURL}/#/agents`)
  const card = page.getByRole('list', { name: 'Agents you can use' }).getByRole('listitem').filter({ hasText: 'Beta agent' })
  await card.getByTestId('pin-toggle').click()
  await expect(page.getByText('You can pin up to 50 of each kind')).toBeVisible()
  await expect(card.getByTestId('pin-toggle')).toHaveAttribute('aria-pressed', 'false')
  await ctx.close()
})

for (const variant of [DESKTOP, { theme: 'dark', mobile: false }, { theme: 'light', mobile: true }]) {
  test(`J6: touch targets and axe with pins on (${variant.theme}${variant.mobile ? ' mobile' : ''})`, async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, baseURL, { variant, pins: [{ kind: 'agent', ref: 'studio:2', pinnedAt: at(0) }, { kind: 'artifact', ref: 'deck:11', pinnedAt: at(1) }] })
    for (const hash of ['#/agents', '#/artifacts', '#/projects']) {
      await page.goto(`${baseURL}/${hash}`)
      const toggles = page.locator('main').getByTestId('pin-toggle')
      await toggles.first().waitFor()
      for (const b of await toggles.all()) {
        const box = await b.boundingBox()
        if (box) expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24)
      }
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))))
      const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
      expect(r.violations, `${hash} ${JSON.stringify(r.violations.map((v) => v.id))}`).toEqual([])
    }
    await ctx.close()
  })
}

// J7 (regression of #441): the row's hover actions (now with a pin button) must not cover the row body: a click on the title opens the chat,
// with and without a pin present, and the actions container stays within its own right-hand strip.
test('J7: clicking the row body opens the chat while the hover actions are shown, with a pin present', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL, { pins: [{ kind: 'chat', ref: ids.s2, pinnedAt: at(0) }] })
  const sidebar = page.locator('#app-sidebar')
  for (const title of ['Fix flaky pytest in ingestion job', 'Draft customer onboarding email']) {
    const btn = sidebar.getByRole('button', { name: title, exact: false }).first()
    await btn.hover()
    // the title's own text must be the hit target at its centre, not an action button
    const hit = await btn.evaluate((el) => {
      const r = el.querySelector('span, *')?.getBoundingClientRect() ?? el.getBoundingClientRect()
      const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return !!t && el.contains(t)
    })
    expect(hit, `${title}: the row actions cover the title`).toBe(true)
    await btn.click({ timeout: 5000 })
    await expect(page).toHaveURL(new RegExp(`#/chat/(${ids.s2}|${ids.s3})$`))
  }
  await ctx.close()
})

// J8 (follow-up of #441, QA f1-r3): on a 390px touch screen, keyboard focus inside an inactive pinned chat's row reveals the 44px actions; the title
// must give up room for all of them (no action over the title text) and a tap on the title still opens the chat. Actions stay 44x44.
test('J8: 390px touch, keyboard focus on an inactive pinned chat: actions do not cover the title; the title tap opens the chat', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL, { variant: { theme: 'light', mobile: true }, pins: [{ kind: 'chat', ref: ids.s2, pinnedAt: at(0) }] })
  await page.getByRole('button', { name: 'Open menu' }).first().click()
  const row = pinned(page).locator('li').first()
  await row.waitFor()
  const title = row.locator('button[title]').first()
  await shot(page, 'pin-390-unfocused')
  await title.focus()
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))))
  const geo = await row.evaluate((li) => {
    const t = li.querySelector('button[title]')
    const span = t.querySelector('span') ?? t
    const range = document.createRange()
    range.selectNodeContents(span)
    const text = range.getBoundingClientRect()
    const acts = [...li.querySelectorAll('button')].filter((b) => b !== t && b.getBoundingClientRect().width > 0)
    const tb = t.getBoundingClientRect()
    // a long title is truncated, so its text range overflows the button: the room it is given is the button's content box
    const room = tb.right - parseFloat(getComputedStyle(t).paddingRight)
    return { textRight: Math.min(text.right, room), textLeft: text.left, y: t.getBoundingClientRect().top + t.getBoundingClientRect().height / 2, acts: acts.map((b) => { const r = b.getBoundingClientRect(); return { l: r.left, w: r.width, h: r.height } }) }
  })
  expect(geo.acts.length, 'actions are shown on focus').toBeGreaterThanOrEqual(3)
  for (const a of geo.acts) {
    expect(Math.round(a.w), 'touch target width').toBe(44)
    expect(Math.round(a.h), 'touch target height').toBe(44)
  }
  const firstActionLeft = Math.min(...geo.acts.map((a) => a.l))
  expect(geo.textRight, 'title text must end before the first action').toBeLessThanOrEqual(firstActionLeft + 0.5)
  const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('button')?.getAttribute('title') ?? null, [geo.textLeft + 8, geo.y])
  expect(hit, 'a point on the title text hits the title button').not.toBeNull()
  await shot(page, 'pin-390-focused')
  await page.touchscreen.tap(geo.textLeft + 8, geo.y)
  await expect(page).toHaveURL(new RegExp(`#/chat/${ids.s2}$`))
  await ctx.close()
})
