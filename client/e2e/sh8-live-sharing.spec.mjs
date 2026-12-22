// Live sharing UX (ui-polish-r3 SH8, design P8). Everything the server would say is answered with page.route (no backend): the share
// routes, the session payload (`share`, `busy`), the received shares and the artifacts list. The stubs the UI re-reads after a write
// are stateful (the lesson of #223): a create is visible in the next preview, a revoke empties it. Counts of requests, never timings.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import fs from 'node:fs'
import path from 'node:path'
import { newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()
const DESKTOP = { theme: 'dark', mobile: false }
const MOBILE = { theme: 'dark', mobile: true }
const LIGHT = { theme: 'light', mobile: false }
const EVIDENCE = process.env.EVIDENCE_DIR || ''
const shot = async (page, name) => {
  if (!EVIDENCE) return
  fs.mkdirSync(EVIDENCE, { recursive: true })
  await page.screenshot({ path: path.join(EVIDENCE, `${name}.png`) })
}
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv'
const ME = 'e2e-user@example.com'
const OWNER = 'ana.lima@example.com'
const at = (n) => new Date(Date.now() + n * 86400_000).toISOString()

// ---- the dialog ---------------------------------------------------------------------------------------------------------------------
const PREVIEW = (over = {}) => ({
  dataSources: [{ kind: 'file', label: 'plan.pdf', obo: false, count: 1, key: 'file:plan.pdf' }],
  requiresAcknowledgment: false,
  sharedToolPayloads: 'author_only',
  toolPayloadsPresent: false,
  snapshotBytes: 1200,
  authorCount: 1,
  existingShares: [],
  policy: { live: true, maxRole: 'manage' },
  ...over,
})
const SUMMARY = (over = {}) => ({ token: TOKEN, mode: 'live', kind: 'chat', title: 'Revenue by region', owner: ME, createdAt: at(-1), expiresAt: at(29), revokedAt: null, recipients: 1, myRole: 'owner', lastViewedAt: null, sessionId: String(ids.s1), artifact: null, ...over })

function shareServer(over = {}) {
  const s = { preview: PREVIEW(), posts: [], existing: [], recipients: [{ kind: 'user', principal: 'ana.lima@example.com', role: 'view' }], revoked: 0, roleChanges: [], calls: [], ...over }
  s.install = async (page) => {
    await page.route('**/api/shares**', async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      const p = url.pathname.replace(/^\/api\/shares\/?/, '')
      s.calls.push(`${req.method()} ${p}`)
      if (req.method() === 'GET' && p === 'preview') return route.fulfill({ json: { ...s.preview, existingShares: s.existing } })
      if (req.method() === 'POST' && p === '') {
        s.posts.push(req.postDataJSON())
        s.existing = [SUMMARY({ mode: req.postDataJSON().mode })]
        return route.fulfill({ status: 201, json: { token: TOKEN, url: `/api/shares/${TOKEN}`, mode: req.postDataJSON().mode, expiresAt: at(30), dataSources: [] } })
      }
      if (req.method() === 'GET' && p === `${TOKEN}/recipients`) return route.fulfill({ json: s.recipients })
      if (req.method() === 'PATCH' && p.startsWith(`${TOKEN}/recipients/`)) {
        const principal = decodeURIComponent(p.split('/').pop())
        const role = req.postDataJSON().role
        s.roleChanges.push({ principal, role })
        s.recipients = s.recipients.map((r) => (r.principal === principal ? { ...r, role } : r))
        return route.fulfill({ json: { role } })
      }
      if (req.method() === 'DELETE' && p === TOKEN) {
        s.revoked++
        s.existing = s.existing.filter((x) => x.token !== TOKEN)
        return route.fulfill({ status: 204, body: '' })
      }
      if (req.method() === 'GET' && p === '') return route.fulfill({ json: { items: s.existing, nextCursor: null } })
      return route.fulfill({ status: 404, json: { error: 'share_not_found' } })
    })
  }
  return s
}

async function openChat(browser, variant, install) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  await install(page)
  return { ctx, page }
}
const dialog = (page) => page.getByRole('dialog', { name: 'Share this chat' })

test('the dialog: live is enabled with the admin switch on, the role select appears in live only, and the post carries mode and roles', async ({ browser, baseURL }) => {
  const server = shareServer()
  const { ctx, page } = await openChat(browser, DESKTOP, (p) => server.install(p))
  await SCREENS['chat-rich'](page, baseURL, ids)
  await page.locator('[data-topbar-share]').click()
  await expect(dialog(page)).toBeVisible()
  const snapshot = dialog(page).getByRole('radio', { name: /Snapshot/ })
  const live = dialog(page).getByRole('radio', { name: 'Live' })
  await expect(snapshot).toBeChecked() // D83: snapshot is the default
  await expect(live).toBeEnabled()
  // snapshot: the fixed "View" (D87), no select
  await dialog(page).getByLabel('Add people or groups').fill('bruno@example.com')
  await dialog(page).getByRole('button', { name: 'Add', exact: true }).click()
  await expect(dialog(page).getByRole('combobox', { name: 'Permission for bruno@example.com' })).toHaveCount(0)
  // live: the select, view by default, up to the admin's maxRole
  await live.check()
  const select = dialog(page).getByRole('combobox', { name: 'Permission for bruno@example.com' })
  await expect(select).toHaveValue('view')
  await expect(select.locator('option')).toHaveText(['View', 'Edit', 'Manage'])
  await select.selectOption('edit')
  // the info icon explains the roles, and what live means
  await dialog(page).getByRole('button', { name: 'About sharing modes' }).click()
  await expect(dialog(page).getByRole('region', { name: 'About sharing modes' })).toContainText('Manage can also share with others')
  await shot(page, 'dialog-live-desktop-dark')
  await dialog(page).getByRole('button', { name: 'Share', exact: true }).click()
  await expect(dialog(page).getByRole('tab', { name: /Shared \(1\)/ })).toHaveAttribute('aria-selected', 'true')
  expect(server.posts).toHaveLength(1)
  expect(server.posts[0].mode).toBe('live')
  expect(server.posts[0].recipients).toEqual([{ kind: 'user', principal: 'bruno@example.com', role: 'edit' }])
  await ctx.close()
})

test('the dialog: with the admin switch off, live stays disabled and its tooltip says the administrator turned it off', async ({ browser, baseURL }) => {
  const server = shareServer({ preview: PREVIEW({ policy: { live: false, maxRole: 'manage' } }) })
  const { ctx, page } = await openChat(browser, DESKTOP, (p) => server.install(p))
  await SCREENS['chat-rich'](page, baseURL, ids)
  await page.locator('[data-topbar-share]').click()
  const live = dialog(page).getByRole('radio', { name: 'Live' })
  await expect(live).toBeDisabled()
  await expect(dialog(page).getByText('Live sharing is turned off by your administrator.').first()).toBeVisible()
  await expect(live.locator('xpath=ancestor::label')).toHaveAttribute('title', 'Live sharing is turned off by your administrator.')
  await shot(page, 'dialog-live-admin-off-desktop-dark')
  await ctx.close()
})

test('the dialog: maxRole caps the select, and a live dialog has no axe violations beyond the baseline', async ({ browser, baseURL }) => {
  const server = shareServer({ preview: PREVIEW({ policy: { live: true, maxRole: 'edit' } }) })
  const { ctx, page } = await openChat(browser, MOBILE, (p) => server.install(p))
  await SCREENS['chat-rich'](page, baseURL, ids)
  await page.locator('[data-topbar-share]').click()
  await dialog(page).getByRole('radio', { name: 'Live' }).check()
  await dialog(page).getByLabel('Add people or groups').fill('bruno@example.com')
  await dialog(page).getByRole('button', { name: 'Add', exact: true }).click()
  await expect(dialog(page).getByRole('combobox', { name: 'Permission for bruno@example.com' }).locator('option')).toHaveText(['View', 'Edit'])
  await shot(page, 'dialog-live-mobile-dark')
  const res = await new AxeBuilder({ page }).include('[role="dialog"]').analyze()
  expect(res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([])
  await ctx.close()
})

test('the manage panel: the owner changes a live recipient role in place', async ({ browser, baseURL }) => {
  const server = shareServer({ existing: [SUMMARY()] })
  const { ctx, page } = await openChat(browser, DESKTOP, (p) => server.install(p))
  await SCREENS['chat-rich'](page, baseURL, ids)
  await page.locator('[data-topbar-share]').click()
  await dialog(page).getByRole('tab', { name: /Shared/ }).click()
  await dialog(page).getByRole('button', { name: 'Show people' }).click()
  const select = dialog(page).getByRole('combobox', { name: 'Permission for ana.lima@example.com' })
  await expect(select).toHaveValue('view')
  await select.selectOption('manage')
  await expect.poll(() => server.roleChanges).toEqual([{ principal: 'ana.lima@example.com', role: 'manage' }])
  await ctx.close()
})

// ---- the live chat ---------------------------------------------------------------------------------------------------------------------
function sessionServer({ share, busy = null, owner = OWNER } = {}) {
  const s = { share, busy, owner, polls: 0 }
  s.install = async (page) => {
    await page.route(new RegExp(`/api/sessions/${ids.s1}(\\?.*)?$`), (route) => {
      if (route.request().method() !== 'GET') return route.fallback()
      s.polls++
      return route.fulfill({ json: { session: { id: String(ids.s1), owner_email: s.share?.myRole === 'owner' ? ME : s.owner, share: s.share }, role: null, share: s.share, busy: s.busy } })
    })
  }
  return s
}

test('a live chat shows the chip, the role hint, and who is answering; an owner composer stays editable', async ({ browser, baseURL }) => {
  const server = sessionServer({ share: { mode: 'live', myRole: 'owner', recipients: 2 }, busy: { since: new Date().toISOString(), by: 'bruno@example.com' } })
  const { ctx, page } = await openChat(browser, DESKTOP, (p) => server.install(p))
  await SCREENS['chat-rich'](page, baseURL, ids)
  await expect(page.locator('[data-live-chip]')).toHaveText(/Live · 2/)
  await expect(page.locator('[data-live-hint]')).toContainText('visible to 2 people')
  await expect(page.getByText('bruno@example.com is answering…')).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeEnabled()
  await shot(page, 'live-chat-owner-desktop-dark')
  // the answer lands: the next poll says idle and the indicator goes away (the poll keeps running while the chat is visible)
  server.busy = null
  await expect(page.getByText('bruno@example.com is answering…')).toHaveCount(0, { timeout: 9000 })
  expect(server.polls).toBeGreaterThanOrEqual(2)
  await ctx.close()
})

test('live view: the composer is read-only and names who to ask; no way to rewrite history or change the settings', async ({ browser, baseURL }) => {
  const server = sessionServer({ share: { mode: 'live', myRole: 'view', owner: OWNER } })
  const { ctx, page } = await openChat(browser, DESKTOP, (p) => server.install(p))
  await SCREENS['chat-rich'](page, baseURL, ids)
  await expect(page.locator('[data-live-readonly]')).toContainText('Read only. Ask ana.lima@example.com for edit permission.')
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveCount(0) // (a block of the thread has its own textareas)
  await expect(page.locator('[data-live-chip]')).toHaveText('Live')
  await expect(page.getByRole('button', { name: /Regenerate/i })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Edit message/i })).toHaveCount(0)
  await shot(page, 'live-chat-view-desktop-dark')
  await ctx.close()
})

test('live edit: the composer works and carries the role hint, history rewrites and the settings are off, and share_read_only reads as clear copy', async ({ browser, baseURL }) => {
  const server = sessionServer({ share: { mode: 'live', myRole: 'edit', owner: OWNER } })
  const { ctx, page } = await openChat(browser, DESKTOP, (p) => server.install(p))
  await SCREENS['chat-rich'](page, baseURL, ids)
  // the harness answers /api/chat in the page (lib.mjs FETCH_SHIM): here the server's refusal for a viewer-rank turn
  await page.evaluate(() => {
    const orig = window.fetch
    window.fetch = (input, init) => (/\/api\/chat$/.test(typeof input === 'string' ? input : input.url) ? Promise.resolve(new Response(JSON.stringify({ error: 'share_read_only' }), { status: 403, headers: { 'content-type': 'application/json' } })) : orig(input, init))
  })
  await expect(page.locator('[data-live-hint]')).toContainText('Edit')
  await expect(page.getByRole('button', { name: /Regenerate/i })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Style' }).first()).toBeDisabled()
  const box = page.getByRole('textbox', { name: 'Message', exact: true })
  await box.fill('hello there')
  await box.press('Enter')
  await expect(page.getByText(/only read this live chat/i).first()).toBeVisible()
  await ctx.close()
})

test('live manage: history rewrites and settings are on, and the chat can be shared on (never deleted)', async ({ browser, baseURL }) => {
  const server = sessionServer({ share: { mode: 'live', myRole: 'manage', owner: OWNER } })
  const { ctx, page } = await openChat(browser, DESKTOP, (p) => server.install(p))
  await SCREENS['chat-rich'](page, baseURL, ids)
  await expect(page.locator('[data-live-hint]')).toContainText('Manage')
  await expect(page.getByRole('button', { name: 'Style' }).first()).toBeEnabled()
  await expect(page.locator('[data-topbar-share]')).toBeVisible()
  await ctx.close()
})

// ---- received shares: the sidebar -------------------------------------------------------------------------------------------------------
test('the sidebar lists what was shared with me, live and snapshot, apart from my own chats; a live chat opens as a chat', async ({ browser, baseURL }) => {
  const received = [
    { token: TOKEN, mode: 'live', kind: 'chat', title: 'Churn deep dive', owner: OWNER, createdAt: at(-1), expiresAt: at(20), revokedAt: null, recipients: 0, myRole: 'edit', sessionId: String(ids.s1), artifact: null },
    { token: 'ZyXwVuTsRqPoNmLkJiHgFe', mode: 'snapshot', kind: 'chat', title: 'Board pack frozen', owner: OWNER, createdAt: at(-2), expiresAt: at(20), revokedAt: null, recipients: 0, myRole: 'view', sessionId: null, artifact: null },
  ]
  const calls = []
  const { ctx, page } = await openChat(browser, DESKTOP, async (p) => {
    await p.route('**/api/shares**', (route) => {
      const url = new URL(route.request().url())
      calls.push(`${route.request().method()} ${url.pathname}${url.search}`)
      if (url.pathname === '/api/shares' && url.searchParams.get('direction') === 'in') return route.fulfill({ json: { items: received, nextCursor: null } })
      if (url.pathname === `/api/shares/${TOKEN}`) return route.fulfill({ json: { mode: 'live', kind: 'chat', myRole: 'edit', sessionId: String(ids.s1) } })
      return route.fulfill({ status: 404, json: { error: 'share_not_found' } })
    })
  })
  await page.goto(`${baseURL}/#/chat`)
  const section = page.getByRole('region', { name: 'Shared with me' })
  await expect(section).toBeVisible()
  await expect(section.getByRole('button', { name: /Churn deep dive/ })).toBeVisible()
  await expect(section.getByRole('button', { name: /Board pack frozen/ })).toBeVisible()
  await expect(section.getByText('Live').first()).toBeVisible()
  await page.waitForTimeout(600) // the welcome screen's fade-in
  await shot(page, 'sidebar-shared-with-me-desktop-dark')
  await section.getByRole('button', { name: /Churn deep dive/ }).click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${ids.s1}$`))
  await expect(page.getByText('Open in Slides Studio').first()).toBeVisible()
  expect(calls.filter((c) => c.startsWith('GET /api/shares?direction=in')).length).toBeGreaterThanOrEqual(1)
  await ctx.close()
})

// ---- moving a live-shared chat into a project ---------------------------------------------------------------------------------------------
test('a chat with live shares: moving it into a project answers 409 live_shared, offers to revoke the live shares first, and moves after', async ({ browser, baseURL }) => {
  const server = shareServer({ existing: [SUMMARY()] })
  const attaches = []
  const { ctx, page } = await openChat(browser, DESKTOP, async (p) => {
    await server.install(p)
    await p.route(/\/api\/projects\/3\/sessions$/, (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      attaches.push(server.revoked)
      return server.revoked ? route.fulfill({ status: 201, json: { ok: true } }) : route.fulfill({ status: 409, json: { error: 'live_shared' } })
    })
  })
  await SCREENS['chat-rich'](page, baseURL, ids)
  await page.locator('[data-topbar-share]').click()
  await dialog(page).getByRole('button', { name: 'Add to a project instead' }).click()
  const move = page.getByRole('dialog').filter({ hasText: 'Move' }).last()
  await move.getByRole('button', { name: /Revenue analytics/ }).click()
  await expect(move.getByText('This chat is shared live. Revoke its live shares to move it into a project.')).toBeVisible()
  await shot(page, 'attach-live-shared-desktop-dark')
  await move.getByRole('button', { name: 'Revoke live shares and move' }).click()
  await expect.poll(() => attaches).toEqual([0, 1])
  expect(server.revoked).toBe(1)
  await ctx.close()
})

// ---- the Genie context-seed chip ----------------------------------------------------------------------------------------------------------
test('a Genie step whose first question carried the chat context shows a chip with the size and the source; a step without it shows none', async ({ browser, baseURL }) => {
  const { ctx, page } = await openChat(browser, DESKTOP, async (p) => {
    await p.route(new RegExp(`/api/sessions/${ids.s1}/messages$`), async (route) => {
      const res = await route.fetch()
      const body = await res.json()
      for (const m of body.messages) {
        if (Array.isArray(m.tool_calls)) m.tool_calls = m.tool_calls.map((tc) => ({ ...tc, name: tc.name === 'genie_one' ? 'ask_genie_one' : tc.name, args: { ...(tc.args || {}), contextSeed: 'escopo vendas Sul', contextSeedChars: 1180, contextSeedSource: 'aux' } }))
      }
      return route.fulfill({ response: res, json: body })
    })
  })
  await SCREENS['chat-rich'](page, baseURL, ids)
  // the steps of an answer sit behind its "Worked in ..." header
  const head = page.getByRole('button', { name: /Worked for/ }).first()
  if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click()
  const chip = page.locator('[data-seed-chip]').first()
  await expect(chip).toBeVisible()
  await expect(chip).toContainText('1,180')
  await expect(chip).toContainText('short summary')
  await shot(page, 'genie-seed-chip-desktop-dark')
  await ctx.close()
})

test('no seed, no chip', async ({ browser, baseURL }) => {
  const { ctx, page } = await openChat(browser, DESKTOP, async () => {})
  await SCREENS['chat-rich'](page, baseURL, ids)
  await expect(page.locator('[data-seed-chip]')).toHaveCount(0)
  await ctx.close()
})

// ---- the Artifacts tab: no flash of the previous list's empty state -----------------------------------------------------------------------------
test('changing the scope never paints the empty state of the new scope before its list has answered', async ({ browser, baseURL }) => {
  const calls = []
  const { ctx, page } = await openChat(browser, DESKTOP, async (p) => {
    await p.route('**/api/artifacts**', async (route) => {
      const url = new URL(route.request().url())
      calls.push(url.searchParams.get('scope'))
      if (url.searchParams.get('scope') === 'shared_with_me') await new Promise((r) => setTimeout(r, 700))
      return route.fulfill({ json: { items: [], nextCursor: null } })
    })
  })
  await page.goto(`${baseURL}/#/artifacts`)
  await expect(page.getByText('No artifacts yet')).toBeVisible()
  // watch the DOM for the shared-scope empty copy; it may appear only after the delayed answer
  await page.evaluate(() => {
    window.__emptySeenAt = null
    window.__t0 = performance.now()
    new MutationObserver(() => {
      if (window.__emptySeenAt == null && /Nothing shared here yet/.test(document.body.innerText)) window.__emptySeenAt = performance.now()
    }).observe(document.body, { subtree: true, childList: true, characterData: true })
  })
  await page.getByRole('button', { name: 'Shared with me', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__emptySeenAt), { timeout: 5000 }).not.toBeNull()
  const gap = await page.evaluate(() => window.__emptySeenAt - window.__t0)
  expect(calls).toContain('shared_with_me')
  // the delayed answer is 700 ms; the empty copy must not show up before it (a frame is ~16 ms)
  expect(gap).toBeGreaterThan(500)
  await ctx.close()
})

test('evidence: the live chat of a recipient and the live dialog in dark and light, desktop and mobile', async ({ browser, baseURL }) => {
  for (const [name, variant] of [['dark-desktop', DESKTOP], ['dark-mobile', MOBILE], ['light-desktop', LIGHT], ['light-mobile', { theme: 'light', mobile: true }]]) {
    const session = sessionServer({ share: { mode: 'live', myRole: 'edit', owner: OWNER }, busy: { since: new Date().toISOString(), by: 'bruno@example.com' } })
    const server = shareServer()
    const { ctx, page } = await openChat(browser, variant, async (p) => {
      await session.install(p)
      await server.install(p)
    })
    await SCREENS['chat-rich'](page, baseURL, ids)
    await expect(page.locator('[data-live-chip]')).toBeVisible()
    await shot(page, `evidence-live-chat-edit-${name}`)
    await ctx.close()
    const owner = sessionServer({ share: { mode: 'live', myRole: 'owner', recipients: 2 } })
    const o = await openChat(browser, variant, async (p) => {
      await owner.install(p)
      await server.install(p)
    })
    await SCREENS['chat-rich'](o.page, baseURL, ids)
    await o.page.locator('[data-topbar-share]').click()
    await o.page.getByRole('dialog', { name: 'Share this chat' }).getByRole('radio', { name: 'Live' }).check()
    await shot(o.page, `evidence-live-dialog-${name}`)
    await o.ctx.close()
  }
})

test('light theme: the live chat chip and the read-only composer keep their contrast', async ({ browser, baseURL }) => {
  const server = sessionServer({ share: { mode: 'live', myRole: 'view', owner: OWNER } })
  const { ctx, page } = await openChat(browser, LIGHT, (p) => server.install(p))
  await SCREENS['chat-rich'](page, baseURL, ids)
  await expect(page.locator('[data-live-readonly]')).toBeVisible()
  await shot(page, 'live-chat-view-desktop-light')
  const res = await new AxeBuilder({ page }).include('[data-live-readonly]').include('[data-live-chip]').analyze()
  expect(res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([])
  await ctx.close()
})

test.describe("qa-sh8-review-viewer-settings", () => {
  const { ids } = loadFixtures()

  // The per-chat skills settings (skillModes) are creator-only on the server (a live manager gets 403 not_owner), so the picker is enabled
  // for the chat's creator only: not for a live viewer, editor or manager.
  async function openWith(browser, baseURL, share) {
    const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
    const page = await ctx.newPage()
    await page.route(new RegExp(`/api/sessions/${ids.s1}(\\?.*)?$`), (route) => {
      if (route.request().method() !== 'GET') return route.fallback()
      return route.fulfill({
        json: {
          session: { id: String(ids.s1), owner_email: 'ana.lima@example.com', share },
          role: null,
          share,
          busy: null,
        },
      })
    })
    await page.route('**/api/skills*', (route) => {
      const url = new URL(route.request().url())
      if (url.searchParams.get('sessionId') !== String(ids.s1)) return route.fallback()
      return route.fulfill({
        json: {
          skills: [],
          uc: [
            {
              id: 7001,
              skillName: 'review_demo',
              title: 'Review demo skill',
              access: 'ok',
              mode: 'auto',
              sessionMode: null,
              effective: 'auto',
              capped: false,
              changed: false,
            },
          ],
          isAdmin: false,
        },
      })
    })
    await SCREENS['chat-rich'](page, baseURL, ids)
    return { ctx, page }
  }
  const picker = (page) => page.getByRole('button', { name: 'Unity Catalog skills in this chat' })

  test('a live editor cannot open the per-chat Unity Catalog skills settings', async ({ browser, baseURL }) => {
    const { ctx, page } = await openWith(browser, baseURL, { mode: 'live', myRole: 'edit', owner: 'ana.lima@example.com' })
    await expect(picker(page)).toBeDisabled()
    await ctx.close()
  })

  test('a live manager cannot either (the server answers 403 not_owner for a non-creator)', async ({ browser, baseURL }) => {
    const { ctx, page } = await openWith(browser, baseURL, { mode: 'live', myRole: 'manage', owner: 'ana.lima@example.com' })
    await expect(picker(page)).toBeDisabled()
    await ctx.close()
  })

  test('the chat\'s creator keeps it, with or without live shares on the chat', async ({ browser, baseURL }) => {
    for (const share of [null, { mode: 'live', myRole: 'owner', recipients: 2 }]) {
      const { ctx, page } = await openWith(browser, baseURL, share)
      await expect(picker(page)).toBeEnabled()
      await ctx.close()
    }
  })
})
