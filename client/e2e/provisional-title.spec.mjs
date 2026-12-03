// Item 25: a new chat shows up in the sidebar the moment its first message is accepted,
// under a provisional title (the prompt's first ~40 characters); the AI title then renames
// the SAME entry in place. Every endpoint is answered with page.route; the sessions list
// stays stale (as the real one does until the turn ends), so the entry must come from the
// stream's `meta` event.
import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS } from './lib.mjs'

const NEW_ID = '9101'

test('AC1/AC2/AC4: entry exists while the stream is open, is renamed in place, count stays 1', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  // the mocked server: the session list is stale until the turn ends, then it holds the chat (as the real one does)
  const server = { sessions: [], messages: [] }
  await page.route('**/api/sessions', (route) => route.fulfill({ json: { sessions: server.sessions } }))
  await page.route('**/api/sessions/*/messages', (route) => route.fulfill({ json: { messages: server.messages } }))
  await SCREENS.welcome(page, baseURL, {})
  await page.locator('textarea').first().fill('Compare a receita por região do terceiro trimestre com o ano anterior')
  await page.locator('button[title="Send"]').click()
  await page.waitForFunction(() => !!window.__sse)
  await page.evaluate((id) => window.__sse.push({ type: 'meta', sessionId: id, isNew: true, title: 'Compare a receita por região do terceiro…' }), NEW_ID)
  const rows = page.locator('nav').getByText(/^Compare a receita por região do terceiro…$/)
  await expect(rows).toHaveCount(1) // stream still open: no token, no done yet
  await page.evaluate((id) => window.__sse.push({ type: 'title', title: 'Receita regional T3', sessionId: id }), NEW_ID)
  await expect(page.locator('nav').getByText('Receita regional T3')).toHaveCount(1)
  await expect(page.locator('nav').getByText(/^Compare a receita/)).toHaveCount(0)
  server.sessions = [{ id: NEW_ID, title: 'Receita regional T3', model: 'databricks-claude-sonnet-5-5', system_prompt: '', enabled_tools: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString(), project_id: null, ephemeral: false, attachment_names: [] }]
  server.messages = [{ id: '1', role: 'user', content: 'Compare' }, { id: '2', role: 'assistant', content: 'an answer' }]
  await page.evaluate(() => { window.__sse.push({ type: 'token', value: 'an answer' }); window.__sse.push({ type: 'done' }); window.__sse.end() })
  await expect(page.getByText('an answer').first()).toBeVisible()
  // after the end-of-turn reload the list still holds exactly one entry for the chat
  await expect(page.locator('nav').getByText('Receita regional T3')).toHaveCount(1)
  await ctx.close()
})
