// w1-tour QA round 1, kept as permanent tests: a failed save must not look like a success, and a late "Redo tour" must not overwrite
// a later "Skip tour". /api/tour is an in-memory fake that follows the server contract: the write that arrives last is the one stored.
// Ordering is the tab's job (one write at a time, in click order), never a client clock.
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, SCREENS } from './lib.mjs'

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
