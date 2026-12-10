import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const { ids } = loadFixtures()

test('a real noopener popup leaves the OAuth card waiting instead of reporting an error', async ({ browser }) => {
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  try {
    const page = await ctx.newPage()
    let connected = false
    await page.route('**/api/a2a/oauth', (r) => r.fulfill({ status: 200, json: { providers: [{ id: 'crm', displayName: 'CRM Vendas', connected, expiresAt: null, hasRefresh: false, scopes: [], agents: [{ key: 'a2a:3', name: 'Agente do CRM' }] }] } }))
    await page.route('**/api/a2a/oauth/crm/start*', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>OAuth test</title>' }))
    await page.route(/\/api\/sessions\/\d+\/messages$/, (r) => r.fulfill({ status: 200, json: { messages: [
      { id: '901', role: 'user', content: 'Open CRM opportunities', attachments: null, model: null, prompt_tokens: null, completion_tokens: null, blocks: null, tool_calls: null, created_at: '2026-12-10T10:00:00.000Z' },
      { id: '902', role: 'assistant', content: 'Authorize CRM access.', attachments: null, model: 'claude-sonnet-5-5', prompt_tokens: 10, completion_tokens: 8, blocks: null, created_at: '2026-12-10T10:00:01.000Z', tool_calls: [{ id: 't1', name: 'agent_a_crm', label: 'Agente do CRM', args: { message: 'opportunities' }, result: 'authorize', status: 'ok', durationMs: 40, meta: { source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'oauth_not_connected' } }] },
    ] } }))
    await page.goto('/#/chat')
    await sendPrompt(page, 'Open CRM opportunities')
    await page.waitForFunction(() => !!window.__sse)
    await page.evaluate((sid) => {
      window.__sse.push({ type: 'meta', sessionId: sid, isNew: true })
      window.__sse.push({ type: 'tool_call', id: 't1', name: 'agent_a_crm', label: 'Agente do CRM', args: { message: 'opportunities' } })
      window.__sse.push({ type: 'tool_result', id: 't1', status: 'ok', result: 'authorize', durationMs: 40, meta: { source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'oauth_not_connected' } })
      window.__sse.push({ type: 'token', value: 'Authorize CRM access.' })
      window.__sse.push({ type: 'done' })
      window.__sse.end()
      const nativeOpen = window.open
      window.__nativeOpenReturnedNull = null
      window.open = (...args) => {
        const opened = nativeOpen.apply(window, args)
        window.__nativeOpenReturnedNull = opened === null
        return opened
      }
    }, ids.s2)
    const card = page.locator('[data-msg-role="assistant"]').last().locator('[data-a2a-auth="crm"]')
    await expect(card).toBeVisible()
    const popupPromise = page.waitForEvent('popup')
    await card.getByRole('button', { name: 'Authorize' }).click()
    const popup = await popupPromise
    await popup.waitForLoadState('domcontentloaded')
    // not opened with noopener: the native call hands back the window (null would mean blocked), and the page cuts its opener at once
    expect(await page.evaluate(() => window.__nativeOpenReturnedNull)).toBe(false)
    expect(await popup.evaluate(() => window.opener)).toBe(null)
    expect(new URL(popup.url()).pathname).toBe('/api/a2a/oauth/crm/start')
    await expect(card).toHaveAttribute('data-phase', 'waiting')
  } finally {
    await ctx.close()
  }
})
