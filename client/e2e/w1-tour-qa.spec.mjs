// w1-tour QA round 1, kept as permanent tests: a failed save must not look like a success, and a late "Redo tour" must not overwrite
// a later "Skip tour". /api/tour is an in-memory fake that follows the server contract (a PUT with an older seq changes nothing).
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, SCREENS } from './lib.mjs'

const { ids } = loadFixtures()
const sidebar = (page) => page.locator('#app-sidebar')
const popover = (page) => page.getByTestId('tour-popover')

function stateServer(initial, { failPuts = 0, delayFirstNotStartedMs = 0 } = {}) {
  const srv = { state: { ...initial }, seqAt: -1, arrivals: [], failLeft: failPuts, delayLeft: delayFirstNotStartedMs }
  srv.attach = async (ctx) => {
    await ctx.route('**/api/tour', async (route) => {
      const req = route.request()
      if (req.method() !== 'PUT') return route.fulfill({ json: srv.state })
      const body = JSON.parse(req.postData() || '{}')
      if (srv.delayLeft && body.status === 'not_started') {
        const ms = srv.delayLeft
        srv.delayLeft = 0
        await new Promise((r) => setTimeout(r, ms))
      }
      if (srv.failLeft > 0) {
        srv.failLeft--
        return route.fulfill({ status: 500, json: { error: 'internal_error' } })
      }
      srv.arrivals.push(body.status)
      if (typeof body.seq !== 'number' || body.seq >= srv.seqAt) {
        srv.seqAt = body.seq ?? srv.seqAt
        srv.state = { status: body.status, step: body.step ?? 0 }
      }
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

test('a late Redo cannot overwrite a later Skip: writes leave in click order and the server keeps the last choice', async ({ browser, baseURL }) => {
  const srv = stateServer({ status: 'skipped', step: 3 }, { delayFirstNotStartedMs: 1500 })
  const a = await open(browser, srv)
  const read = a.page.waitForResponse((r) => r.url().endsWith('/api/tour') && r.request().method() === 'GET')
  await SCREENS.welcome(a.page, baseURL, ids)
  await read
  await expect(popover(a.page)).toHaveCount(0)
  await openSettings(a.page)
  await a.page.getByTestId('tour-settings').getByRole('button', { name: 'Redo tour' }).click() // its PUT is held for 1.5 s
  await expect(popover(a.page)).toBeVisible()
  await a.page.getByTestId('tour-skip').click() // the Skip is clicked while the Redo write is still in flight
  await expect(popover(a.page)).toHaveCount(0)
  await expect.poll(() => srv.arrivals.length, { timeout: 8000 }).toBe(2)
  expect(srv.arrivals).toEqual(['not_started', 'skipped']) // click order, not completion order
  expect(srv.state.status).toBe('skipped')
  await a.ctx.close()
})
