// w1-tour (v2-scope item 26): the first-visit product tour. Spotlight + popover on real elements, keyboard and focus trap, "Skip tour"
// on every step, Esc leaves, the state lives on the server (a second browser does not replay it), Settings redoes / skips it, and a
// step whose element is not on screen is dropped. /api/tour is served by an in-memory fake shared by every context of a test.
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, SCREENS } from './lib.mjs'

const { ids } = loadFixtures()
const sidebar = (page) => page.locator('#app-sidebar')

/** The server's row for ONE user, shared by every browser context that is given it. */
function fakeTour(initial = { status: 'not_started', step: 0 }, { failRead = false } = {}) {
  const server = { state: { ...initial }, puts: [], gets: 0 }
  server.attach = async (ctx) => {
    await ctx.route('**/api/tour', async (route) => {
      const req = route.request()
      if (req.method() === 'PUT') {
        const body = JSON.parse(req.postData() || '{}')
        server.puts.push(body)
        server.state = { status: body.status, step: body.step ?? 0 }
        return route.fulfill({ json: server.state })
      }
      server.gets++
      if (failRead) return route.fulfill({ status: 500, json: { error: 'internal_error' } })
      return route.fulfill({ json: server.state })
    })
  }
  return server
}

async function open(browser, variant, server, { collapsed = false } = {}) {
  const ctx = await newVariantContext(browser, variant)
  if (collapsed) await ctx.addInitScript(() => localStorage.setItem('prism-sidebar-collapsed', '1'))
  await server.attach(ctx)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  return { ctx, page, errors }
}
const popover = (page) => page.getByTestId('tour-popover')

/**
 * Runs `action` (a navigation) and resolves once the app has read /api/tour and had two frames to react to it: the point at which
 * "no tour appeared" means something. No fixed wait.
 */
async function afterTourRead(page, action) {
  const read = page.waitForResponse((r) => r.url().endsWith('/api/tour') && r.request().method() === 'GET')
  await action()
  await read
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
}
const title = (page) => popover(page).getByRole('heading')

for (const theme of ['light', 'dark']) {
  test(`first visit (${theme}): 5-7 steps on real elements, spotlight + popover, keyboard, focus trap, Skip tour on every step`, async ({ browser, baseURL }, info) => {
    const server = fakeTour()
    const { ctx, page, errors } = await open(browser, { theme, mobile: false }, server)
    await SCREENS.welcome(page, baseURL, ids)

    await expect(popover(page)).toBeVisible()
    const dialog = page.getByRole('dialog', { name: 'Start a new chat' })
    await expect(dialog).toHaveAttribute('aria-modal', 'true')
    await expect(dialog).toHaveAttribute('aria-describedby', /.+/)
    const progress = await page.getByTestId('tour-progress').innerText()
    const total = Number(/of (\d+)/.exec(progress)[1])
    expect(total).toBeGreaterThanOrEqual(5)
    expect(total).toBeLessThanOrEqual(7)
    await expect(page.getByTestId('tour-progress')).toHaveText(`Step 1 of ${total}`)

    // the spotlight sits on the real element of the step
    const spot = page.getByTestId('tour-spotlight')
    await expect(spot).toBeVisible()
    const around = async (anchor) => {
      const [s, e] = await Promise.all([spot.boundingBox(), page.locator(`[data-tour="${anchor}"]:visible`).first().boundingBox()])
      expect(s.x).toBeLessThanOrEqual(e.x + 1)
      expect(s.y).toBeLessThanOrEqual(e.y + 1)
      expect(s.x + s.width).toBeGreaterThanOrEqual(e.x + e.width - 1)
      expect(s.y + s.height).toBeGreaterThanOrEqual(e.y + e.height - 1)
    }
    await around('new-chat')
    await page.screenshot({ path: info.outputPath(`tour-step1-${theme}.png`) })

    // focus is inside, Tab wraps inside, the page behind is out of reach
    await expect(page.getByTestId('tour-next')).toBeFocused()
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab')
      expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="tour-popover"]'))).toBe(true)
    }

    // walk with ArrowRight / ArrowLeft; Skip tour is there on every step
    const seen = []
    for (let i = 1; i <= total; i++) {
      seen.push(await popover(page).getAttribute('data-tour-step'))
      await expect(popover(page).getByTestId('tour-skip')).toBeVisible()
      await expect(popover(page).getByTestId('tour-skip')).toHaveText('Skip tour')
      if (i === 1) await expect(page.getByTestId('tour-back')).toHaveCount(0)
      if (i < total) await page.keyboard.press('ArrowRight')
    }
    expect(new Set(seen).size).toBe(total)
    expect(seen).not.toContain('share') // no open chat on the welcome screen: that step is dropped, not shown on nothing
    await expect(page.getByTestId('tour-next')).toHaveText('Finish')
    await page.keyboard.press('ArrowLeft')
    await expect(page.getByTestId('tour-progress')).toHaveText(`Step ${total - 1} of ${total}`)
    await page.keyboard.press('ArrowRight')

    // finishing stores completed, once, and closes the tour with focus handed back to the page
    await page.getByTestId('tour-next').click()
    await expect(popover(page)).toHaveCount(0)
    expect(server.state.status).toBe('completed')
    expect(server.puts.filter((p) => p.status === 'completed')).toHaveLength(1)
    expect(errors).toEqual([])
    await ctx.close()
  })
}

test('skipping mid-way stores skipped; a reload and a second browser never replay it', async ({ browser, baseURL }) => {
  const server = fakeTour()
  const a = await open(browser, { theme: 'light', mobile: false }, server)
  await SCREENS.welcome(a.page, baseURL, ids)
  await expect(popover(a.page)).toBeVisible()
  await a.page.keyboard.press('ArrowRight')
  await a.page.keyboard.press('ArrowRight')
  await a.page.getByTestId('tour-skip').click()
  await expect(popover(a.page)).toHaveCount(0)
  expect(server.state).toEqual({ status: 'skipped', step: 2 })

  await afterTourRead(a.page, () => a.page.reload())
  await expect(popover(a.page)).toHaveCount(0)

  const b = await open(browser, { theme: 'dark', mobile: false }, server) // "another browser", same user
  await afterTourRead(b.page, () => SCREENS.welcome(b.page, baseURL, ids))
  await expect(popover(b.page)).toHaveCount(0)
  expect(server.puts).toHaveLength(1) // nothing but the one skip was ever written
  await a.ctx.close()
  await b.ctx.close()
})

test('Esc leaves the tour mid-way (stored as skipped) and focus returns to the page', async ({ browser, baseURL }) => {
  const server = fakeTour()
  const { ctx, page } = await open(browser, { theme: 'light', mobile: false }, server)
  await SCREENS.welcome(page, baseURL, ids)
  await expect(popover(page)).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Escape')
  await expect(popover(page)).toHaveCount(0)
  await expect(page.getByTestId('tour-root')).toHaveCount(0)
  expect(server.state).toEqual({ status: 'skipped', step: 1 })
  expect(await page.evaluate(() => document.activeElement?.closest('[data-testid="tour-popover"]') === null)).toBe(true)
  await ctx.close()
})

test('a user who already finished it does not get it again; a failed read never starts it', async ({ browser, baseURL }) => {
  for (const server of [fakeTour({ status: 'completed', step: 5 }), fakeTour({ status: 'not_started', step: 0 }, { failRead: true })]) {
    const { ctx, page } = await open(browser, { theme: 'light', mobile: false }, server)
    await afterTourRead(page, () => SCREENS.welcome(page, baseURL, ids))
    await expect(popover(page)).toHaveCount(0)
    await ctx.close()
  }
})

for (const theme of ['light', 'dark']) {
  test(`Settings (${theme}): Redo tour starts it now, Skip tour marks it skipped and you can change your mind`, async ({ browser, baseURL }, info) => {
    const server = fakeTour({ status: 'skipped', step: 3 })
    const { ctx, page, errors } = await open(browser, { theme, mobile: false }, server)
    await afterTourRead(page, () => SCREENS.welcome(page, baseURL, ids))
    await expect(popover(page)).toHaveCount(0)

    await sidebar(page).locator('[data-user-menu-trigger]').click()
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
    const section = page.getByTestId('tour-settings')
    await expect(section).toBeVisible()
    await expect(section.getByTestId('tour-status')).toHaveText('You skipped the tour. Redo it whenever you like.')
    await expect(section.getByRole('button', { name: 'Skip tour' })).toBeDisabled() // already skipped
    await section.scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath(`tour-settings-${theme}.png`) })

    await section.getByRole('button', { name: 'Redo tour' }).click()
    await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0) // Settings closes, the tour runs over the app
    await expect(popover(page)).toBeVisible()
    await expect(page.getByTestId('tour-progress')).toContainText('Step 1 of')
    expect(server.puts[0]).toEqual({ status: 'not_started', step: 0 }) // no client clock in the body

    // leaving it again, then Settings reads skipped; regretting is one more click
    await page.getByTestId('tour-skip').click()
    expect(server.state.status).toBe('skipped')

    // from "not started" Settings can skip it without ever seeing it
    server.state = { status: 'not_started', step: 0 }
    await page.reload()
    await page.locator('textarea').first().waitFor()
    await expect(popover(page)).toBeVisible()
    await page.keyboard.press('Escape')
    await sidebar(page).locator('[data-user-menu-trigger]').click()
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
    await expect(page.getByTestId('tour-settings').getByTestId('tour-status')).toHaveText('You skipped the tour. Redo it whenever you like.')
    expect(errors).toEqual([])
    await ctx.close()
  })
}

test('Settings: Skip tour on a tour that never got to start stores skipped; Redo tour then still works (regret)', async ({ browser, baseURL }) => {
  // only the account anchor is on screen, so the automatic start (needs 2 steps) leaves the state at not_started
  const server = fakeTour()
  const { ctx, page, errors } = await open(browser, { theme: 'light', mobile: false }, server)
  await page.addInitScript(() => {
    const css = document.createElement('style')
    css.textContent = '[data-tour]:not([data-tour="account"]){visibility:hidden !important}'
    document.addEventListener('DOMContentLoaded', () => document.head.appendChild(css))
  })
  await page.clock.install() // the tour waits up to 4 s for the page; the test moves that clock instead of sleeping
  await afterTourRead(page, () => page.goto(`${baseURL}/#/chat`))
  await sidebar(page).locator('[data-user-menu-trigger]').waitFor()
  await page.clock.runFor(4700)
  await expect(popover(page)).toHaveCount(0)
  expect(server.puts).toHaveLength(0)

  await sidebar(page).locator('[data-user-menu-trigger]').click()
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  const section = page.getByTestId('tour-settings')
  await expect(section.getByTestId('tour-status')).toHaveText('The tour has not been shown to you yet.')
  await section.getByRole('button', { name: 'Skip tour' }).click()
  expect(server.state.status).toBe('skipped')
  await expect(section.getByTestId('tour-status')).toHaveText('You skipped the tour. Redo it whenever you like.')
  await expect(section.getByRole('button', { name: 'Skip tour' })).toBeDisabled()

  // changing your mind: Redo tour starts it now
  await section.getByRole('button', { name: 'Redo tour' }).click()
  await expect(popover(page)).toBeVisible()
  expect(server.puts.map((p) => p.status)).toEqual(['skipped', 'not_started'])
  await page.keyboard.press('Escape')
  await expect(popover(page)).toHaveCount(0)
  expect(server.state.status).toBe('skipped')
  expect(errors).toEqual([])
  await ctx.close()
})

test('phone width: steps anchored in the closed drawer are dropped; every step shown has its element on screen', async ({ browser, baseURL }, info) => {
  const server = fakeTour()
  const { ctx, page, errors } = await open(browser, { theme: 'light', mobile: true }, server)
  await SCREENS.welcome(page, baseURL, ids)
  await expect(popover(page)).toBeVisible()
  const total = Number(/of (\d+)/.exec(await page.getByTestId('tour-progress').innerText())[1])
  expect(total).toBeGreaterThanOrEqual(1)
  expect(total).toBeLessThan(7)
  const vp = page.viewportSize()
  for (let i = 0; i < total; i++) {
    const step = await popover(page).getAttribute('data-tour-step')
    expect(['newChat', 'projects', 'artifacts', 'account', 'share']).not.toContain(step) // drawer-only steps
    const box = await page.getByTestId('tour-spotlight').boundingBox()
    expect(box.x + box.width).toBeGreaterThan(0)
    expect(box.x).toBeLessThan(vp.width)
    const pb = await popover(page).boundingBox()
    expect(pb.x).toBeGreaterThanOrEqual(0)
    expect(pb.x + pb.width).toBeLessThanOrEqual(vp.width + 1)
    expect(pb.y).toBeGreaterThanOrEqual(0)
    expect(pb.y + pb.height).toBeLessThanOrEqual(vp.height + 1)
    if (i === 0) await page.screenshot({ path: info.outputPath('tour-mobile.png') })
    await page.getByTestId('tour-next').click()
  }
  await expect(popover(page)).toHaveCount(0)
  expect(server.state.status).toBe('completed')
  expect(errors).toEqual([])
  await ctx.close()
})

test('collapsed sidebar: the rail carries the sidebar steps, no step points at the hidden expanded sidebar', async ({ browser, baseURL }) => {
  const server = fakeTour()
  const { ctx, page } = await open(browser, { theme: 'light', mobile: false }, server, { collapsed: true })
  await SCREENS.welcome(page, baseURL, ids)
  await expect(popover(page)).toBeVisible()
  const spot = page.getByTestId('tour-spotlight')
  const rail = page.locator('aside').filter({ has: page.getByRole('button', { name: 'Expand sidebar' }) })
  const railBox = await rail.boundingBox()
  const first = await spot.boundingBox()
  expect(first.x).toBeLessThan(railBox.x + railBox.width + 8) // step 1 (new chat) is the rail's button
  await ctx.close()
})

test.describe("w1-tour-qa", () => {
  // w1-tour QA round 1, kept as permanent tests: a failed save must not look like a success, and a late "Redo tour" must not overwrite
  // a later "Skip tour". /api/tour is an in-memory fake that follows the server contract: the write that arrives last is the one stored.
  // Ordering is the tab's job (one write at a time, in click order), never a client clock.

  const { ids } = loadFixtures()
  const sidebar = (page) => page.locator('#app-sidebar')
  const popover = (page) => page.getByTestId('tour-popover')

  function stateServer(initial, { failPuts = 0, holdFirstNotStarted = false } = {}) {
    const srv = { state: { ...initial }, arrivals: [], bodies: [], failLeft: failPuts, release: () => {} }
    const gate = holdFirstNotStarted ? new Promise((r) => (srv.release = r)) : null
    let held = false
    srv.attach = async (ctx) => {
      await ctx.route('**/api/tour', async (route) => {
        const req = route.request()
        if (req.method() !== 'PUT') return route.fulfill({ json: srv.state })
        const body = JSON.parse(req.postData() || '{}')
        srv.bodies.push(body)
        if (gate && !held && body.status === 'not_started') {
          held = true
          await gate // a barrier the test opens, not a timer: the Redo write is in flight until then
        }
        if (srv.failLeft > 0) {
          srv.failLeft--
          return route.fulfill({ status: 500, json: { error: 'internal_error' } })
        }
        srv.arrivals.push(body.status)
        srv.state = { status: body.status, step: body.step ?? 0 } // the server contract: the write that ARRIVES last is stored
        return route.fulfill({ json: srv.state })
      })
    }
    return srv
  }

  async function open(browser, srv) {
    const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
    await srv.attach(ctx)
    return { ctx, page: await ctx.newPage() }
  }
  const openSettings = async (page) => {
    await sidebar(page).locator('[data-user-menu-trigger]').click()
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  }

  test('failed skip write must not silently replay the tour in a second browser: the user is told, and Settings shows the truth', async ({ browser, baseURL }) => {
    const srv = stateServer({ status: 'not_started', step: 0 }, { failPuts: 2 }) // the save and its one retry both fail
    const a = await open(browser, srv)
    await SCREENS.welcome(a.page, baseURL, ids)
    await expect(popover(a.page)).toBeVisible()
    await a.page.getByTestId('tour-skip').click()
    await expect(popover(a.page)).toHaveCount(0)
    await expect(a.page.getByRole('alert').getByText(/save your tour choice/i)).toBeVisible()
    expect(srv.state.status).toBe('not_started') // the server never heard it: say so, do not pretend
    await openSettings(a.page)
    await expect(a.page.getByTestId('tour-status')).toHaveText('The tour has not been shown to you yet.') // not "You skipped the tour"
    await a.ctx.close()
  })

  test('a save that fails once is retried once and the user sees nothing', async ({ browser, baseURL }) => {
    const srv = stateServer({ status: 'not_started', step: 0 }, { failPuts: 1 })
    const a = await open(browser, srv)
    await SCREENS.welcome(a.page, baseURL, ids)
    await expect(popover(a.page)).toBeVisible()
    await a.page.getByTestId('tour-skip').click()
    await expect.poll(() => srv.state.status).toBe('skipped')
    await expect(a.page.getByRole('alert').getByText(/save your tour choice/i)).toHaveCount(0)
    await a.ctx.close()
  })

  test('a late Redo cannot overwrite a later Skip: writes leave in click order, one at a time, and the server keeps the last to arrive', async ({ browser, baseURL }) => {
    const srv = stateServer({ status: 'skipped', step: 3 }, { holdFirstNotStarted: true })
    const a = await open(browser, srv)
    const read = a.page.waitForResponse((r) => r.url().endsWith('/api/tour') && r.request().method() === 'GET')
    await SCREENS.welcome(a.page, baseURL, ids)
    await read
    await expect(popover(a.page)).toHaveCount(0)
    await openSettings(a.page)
    await a.page.getByTestId('tour-settings').getByRole('button', { name: 'Redo tour' }).click() // its PUT is held at the barrier
    await expect(popover(a.page)).toBeVisible()
    await expect.poll(() => srv.bodies.length).toBe(1)
    await a.page.getByTestId('tour-skip').click() // clicked while the Redo write is still in flight
    await expect(popover(a.page)).toHaveCount(0)
    expect(srv.bodies).toHaveLength(1) // the Skip waits its turn: it is not sent ahead of the Redo
    srv.release()
    await expect.poll(() => srv.arrivals).toEqual(['not_started', 'skipped']) // click order
    expect(srv.state.status).toBe('skipped')
    for (const b of srv.bodies) expect(Object.keys(b).sort()).toEqual(['status', 'step']) // no client clock in the body
    await a.ctx.close()
  })

  // A browser's clock is not the user's click order. Browser A runs 24 h ahead and writes the Redo; browser B runs 24 h behind and writes the
  // Skip afterwards. The Skip arrived last, so it is the stored choice (a clock-based precondition would have kept the Redo).
  for (const [name, aSkew, bSkew] of [['A 24 h ahead, B 24 h behind', 86_400_000, -86_400_000], ['A 24 h behind, B 24 h ahead', -86_400_000, 86_400_000]]) {
    test(`clock skew (${name}): the later click is stored, so a second browser does not replay a skipped tour`, async ({ browser, baseURL }) => {
      const srv = stateServer({ status: 'skipped', step: 3 })
      const skewed = async (skew) => {
        const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
        await ctx.addInitScript((ms) => {
          const real = Date.now.bind(Date)
          Date.now = () => real() + ms
        }, skew)
        await srv.attach(ctx)
        return { ctx, page: await ctx.newPage() }
      }
      const a = await skewed(aSkew)
      await SCREENS.welcome(a.page, baseURL, ids)
      await openSettings(a.page)
      await a.page.getByTestId('tour-settings').getByRole('button', { name: 'Redo tour' }).click()
      await expect(popover(a.page)).toBeVisible()
      await expect.poll(() => srv.state.status).toBe('not_started')

      const b = await skewed(bSkew) // the server says not_started: the tour starts here, and the user skips it
      await SCREENS.welcome(b.page, baseURL, ids)
      await expect(popover(b.page)).toBeVisible()
      await b.page.getByTestId('tour-skip').click()
      await expect.poll(() => srv.state.status).toBe('skipped')
      expect(srv.arrivals).toEqual(['not_started', 'skipped'])

      // a third browser never sees the tour
      const c = await open(browser, srv)
      const read = c.page.waitForResponse((r) => r.url().endsWith('/api/tour') && r.request().method() === 'GET')
      await SCREENS.welcome(c.page, baseURL, ids)
      await read
      await c.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      await expect(popover(c.page)).toHaveCount(0)
      await Promise.all([a.ctx.close(), b.ctx.close(), c.ctx.close()])
    })
  }
})
