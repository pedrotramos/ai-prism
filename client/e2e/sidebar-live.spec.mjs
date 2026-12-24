// fb-sidebar (feedback 4, 7, 13). Every endpoint is answered with route mocks; GET /api/events is the fixture server's, with a hook that pushes a frame.
//
// S1 a new chat's provisional entry lands under "Today" at once (not "Older")
// S2 two tabs of one browser: a pin made in tab A shows in tab B without a refresh (sidebar_changed), and no toast appears
// S3 a project's chats fold to its title (aria-expanded), and the fold survives a reload
import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS } from './lib.mjs'

const ME = 'e2e-user@example.com'
const NOW = () => new Date().toISOString()
const chat = (id, title, project_id = null) => ({ id: String(id), title, model: 'databricks-claude-sonnet-5-5', system_prompt: '', enabled_tools: [], created_at: NOW(), updated_at: NOW(), project_id, ephemeral: false, attachment_names: [], owner_email: ME })
const emit = (page, frame) => page.evaluate((f) => fetch('/__e2e/emit-event', { method: 'POST', body: JSON.stringify(f) }), frame)

test('S1: the provisional entry of a new chat is under Today', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/sessions', (route) => route.fulfill({ json: { sessions: [] } }))
  await page.route('**/api/sessions/*/messages', (route) => route.fulfill({ json: { messages: [] } }))
  await SCREENS.welcome(page, baseURL, {})
  await page.locator('textarea').first().fill('Qual o preço de BTC agora?')
  await page.locator('button[title="Send"]').click()
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate(() => window.__sse.push({ type: 'meta', sessionId: '9201', isNew: true, title: 'Qual o preço de BTC agora?' }))
  const group = page.locator('nav [role="group"]', { has: page.getByText('Qual o preço de BTC agora?') })
  await expect(group).toHaveCount(1)
  await expect(group.getByRole('heading')).toHaveText('Today')
  await ctx.close()
})

test('S2: a pin made in one tab appears in the other without a refresh', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const pins = []
  await ctx.route('**/api/sessions', (route) => route.fulfill({ json: { sessions: [chat(9301, 'Quarterly plan')] } }))
  await ctx.route('**/api/pins**', (route) => {
    const req = route.request()
    const m = new URL(req.url()).pathname.match(/^\/api\/pins\/([^/]+)\/(.+)$/)
    if (req.method() === 'GET') return route.fulfill({ json: { pins } })
    const [kind, ref] = [m[1], decodeURIComponent(m[2])]
    if (req.method() === 'PUT') {
      const pin = { kind, ref, pinnedAt: NOW() }
      pins.unshift(pin)
      return route.fulfill({ json: { pin } })
    }
    return route.fulfill({ json: { ok: true } })
  })
  const a = await ctx.newPage()
  const b = await ctx.newPage()
  for (const p of [a, b]) {
    await p.goto(`${baseURL}/#/chat`)
    await expect(p.getByText('Quarterly plan').first()).toBeVisible()
  }
  await a.bringToFront()
  await b.bringToFront() // both tabs report visible; B holds the stream
  await expect(b.getByTestId('sidebar-pinned')).toHaveCount(0)
  const row = a.locator('li', { hasText: 'Quarterly plan' }).first()
  await row.hover()
  await row.getByTestId('pin-toggle').click()
  await expect.poll(() => pins.length).toBe(1)
  await emit(a, { type: 'sidebar_changed', scope: 'pins' })
  await expect(b.getByTestId('sidebar-pinned')).toBeVisible()
  await expect(b.locator('[role="status"] > *, [role="alert"] > *')).toHaveCount(0) // no toast in either live region
  await ctx.close()
})

test('S3: a project folds to its title, with aria-expanded, and stays folded after a reload', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  const project = { id: '77', name: 'Alpha', description: '', instructions: '', created_by: ME, created_at: NOW(), updated_at: NOW(), role: 'owner', members: [], files: [] }
  const inProject = chat(9401, 'Alpha kickoff', '77')
  await page.route('**/api/sessions', (route) => route.fulfill({ json: { sessions: [inProject] } }))
  await page.route(/\/api\/projects(\?.*)?$/, (route) => route.fulfill({ json: { projects: [project], limits: {} } }))
  await page.route('**/api/projects/77/sessions**', (route) => route.fulfill({ json: { sessions: [inProject] } }))
  await page.goto(`${baseURL}/#/chat`)
  const toggle = page.getByTestId('sidebar-project-toggle')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('nav').getByText('Alpha kickoff')).toBeVisible()
  await toggle.focus()
  await page.keyboard.press('Enter')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator(`#${await toggle.getAttribute('aria-controls')}`)).toHaveCount(1) // the controlled list stays in the DOM, hidden
  await expect(page.locator(`#${await toggle.getAttribute('aria-controls')}`)).toBeHidden()
  await expect(page.locator('nav').getByText('Alpha kickoff')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Alpha' }).first()).toBeVisible() // the title stays
  await page.reload()
  await expect(page.getByTestId('sidebar-project-toggle')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('nav').getByText('Alpha kickoff')).toHaveCount(0)
  await ctx.close()
})

test('S4: opening a chat inside a folded project (a link, the bell) unfolds that project', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  const page = await ctx.newPage()
  const project = { id: '77', name: 'Alpha', description: '', instructions: '', created_by: ME, created_at: NOW(), updated_at: NOW(), role: 'owner', members: [], files: [] }
  const inProject = chat(9401, 'Alpha kickoff', '77')
  await page.addInitScript(() => localStorage.setItem('aip.sidebar.collapsedProjects', JSON.stringify(['77'])))
  await page.route('**/api/sessions', (route) => route.fulfill({ json: { sessions: [inProject] } }))
  await page.route(/\/api\/sessions\/9401$/, (route) => route.fulfill({ json: { session: inProject, role: null, busy: null } }))
  await page.route('**/api/sessions/*/messages', (route) => route.fulfill({ json: { messages: [] } }))
  await page.route(/\/api\/projects(\?.*)?$/, (route) => route.fulfill({ json: { projects: [project], limits: {} } }))
  await page.route('**/api/projects/77/sessions**', (route) => route.fulfill({ json: { sessions: [inProject] } }))
  await page.goto(`${baseURL}/#/chat/9401`)
  await expect(page.getByTestId('sidebar-project-toggle')).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('nav').getByText('Alpha kickoff')).toBeVisible()
  await page.getByTestId('sidebar-project-toggle').click() // folding it again sticks while the same chat stays open
  await expect(page.getByTestId('sidebar-project-toggle')).toHaveAttribute('aria-expanded', 'false')
  await ctx.close()
})
