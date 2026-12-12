// agents-t5: `@` in the composer lists the agents the caller can run and inserts a chip (state, not text); the chip's key goes out as
// `mentionedAgents` on the turn. /api/agent-catalog is answered with page.route (the shared fixture answers it empty), so no backend is needed.
//
// AC1 `@` opens the agents listbox (combobox pattern), filtered as you type; Esc closes it; the "/" menu is untouched
// AC2 picking one (Enter, or a click) removes the `@query` from the text, adds a chip with its source badge, and the chip can be removed
// AC3 the send carries `mentionedAgents` with the picked key; the text sent has no "@name"
// AC4 a mention inside a word (an e-mail) opens nothing; no agents means no menu
// AC5 axe clean with the list open and with the chip, light and dark
// Screenshots (light and dark) go to AGENT_MENTION_SHOTS when set.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { loadFixtures, newVariantContext, SCREENS, AXE_TAGS } from './lib.mjs'

const { ids } = loadFixtures()
const AGENTS = [
  { key: 'studio:12', source: 'studio', subtype: 'studio', name: 'Weekly report', description: 'Summarises last week for the team', access: 'owner', state: 'ready', streaming: false, runsAs: 'invoker', toolName: 'agent_s_12', updatedAt: '2026-12-01T00:00:00.000Z' },
  { key: 'studio:7', source: 'studio', subtype: 'studio', name: 'Contract checker', description: 'Flags risky clauses', access: 'user', ownerLabel: 'ana@example.com', state: 'ready', streaming: false, runsAs: 'invoker', toolName: 'agent_s_7', updatedAt: '2026-12-02T00:00:00.000Z' },
]
const SHOTS = process.env.AGENT_MENTION_SHOTS

async function open(browser, baseURL, theme, agents = AGENTS) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/agent-catalog**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ agents, sources: [{ source: 'studio', ok: true }] }) }))
  // the harness answers /api/chat itself (FETCH_SHIM); this wrapper only records the payload field of the multipart body
  await page.addInitScript(() => {
    const inner = window.fetch
    window.__payloads = []
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (/\/api\/chat$/.test(url) && init?.body instanceof FormData) window.__payloads.push(JSON.parse(String(init.body.get('payload'))))
      return inner(input, init)
    }
  })
  await SCREENS.welcome(page, baseURL, ids)
  return { ctx, page, box: page.getByRole('textbox', { name: 'Message' }) }
}
const list = (page) => page.getByRole('listbox', { name: 'Agents you can call' })

for (const theme of ['light', 'dark']) {
  test(`@ lists agents, filters, picks into a chip and sends mentionedAgents (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page, box } = await open(browser, baseURL, theme)
    await box.focus()
    await page.keyboard.type('@')
    await expect(list(page)).toBeVisible()
    await expect(list(page).getByRole('option')).toHaveCount(2)
    await expect(page.getByRole('combobox', { name: 'Message' })).toHaveAttribute('aria-expanded', 'true')
    await page.waitForTimeout(400) // the popup's fade-in is done: axe and the screenshot read settled colours
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true })
      // the popup opens above the composer, outside its box: clip the page to the composer plus 320 px over it
      const bb = await page.locator('[data-composer]').boundingBox()
      const top = Math.max(0, bb.y - 320)
      await page.screenshot({ path: `${SHOTS}/at-list-${theme}.png`, clip: { x: Math.max(0, bb.x - 8), y: top, width: bb.width + 16, height: bb.y + bb.height - top + 8 } })
    }
    const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(results.violations, JSON.stringify(results.violations.map((v) => v.id))).toEqual([])
    await page.keyboard.type('contr')
    await expect(list(page).getByRole('option')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(list(page)).toHaveCount(0)
    await page.keyboard.type('z') // an edit brings it back, and "@contrz" matches nothing
    await expect(list(page)).toHaveCount(0)
    await box.fill('')
    await page.keyboard.type('Ask @rep')
    await expect(list(page).getByRole('option')).toHaveCount(1)
    await page.keyboard.press('Enter')
    await expect(list(page)).toHaveCount(0)
    await expect(box).toHaveValue('Ask ')
    await page.waitForTimeout(400)
    const chips = page.locator('[data-agent-chips]')
    await expect(chips.getByText('@Weekly report')).toBeVisible()
    await expect(chips.getByText('Studio')).toBeVisible()
    if (SHOTS) await page.locator('[data-composer]').screenshot({ path: `${SHOTS}/chip-${theme}.png` })
    const after = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
    expect(after.violations, JSON.stringify(after.violations.map((v) => v.id))).toEqual([])
    await page.keyboard.type('summarise')
    await page.keyboard.press('Enter')
    await expect.poll(() => page.evaluate(() => window.__payloads.length)).toBe(1)
    const payload = await page.evaluate(() => window.__payloads[0])
    expect(payload.mentionedAgents).toEqual(['studio:12'])
    expect(payload.prompt).not.toContain('@')
    await ctx.close()
  })
}

test('a chip can be removed; an e-mail address and a missing catalog open nothing', async ({ browser, baseURL }) => {
  const a = await open(browser, baseURL, 'light')
  await a.box.focus()
  await a.page.keyboard.type('@wee')
  await a.page.getByRole('option', { name: /Weekly report/ }).click()
  const chips = a.page.locator('[data-agent-chips]')
  await expect(chips.getByText('@Weekly report')).toBeVisible()
  await chips.getByRole('button', { name: 'Remove the agent Weekly report' }).click()
  await expect(a.page.locator('[data-agent-chips]')).toHaveCount(0)
  await a.box.fill('')
  await a.page.keyboard.type('write to bob@example.com')
  await expect(list(a.page)).toHaveCount(0)
  await a.ctx.close()
  const b = await open(browser, baseURL, 'light', [])
  await b.box.focus()
  await b.page.keyboard.type('@')
  await expect(list(b.page)).toHaveCount(0)
  await b.ctx.close()
})
