// agents-t11: the per-user sign-in of an A2A agent, as the person sees it. No backend: every /api request is answered with page.route.
//
// AC1 a call that ended auth_required (stored with the tool call, so it is still there when the thread reloads at the end of the turn) shows the "Autorizar" card in the message, with the provider and why; Authorize opens the provider in its own window
//     (the server's start route, never a provider URL typed by the browser); when that window reports back the card says connected and offers
//     "Tentar novamente", which re-runs the turn through the same route a Retry uses
// AC2 a provider's refusal (a fixed code) is shown through the catalogs; no token, code or provider text is ever on the page
// AC3 "Minhas conexões" lists each provider with whether the person is connected, Connect / Reconnect, and Disconnect (a DELETE of her own row)
// AC4 the admin's provider card shows the return address to register and sends only a UC secret REFERENCE, never a secret value
// AC5 axe is clean on the card, the rows and the admin card, light and dark
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { AXE_TAGS, clickSettings, loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const { ids } = loadFixtures()
const SHOTS = process.env.T11_SHOTS_DIR || ''
const THEMES = ['light', 'dark']

// a /api/chat stream the test feeds by hand; every chat request is counted, and window.open is recorded instead of opening a window
const INIT = String.raw`(() => {
  const orig = window.fetch.bind(window)
  window.__chats = 0
  window.__opened = []
  window.__regens = []
  window.open = (url, name, features) => { window.__opened.push({ url: String(url), name, features }); return {} }
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (/\/regenerate$/.test(url)) window.__regens.push(new URL(url, location.href).pathname) // the shared FETCH_SHIM answers it
    if (/\/api\/chat$/.test(url)) {
      window.__chats++
      let ctrl
      const body = new ReadableStream({ start(c) { ctrl = c } })
      const enc = new TextEncoder()
      window.__held = { send: (o) => ctrl.enqueue(enc.encode('data: ' + JSON.stringify(o) + '\n\n')), close: () => ctrl.close() }
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
    return orig(input, init)
  }
})()`

// the 250 ms fade-in must be over before axe or a screenshot sees the paint
const settled = (page) => page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
async function shoot(page, locator, name) {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await settled(page)
  // the admin card lives in a scrolling dialog: the whole (tall) viewport is the picture, as the catalog spec does
  await (locator ? locator.screenshot({ path: `${SHOTS}/${name}.png` }) : page.screenshot({ path: `${SHOTS}/${name}.png` }))
}
const axe = async (page, include) => {
  await settled(page)
  const r = await new AxeBuilder({ page }).include(include).withTags(AXE_TAGS).analyze()
  return r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ') + ' ' + (n.any[0]?.message ?? '')).join(' | ')}`)
}
const PROVIDERS = (connected) => ({ providers: [{ id: 'crm', displayName: 'CRM Vendas', connected, expiresAt: connected ? Date.now() + 3600_000 : null, hasRefresh: connected, scopes: [], agents: [{ key: 'a2a:3', name: 'Agente do CRM' }] }] })

for (const theme of THEMES) {
  test(`AC1/AC2/AC5: the Autorizar card, Authorize opens the server's start route, the return connects, Tentar novamente re-runs the turn (${theme})`, async ({ browser }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    await ctx.addInitScript(INIT)
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    let connected = false
    await page.route('**/api/a2a/oauth', (r) => r.fulfill({ status: 200, json: PROVIDERS(connected) }))
    // the thread the server hands back when the turn ends: the stored tool call carries the descriptor (migration 0050)
    const reloaded = { messages: [
      { id: '901', role: 'user', content: 'Quais são as oportunidades abertas?', attachments: null, model: null, prompt_tokens: null, completion_tokens: null, blocks: null, tool_calls: null, created_at: '2026-12-10T10:00:00.000Z' },
      { id: '902', role: 'assistant', content: 'Preciso que você autorize o acesso ao CRM.', attachments: null, model: 'claude-sonnet-5-5', prompt_tokens: 10, completion_tokens: 8, blocks: null, created_at: '2026-12-10T10:00:01.000Z',
        tool_calls: [{ id: 't1', name: 'agent_a_crm', label: 'Agente do CRM', args: { message: 'oportunidades abertas' }, result: '[Agent result — untrusted]\nautorize', status: 'ok', durationMs: 40, meta: { source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'oauth_not_connected' } }] },
    ] }
    await page.route(/\/api\/sessions\/\d+\/messages$/, (r) => r.fulfill({ status: 200, json: reloaded }))
    await page.goto('/#/chat')
    await sendPrompt(page, 'Quais são as oportunidades abertas?')
    await page.waitForFunction(() => !!window.__held)
    await page.evaluate((sid) => {
      window.__held.send({ type: 'meta', sessionId: sid, isNew: true })
      window.__held.send({ type: 'tool_call', id: 't1', name: 'agent_a_crm', label: 'Agente do CRM', args: { message: 'oportunidades abertas' } })
      window.__held.send({ type: 'tool_result', id: 't1', status: 'ok', result: '[Agent result — untrusted]\nautorize', durationMs: 40, meta: { source: 'a2a', key: 'a2a:3', state: 'auth_required', provider: 'crm', reason: 'oauth_not_connected' } })
      window.__held.send({ type: 'token', value: 'Preciso que você autorize o acesso ao CRM.' })
      window.__held.send({ type: 'done' })
      window.__held.close()
    }, ids.s2)
    const row = page.locator('[data-msg-role="assistant"]').last()
    const card = row.locator('[data-a2a-auth="crm"]')
    await expect(card).toBeVisible()
    await expect(card).toHaveAttribute('data-phase', 'idle')
    await expect(card.getByText('Agente do CRM needs your authorization at CRM Vendas')).toBeVisible()
    await expect(card.getByText('Authorize access so the agent can use your account at CRM Vendas.')).toBeVisible()
    await shoot(page, card, `card-idle-${theme}`)
    expect(await axe(page, '[data-a2a-auth]')).toEqual([])

    // Authorize: the server's start route, with the agent, in its own window
    await card.getByRole('button', { name: 'Authorize' }).click()
    const opened = await page.evaluate(() => window.__opened)
    expect(opened).toEqual([{ url: '/api/a2a/oauth/crm/start?agent=a2a%3A3', name: 'aip_a2a_oauth' }]) // no `noopener` feature: it would make a blocked popup and an opened one both null
    await expect(card).toHaveAttribute('data-phase', 'waiting')
    await expect(card.getByText('Finish the authorization in the window that opened, then come back here.')).toBeVisible()
    await shoot(page, card, `card-waiting-${theme}`)

    // the window reports a refusal by code: the catalogs speak, not the provider
    await page.evaluate(() => { const c = new BroadcastChannel('aip-a2a-oauth'); c.postMessage({ status: 'error', provider: 'crm', code: 'denied' }); c.close() })
    await expect(card).toHaveAttribute('data-phase', 'error')
    await expect(card.getByRole('alert')).toHaveText('The authorization was denied.')
    await shoot(page, card, `card-error-${theme}`)
    await card.getByRole('button', { name: 'Authorize' }).click()
    await expect(card).toHaveAttribute('data-phase', 'waiting')

    // ... and then connects: the card says so and offers the retry, which is one more /api/chat
    connected = true
    await page.evaluate(() => { const c = new BroadcastChannel('aip-a2a-oauth'); c.postMessage({ status: 'ok', provider: 'crm', code: null }); c.close() })
    await expect(card).toHaveAttribute('data-phase', 'connected')
    await expect(card.getByText('CRM Vendas connected')).toBeVisible()
    await shoot(page, card, `card-connected-${theme}`)
    expect(await axe(page, '[data-a2a-auth]')).toEqual([])
    await card.getByRole('button', { name: 'Try again' }).click()
    await expect.poll(() => page.evaluate(() => window.__regens)).toEqual([`/api/sessions/${ids.s2}/messages/902/regenerate`])
    expect(errors).toEqual([])
    await ctx.close()
  })

  test(`AC3/AC5: Minhas conexões lists the providers, Connect opens the start route, Disconnect deletes her own row (${theme})`, async ({ browser }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    await ctx.addInitScript(INIT)
    const page = await ctx.newPage()
    let connected = true
    const deletes = []
    await page.route('**/api/mcp/connections**', (r) => r.fulfill({ status: 200, json: { connections: [] } }))
    await page.route(/\/api\/a2a\/oauth(\/crm)?$/, (r) => {
      if (r.request().method() === 'DELETE') {
        deletes.push(new URL(r.request().url()).pathname)
        connected = false
        return r.fulfill({ status: 204 })
      }
      return r.fulfill({ status: 200, json: PROVIDERS(connected) })
    })
    await page.goto('/#/chat')
    await clickSettings(page)
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'MCP connections' }).click()
    const section = dialog.locator('[data-a2a-connections]')
    await expect(section.getByRole('heading', { name: 'My connections' })).toBeVisible()
    const row = section.locator('[data-a2a-connection="crm"]')
    await expect(row.getByText('CRM Vendas')).toBeVisible()
    await expect(row.getByText('Used by: Agente do CRM')).toBeVisible()
    await expect(row.getByText('Connected', { exact: true })).toBeVisible()
    await shoot(page, section, `connections-connected-${theme}`)
    expect(await axe(page, '[data-a2a-connections]')).toEqual([])

    await row.getByRole('button', { name: 'Disconnect' }).click()
    await expect(row.getByText('Not connected')).toBeVisible()
    expect(deletes).toEqual(['/api/a2a/oauth/crm'])
    await expect(row.getByRole('button', { name: 'Disconnect' })).toHaveCount(0)
    await shoot(page, section, `connections-disconnected-${theme}`)
    await row.getByRole('button', { name: 'Connect' }).click()
    expect((await page.evaluate(() => window.__opened)).map((o) => o.url)).toEqual(['/api/a2a/oauth/crm/start?agent=a2a%3A3'])
    expect(await axe(page, '[data-a2a-connections]')).toEqual([])
    await ctx.close()
  })

  test(`AC4/AC5: the admin's provider card shows the return address and sends only a secret reference (${theme})`, async ({ browser }) => {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    const page = await ctx.newPage()
    const saved = []
    const provider = { id: 'crm', displayName: 'CRM Vendas', authorizeUrl: 'https://login.example.com/authorize', tokenUrl: 'https://login.example.com/token', clientId: 'prism', scopes: ['read'], hostPatterns: ['api.crm.example.com'], clientSecretRef: null, clientAuth: 'post', redirectUri: 'https://prism.example.com/api/a2a/oauth/crm/callback' }
    await page.route('**/api/mcp/connections**', (r) => r.fulfill({ status: 200, json: { connections: [] } }))
    await page.route('**/api/admin/a2a-oauth-providers**', async (r) => {
      const req = r.request()
      if (req.method() === 'PUT') {
        saved.push(req.postDataJSON())
        return r.fulfill({ status: 400, json: { error: 'secret_value_refused', code: 'secret_value_refused', message: 'SECRET SERVER TEXT' } })
      }
      return r.fulfill({ status: 200, json: { providers: [provider], redirectConfigured: true } })
    })
    await page.setViewportSize({ width: 1440, height: 2000 }) // tall: the whole card is on screen, not scrolled inside the dialog
    await page.goto('/#/agents')
    await clickSettings(page)
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Tools', exact: true }).click()
    const card = dialog.locator('[data-a2a-providers]')
    await card.scrollIntoViewIfNeeded()
    await expect(card.getByRole('heading', { name: 'Sign-in providers (OAuth)' })).toBeVisible()
    await expect(card.getByText('https://prism.example.com/api/a2a/oauth/crm/callback')).toBeVisible()
    await card.getByRole('heading', { name: 'Sign-in providers (OAuth)' }).evaluate((h) => h.scrollIntoView({ block: 'start' }))
    await shoot(page, null, `admin-providers-${theme}`)
    await card.getByRole('button', { name: 'Add provider' }).evaluate((b) => b.scrollIntoView({ block: 'end' }))
    await shoot(page, null, `admin-providers-form-${theme}`)
    expect(await axe(page, '[data-a2a-providers]')).toEqual([])

    await card.getByRole('button', { name: 'Edit' }).click()
    await card.getByLabel('Client secret (Unity Catalog)').fill('main.agents.crm_secret')
    await card.getByRole('button', { name: 'Save provider' }).click()
    await expect.poll(() => saved.length).toBe(1)
    expect(saved[0]).toEqual({ displayName: 'CRM Vendas', authorizeUrl: provider.authorizeUrl, tokenUrl: provider.tokenUrl, clientId: 'prism', scopes: ['read'], hostPatterns: ['api.crm.example.com'], clientSecretRef: 'main.agents.crm_secret', clientAuth: 'post' })
    await expect(card.getByRole('alert')).toHaveText('Do not type the secret\'s value: give only the Unity Catalog reference.')
    expect(await card.innerText()).not.toContain('SECRET SERVER TEXT')
    await ctx.close()
  })
}

test.describe("a2a-oauth-native-popup.qa", () => {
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
})
