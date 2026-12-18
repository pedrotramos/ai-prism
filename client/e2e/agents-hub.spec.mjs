// agents-t6: the Agents tab (#/agents). One list of every agent the caller can run, from every source, with a source badge as the only
// distinction; "Create agent" opens the Studio entry; "Use in chat" opens a new chat with the `@` chip already in. /api/agent-catalog is
// answered with page.route (no backend). The legacy scheduled-agents panel lives on #/agents/schedules (agents.spec.mjs).
//
// AC1 the sidebar entry is always there (the scheduled-agents status is off here), and opens the tab
// AC2 cards carry the source badge (Studio, A2A, Unity Gateway); the filters All, Mine, Shared with me, Unity Gateway, A2A narrow the list
// AC3 Unity Gateway and A2A answer with a calm empty state when no such agent exists (never an error)
// AC4 a card opens a drawer (modal: Escape closes and gives the focus back); "Use in chat" opens a new chat with the chip, which sends mentionedAgents
// AC5 "Create agent" opens the Studio entry (the form that names the agent; the Studio itself is agent-studio.spec.mjs)
// AC6 loading, error with Retry, and "turned off by the administrator" (404 agents_disabled) states
// AC7 axe clean, light and dark and on a phone; the filters are reachable by keyboard
// Screenshots go to AGENTS_HUB_SHOTS when set.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { AXE_TAGS, newVariantContext } from './lib.mjs'

const card = (key, source, over = {}) => ({ key, source, subtype: source === 'studio' ? 'studio' : source === 'unity' ? 'serving' : 'external', name: key, description: '', access: 'owner', state: 'ready', streaming: false, runsAs: 'invoker', toolName: 'agent_' + key.replace(/\W/g, '_'), updatedAt: '2026-12-01T00:00:00.000Z', ...over })
const MINE = card('studio:12', 'studio', { name: 'Weekly report', description: 'Summarises last week for the team' })
const SHARED = card('studio:7', 'studio', { name: 'Contract checker', description: 'Flags risky clauses', access: 'user', ownerLabel: 'ana@example.com' })
const UNITY = card('unity:serving:fraud', 'unity', { name: 'Fraud scorer', description: 'Scores a transaction', access: 'user' })
const A2A = card('a2a:4', 'a2a', { name: 'Travel desk', description: 'Books trips', access: 'user' })
const SHOTS = process.env.AGENTS_HUB_SHOTS

async function open(browser, variant, { agents = [MINE, SHARED], sources, catalog, hash = '#/agents', delayMs = 0 } = {}) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  await page.route('**/api/agents/status', (r) => r.fulfill({ status: 200, json: { enabled: false, reason: 'env_off' } }))
  await page.route('**/api/agent-catalog**', async (r) => {
    if (delayMs) await new Promise((res) => setTimeout(res, delayMs))
    if (catalog) return r.fulfill(catalog)
    return r.fulfill({ status: 200, json: { agents, sources: sources ?? [{ source: 'studio', ok: true }] } })
  })
  await page.addInitScript(() => {
    const inner = window.fetch
    window.__payloads = []
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (/\/api\/chat$/.test(url) && init?.body instanceof FormData) window.__payloads.push(JSON.parse(String(init.body.get('payload'))))
      return inner(input, init)
    }
  })
  await page.goto('/' + hash)
  return { ctx, page }
}
const filter = (page, name) => page.getByRole('group', { name: 'Filter agents' }).getByRole('button', { name: new RegExp(`^${name}`) })
const cards = (page) => page.getByRole('list', { name: 'Agents you can use' }).getByRole('listitem')
// every running CSS animation or transition (the drawer slide, a fade) has finished: axe and the screenshots read settled colours
const settled = (page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))))
const axe = async (page) => {
  await settled(page)
  const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
  expect(r.violations, JSON.stringify(r.violations.map((v) => v.id))).toEqual([])
}
const shot = async (page, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await settled(page)
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

test('AC1: the sidebar entry is always visible and opens the Agents tab', async ({ browser }) => {
  const { ctx, page } = await open(browser, { theme: 'light', mobile: false }, { hash: '#/chat' })
  await expect(page.locator('[data-user-menu-trigger]').first()).toBeVisible()
  // the scheduled-agents status is off, and there is no "Scheduled agents" entry, but "Agents" is there
  await expect(page.getByRole('button', { name: 'Scheduled agents', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Agents', exact: true }).click()
  await expect(page).toHaveURL(/#\/agents$/)
  await expect(page.getByRole('heading', { name: 'Agents', level: 1 })).toBeVisible()
  await ctx.close()
})

for (const variant of [
  { theme: 'light', mobile: false },
  { theme: 'dark', mobile: false },
  { theme: 'light', mobile: true },
]) {
  const tag = `${variant.theme}-${variant.mobile ? 'mobile' : 'desktop'}`
  test(`AC2+AC7: source badges, filters, axe (${tag})`, async ({ browser }) => {
    const { ctx, page } = await open(browser, variant, { agents: [MINE, SHARED, UNITY, A2A], sources: [{ source: 'studio', ok: true }, { source: 'unity', ok: true }, { source: 'a2a', ok: true }] })
    await expect(cards(page)).toHaveCount(4)
    await expect(cards(page).filter({ hasText: 'Weekly report' }).getByText('Studio', { exact: true })).toBeVisible()
    await expect(cards(page).filter({ hasText: 'Fraud scorer' }).getByText('Unity Gateway', { exact: true })).toBeVisible()
    await expect(cards(page).filter({ hasText: 'Travel desk' }).getByText('A2A', { exact: true })).toBeVisible()
    await expect(cards(page).filter({ hasText: 'Contract checker' }).getByText('ana@example.com')).toBeVisible()
    await filter(page, 'Mine').click()
    await expect(cards(page)).toHaveCount(1)
    await expect(cards(page).first()).toContainText('Weekly report')
    await filter(page, 'Shared with me').click()
    await expect(cards(page)).toHaveCount(1)
    await expect(cards(page).first()).toContainText('Contract checker')
    await filter(page, 'Unity Gateway').click()
    await expect(cards(page).first()).toContainText('Fraud scorer')
    await filter(page, 'A2A').click()
    await expect(cards(page).first()).toContainText('Travel desk')
    await filter(page, 'All').click()
    await expect(cards(page)).toHaveCount(4)
    await page.getByRole('searchbox', { name: 'Search agents' }).fill('fraud')
    await expect(cards(page)).toHaveCount(1)
    await page.getByRole('searchbox', { name: 'Search agents' }).fill('')
    await settled(page)
    await shot(page, `hub-${tag}`)
    await axe(page)
    await ctx.close()
  })
}

test('AC2: the filters are reachable by keyboard', async ({ browser }) => {
  const { ctx, page } = await open(browser, { theme: 'light', mobile: false })
  await expect(cards(page)).toHaveCount(2)
  await filter(page, 'All').focus()
  await page.keyboard.press('Tab')
  await expect(filter(page, 'Mine')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(filter(page, 'Mine')).toHaveAttribute('aria-pressed', 'true')
  await expect(cards(page)).toHaveCount(1)
  await ctx.close()
})

test('AC3: Unity Gateway and A2A are empty states, not errors, while only Studio answers', async ({ browser }) => {
  const { ctx, page } = await open(browser, { theme: 'light', mobile: false })
  await filter(page, 'Unity Gateway').click()
  await expect(page.getByText('No Unity Gateway agents yet')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await filter(page, 'A2A').click()
  await expect(page.getByText('No A2A agents yet')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await shot(page, 'hub-empty-source-light')
  await axe(page)
  // a source that failed to answer is said, with the others still listed
  await ctx.close()
  const b = await open(browser, { theme: 'light', mobile: false }, { sources: [{ source: 'studio', ok: true }, { source: 'unity', ok: false, error: 'timeout' }] })
  await filter(b.page, 'Unity Gateway').click()
  await expect(b.page.getByText('Unity Gateway did not answer in time. Try again in a moment.')).toBeVisible()
  await b.ctx.close()
})

test('AC4: a card opens a drawer; Use in chat opens a new chat with the @ chip and sends mentionedAgents', async ({ browser }) => {
  const { ctx, page } = await open(browser, { theme: 'dark', mobile: false })
  const opener = cards(page).filter({ hasText: 'Weekly report' }).getByRole('button').first()
  await opener.click()
  const dlg = page.getByRole('dialog', { name: 'Weekly report' })
  await expect(dlg).toBeVisible()
  await expect(dlg.getByText('Summarises last week for the team')).toBeVisible()
  await settled(page)
  await shot(page, 'hub-drawer-dark')
  await axe(page)
  await page.keyboard.press('Escape')
  await expect(dlg).toHaveCount(0)
  await expect(opener).toBeFocused()
  await opener.click()
  await page.getByRole('dialog', { name: 'Weekly report' }).getByRole('button', { name: 'Use in chat' }).click()
  await expect(page).toHaveURL(/#\/chat$/)
  const chips = page.locator('[data-agent-chips]')
  await expect(chips.getByText('@Weekly report')).toBeVisible()
  await expect(chips.getByText('Studio')).toBeVisible()
  await page.getByRole('textbox', { name: 'Message' }).fill('go')
  await page.keyboard.press('Enter')
  await expect.poll(() => page.evaluate(() => window.__payloads.length)).toBe(1)
  expect((await page.evaluate(() => window.__payloads[0])).mentionedAgents).toEqual(['studio:12'])
  await ctx.close()
})

test('AC5: Create agent opens the Studio entry, a form that names the agent', async ({ browser }) => {
  const { ctx, page } = await open(browser, { theme: 'light', mobile: false })
  await page.getByRole('button', { name: 'Create agent' }).click()
  await expect(page).toHaveURL(/#\/agents\/new$/)
  await expect(page.getByRole('heading', { name: 'Agent Studio', level: 1 })).toBeVisible()
  await expect(page.getByLabel('Name', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create and open the Studio' })).toBeDisabled() // nothing typed yet
  await page.getByRole('button', { name: 'Back to agents' }).click()
  await expect(page).toHaveURL(/#\/agents$/)
  await ctx.close()
})

test('AC6: loading, error with Retry, nothing yet, and turned off by the administrator', async ({ browser }) => {
  const a = await open(browser, { theme: 'light', mobile: false }, { delayMs: 800 })
  await expect(a.page.getByRole('status').filter({ hasText: 'Loading agents' })).toBeVisible()
  await expect(cards(a.page)).toHaveCount(2)
  await a.ctx.close()

  const b = await open(browser, { theme: 'light', mobile: false }, { catalog: { status: 500, json: { error: 'internal_error', code: 'internal_error' } } })
  await expect(b.page.getByRole('alert')).toContainText('Could not load the agents')
  await b.page.unroute('**/api/agent-catalog**')
  await b.page.route('**/api/agent-catalog**', (r) => r.fulfill({ status: 200, json: { agents: [MINE], sources: [{ source: 'studio', ok: true }] } }))
  await b.page.getByRole('button', { name: 'Try again' }).click()
  await expect(cards(b.page)).toHaveCount(1)
  await b.ctx.close()

  const c = await open(browser, { theme: 'light', mobile: false }, { agents: [] })
  await expect(c.page.getByText('No agents yet')).toBeVisible()
  await shot(c.page, 'hub-empty-light')
  await axe(c.page)
  await c.ctx.close()

  const d = await open(browser, { theme: 'dark', mobile: false }, { catalog: { status: 404, json: { error: 'agents_disabled', code: 'agents_disabled' } } })
  await expect(d.page.getByText('Agents are turned off by your administrator')).toBeVisible()
  await expect(d.page.getByRole('button', { name: 'Create agent' })).toHaveCount(0)
  await shot(d.page, 'hub-disabled-dark')
  await axe(d.page)
  await d.ctx.close()
})

test('a seeded agent does not leak into a second chat', async ({ browser }) => {
  const { ctx, page } = await open(browser, { theme: 'light', mobile: false })
  const opener = cards(page).filter({ hasText: 'Weekly report' }).getByRole('button').first()
  await opener.click()
  await page.getByRole('dialog', { name: 'Weekly report' }).getByRole('button', { name: 'Use in chat' }).click()
  const chips = page.locator('[data-agent-chips]')
  await expect(chips.getByText('@Weekly report')).toBeVisible()

  await page.getByRole('button', { name: 'New chat', exact: true }).click()
  // New chat leaves through an async guard: wait for the chip to go instead of reading it once
  await expect(chips).toHaveCount(0)
  await page.getByRole('textbox', { name: 'Message' }).fill('other chat')
  await page.keyboard.press('Enter')
  await expect.poll(() => page.evaluate(() => window.__payloads.length)).toBe(1)
  const payload = await page.evaluate(() => window.__payloads[0])
  expect(payload.mentionedAgents ?? []).toEqual([])
  await ctx.close()
})
