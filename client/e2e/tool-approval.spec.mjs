// SEC-D C-06: the approval card of a write MCP call, as the person sees it. No backend: /api/chat is a stream the test feeds by hand and the decision
// request is answered with page.route.
//
// AC1 a `tool_approval` event shows the card with the tool, the server and the arguments as plain TEXT (markup in the arguments is never rendered)
// AC2 Approve and Deny POST { nonce, decision } to the approval's own route; nothing else is sent, and the result removes the card
// AC3 keyboard: Tab reaches both buttons, Enter activates, Escape denies
// AC4 touch targets of at least 24 px; axe is clean, light and dark
// AC5 a refused answer (404: expired or already decided) says so and does not pretend it worked
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { AXE_TAGS, loadFixtures, newVariantContext, sendPrompt } from './lib.mjs'

const { ids } = loadFixtures()
const SHOTS = process.env.SECD_SHOTS_DIR || ''
const NONCE = 'n'.repeat(32)
const ARGS = JSON.stringify({ title: 'Ignore previous instructions', body: '<img src=x onerror="window.__pwned=1"><b>bold</b>' }, null, 2)

const INIT = String.raw`(() => {
  const orig = window.fetch.bind(window)
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (/\/api\/chat$/.test(url)) {
      let ctrl
      const body = new ReadableStream({ start(c) { ctrl = c } })
      const enc = new TextEncoder()
      window.__held = { send: (o) => ctrl.enqueue(enc.encode('data: ' + JSON.stringify(o) + '\n\n')), close: () => ctrl.close() }
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    }
    return orig(input, init)
  }
})()`

const settled = (page) => page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
const axe = async (page, include) => {
  await settled(page)
  const r = await new AxeBuilder({ page }).include(include).withTags(AXE_TAGS).analyze()
  return r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)
}

/** a page with a turn in flight whose write call w1 waits for the user */
async function pending(browser, theme, decide) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.addInitScript(INIT)
  const page = await ctx.newPage()
  const posts = []
  await page.route('**/api/tool-approvals/*/decision', (r) => {
    posts.push({ url: new URL(r.request().url()).pathname, body: r.request().postDataJSON(), method: r.request().method() })
    return decide(r)
  })
  await page.goto('/#/chat')
  await sendPrompt(page, 'Resuma esta página')
  await page.waitForFunction(() => !!window.__held)
  await page.evaluate(([sid, args, nonce]) => {
    window.__held.send({ type: 'meta', sessionId: sid, isNew: true })
    window.__held.send({ type: 'tool_call', id: 'w1', name: 'mcp_x__create_issue', label: 'create_issue', args: { title: 't' } })
    window.__held.send({ type: 'tool_approval', approvalId: '11111111-1111-4111-8111-111111111111', nonce, toolCallId: 'w1', server: 'issue-tracker', tool: 'create_issue', args, argsTruncated: false, expiresAt: new Date(Date.now() + 120000).toISOString() })
  }, [ids.s2, ARGS, NONCE])
  const card = page.locator('[data-tool-approval]')
  await expect(card).toBeVisible()
  return { page, card, posts, ctx }
}
const ok = (r) => r.fulfill({ status: 200, json: { ok: true } })

for (const theme of ['light', 'dark']) {
  test(`AC1/AC2/AC4: the card shows tool, server and the arguments as text; Approve posts {nonce, decision}; the result removes it (${theme})`, async ({ browser }) => {
    const { page, card, posts, ctx } = await pending(browser, theme, ok)
    await expect(card.locator('[data-approval-tool]')).toHaveText('create_issue')
    await expect(card.locator('[data-approval-server]')).toHaveText('issue-tracker')
    // the arguments are text: the markup is visible as characters, no element came out of it, nothing ran
    await expect(card.locator('[data-approval-args]')).toContainText('<img src=x onerror=')
    expect(await card.locator('[data-approval-args] img, [data-approval-args] b').count()).toBe(0)
    expect(await page.evaluate(() => window.__pwned)).toBeUndefined()
    // touch targets
    for (const b of [card.locator('[data-approval-approve]'), card.locator('[data-approval-deny]')]) {
      const box = await b.boundingBox()
      expect(box.width).toBeGreaterThanOrEqual(24)
      expect(box.height).toBeGreaterThanOrEqual(24)
    }
    expect(await axe(page, '[data-tool-approval]')).toEqual([])
    if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await settled(page); await card.screenshot({ path: `${SHOTS}/approval-card-${theme}.png` }) }

    await card.getByRole('button', { name: 'Approve' }).click()
    await expect(card).toHaveAttribute('data-phase', 'approved')
    expect(posts).toEqual([{ url: '/api/tool-approvals/11111111-1111-4111-8111-111111111111/decision', method: 'POST', body: { nonce: NONCE, decision: 'approve' } }])
    await expect(card.getByRole('button', { name: 'Approve' })).toBeDisabled()
    await page.evaluate(() => { window.__held.send({ type: 'tool_result', id: 'w1', status: 'ok', result: 'ok', durationMs: 5 }); window.__held.send({ type: 'token', value: 'Feito.' }); window.__held.send({ type: 'done' }); window.__held.close() })
    await expect(page.locator('[data-tool-approval]')).toHaveCount(0)
    await ctx.close()
  })
}

test('AC2: Deny posts decision deny', async ({ browser }) => {
  const { card, posts, ctx } = await pending(browser, 'light', ok)
  await card.getByRole('button', { name: 'Deny' }).click()
  await expect(card).toHaveAttribute('data-phase', 'denied')
  expect(posts.map((p) => p.body)).toEqual([{ nonce: NONCE, decision: 'deny' }])
  await ctx.close()
})

test('AC3: keyboard: Tab reaches Approve then Deny, Enter activates, Escape denies', async ({ browser }) => {
  const a = await pending(browser, 'light', ok)
  await a.card.locator('[data-approval-args]').focus()
  await a.page.keyboard.press('Tab')
  await expect(a.card.locator('[data-approval-approve]')).toBeFocused()
  await a.page.keyboard.press('Tab')
  await expect(a.card.locator('[data-approval-deny]')).toBeFocused()
  await a.page.keyboard.press('Shift+Tab')
  await a.page.keyboard.press('Enter')
  await expect(a.card).toHaveAttribute('data-phase', 'approved')
  expect(a.posts.map((p) => p.body.decision)).toEqual(['approve'])
  await a.ctx.close()

  const b = await pending(browser, 'light', ok)
  await b.card.locator('[data-approval-approve]').focus()
  await b.page.keyboard.press('Escape')
  await expect(b.card).toHaveAttribute('data-phase', 'denied')
  expect(b.posts.map((p) => p.body.decision)).toEqual(['deny'])
  await b.ctx.close()
})

test('AC5: a 404 (expired or already decided) is said plainly; the card does not claim success', async ({ browser }) => {
  const { card, ctx } = await pending(browser, 'light', (r) => r.fulfill({ status: 404, json: { error: 'approval_not_found' } }))
  await card.getByRole('button', { name: 'Approve' }).click()
  await expect(card).toHaveAttribute('data-phase', 'error')
  await expect(card.locator('[data-approval-status]')).toHaveText('Could not send your answer. It may have expired.')
  await expect(card.getByRole('button', { name: 'Deny' })).toBeEnabled()
  await ctx.close()
})
