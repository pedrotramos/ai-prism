// agents-t8: sharing a Studio agent. The /api routes are answered by a small in-test backend (page.route), so every state the UI shows is one this test
// pushed. The pure rules are client/src/components/{agentStudio/shareLogic,agents/adminSharesLogic,notifications/notificationsLogic}.test.ts.
//
// AC1 the owner shares with people and groups as editor or user; the server's refusal is shown; a duplicate is marked on its row
// AC2 a broad request with its scope; the history shows each status and the admin's reason (as text); pending is withdrawn, approved is unshared
// AC3 the admin queue: connectors and the read-only definition; Approve sends the hash of the version shown (409 → re-review, 403 own_request); reject and revoke need a reason
// AC4 the bell: unread badge, the decision with its reason as text, mark read
// AC5 a `user` member reads the published version and duplicates it
// AC6 axe clean and screenshots (light/dark, desktop/phone); keyboard reachable
// Screenshots go to AGENT_SHARING_SHOTS when set.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { AXE_TAGS, VARIANTS, newVariantContext, variantName } from './lib.mjs'
import { NODE_CATALOG } from '../../shared/agentGraph.ts'

const SHOTS = process.env.AGENT_SHARING_SHOTS
const ID = 12
const TOURKEY = 'aiPrism.agentStudioTour.v1'
const HASH = 'a'.repeat(64)
const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const settled = (page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))))
const shot = async (page, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await settled(page)
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}
const axe = async (page, include) => {
  await settled(page)
  const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).include(include).analyze()
  expect(r.violations, JSON.stringify(r.violations.map((v) => ({ id: v.id, n: v.nodes.map((x) => x.target.join(' ')) })))).toEqual([])
}
const GRAPH = {
  nodes: [
    { id: 'trigger_chat_1', type: 'trigger_chat', config: {}, position: { x: 0, y: 0 } },
    { id: 'agent_1', type: 'agent', config: { prompt: 'Ask the CRM agent', tools: [{ kind: 'agents', key: 'a2a:4' }] }, position: { x: 300, y: 0 } },
    { id: 'output_reply_1', type: 'output_reply', config: { template: '{{agent_1.output}}' }, position: { x: 600, y: 0 } },
  ],
  edges: [{ id: 'trigger_chat_1->agent_1', source: 'trigger_chat_1', target: 'agent_1' }, { id: 'agent_1->output_reply_1', source: 'agent_1', target: 'output_reply_1' }],
}
const CATALOG = { version: NODE_CATALOG.version, categories: NODE_CATALOG.categories, pickers: { tools: [] }, settings: {}, nodes: NODE_CATALOG.nodes }
const card = { key: `studio:${ID}`, source: 'studio', subtype: 'studio', name: 'Weekly report', description: '', access: 'owner', state: 'ready', streaming: false, runsAs: 'invoker', toolName: 'agent_s_weekly', updatedAt: '2026-12-01T00:00:00.000Z' }

const byStore = (rows) => [...rows].map((row) => ({ ...row, principal: row.principal.toLowerCase() })).sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0))

/** The owner's Studio backend plus the broad-share routes. `st` is what the tests read and tweak. */
async function ownerBackend(page, init = {}) {
  const st = { members: [], history: [], versions: [{ version: 1, graphHash: 'h1', createdAt: '2026-12-01T00:00:00.000Z' }, { version: 2, graphHash: 'h2', createdAt: '2026-12-02T00:00:00.000Z' }], published: 2, putBodies: [], putError: null, requests: [], deletes: [], nextId: 100, ...init }
  await page.route('**/api/agents/status', (r) => json(r, 200, { enabled: false, reason: 'env_off' }))
  await page.route('**/api/agent-catalog**', (r) => json(r, 200, { agents: [card], sources: [{ source: 'studio', ok: true }] }))
  await page.route(/\/api\/studio-agents(\/.*)?$/, async (r) => {
    const req = r.request()
    const path = new URL(req.url()).pathname.replace('/api/studio-agents', '')
    const m = req.method()
    if (path === '/node-catalog') return json(r, 200, CATALOG)
    if (path === '/validate') return json(r, 200, { ok: true, errors: [] })
    if (path === `/${ID}` && m === 'GET') return json(r, 200, { agent: { ...card }, access: 'owner', draftGraph: GRAPH, revision: 1, latestVersion: 2, publishedVersion: st.published, members: st.members })
    if (path === `/${ID}/versions` && m === 'GET') return json(r, 200, { versions: st.versions, publishedVersion: st.published })
    if (path === `/${ID}/members` && m === 'PUT') {
      const b = req.postDataJSON()
      st.putBodies.push(b)
      if (st.putError) return json(r, st.putError.status, { error: st.putError.code, code: st.putError.code, ...(st.putError.errors ? { errors: st.putError.errors } : {}) })
      st.members = byStore(b.members) // the real store answers ORDER BY kind, principal, not in the order they were sent
      return json(r, 200, { members: st.members })
    }
    if (path === `/${ID}/broad-share-requests` && m === 'GET') return json(r, 200, { requests: st.history })
    if (path === `/${ID}/broad-share-requests` && m === 'POST') {
      const b = req.postDataJSON()
      st.requests.push(b)
      const id = st.nextId++
      st.history = [...st.history, { id, version: b.version, scope: b.scope, status: 'pending', note: b.note ?? null, reason: null, createdAt: Date.now(), reviewedAt: null }]
      return json(r, 201, { requestId: id })
    }
    const del = /\/(\d+)\/broad-share-requests\/(\d+)$/.exec(path)
    if (del && m === 'DELETE') {
      st.deletes.push(Number(del[2]))
      st.history = st.history.map((h) => (h.id === Number(del[2]) ? { ...h, status: h.status === 'pending' ? 'withdrawn' : 'revoked' } : h))
      return r.fulfill({ status: 204 })
    }
    return json(r, 404, { error: 'not_found', code: 'not_found' })
  })
  return st
}
async function openStudio(browser, variant, init) {
  const ctx = await newVariantContext(browser, variant)
  await ctx.addInitScript(([k, v]) => localStorage.setItem(k, v), [TOURKEY, 'skipped'])
  const page = await ctx.newPage()
  const st = await ownerBackend(page, init)
  await page.goto(`/#/agents/studio/${ID}`)
  await page.getByRole('button', { name: 'Share', exact: true }).click()
  await expect(page.getByRole('dialog', { name: /Share “Weekly report”/ })).toBeVisible()
  return { ctx, page, st, dlg: page.getByRole('dialog', { name: /Share “Weekly report”/ }) }
}
const LIGHT = { theme: 'light', mobile: false }

test('AC1: share with a person as editor and a group as user; the server refusal is shown; a duplicate is marked on its row', async ({ browser }) => {
  const { ctx, page, st, dlg } = await openStudio(browser, LIGHT)
  await dlg.getByLabel('E-mail').fill('Ana@Example.com')
  await dlg.getByLabel('Role', { exact: true }).selectOption('editor')
  await dlg.getByRole('button', { name: 'Add' }).click()
  await dlg.getByLabel('Type').selectOption('group')
  await dlg.getByLabel('Group name').fill('Data Team')
  await dlg.getByLabel('Role', { exact: true }).selectOption('user') // the new-row role stays where it was left
  await dlg.getByRole('button', { name: 'Add' }).click()
  await expect(dlg.locator('[data-share-row]')).toHaveCount(2)
  // a second Ana (any case) is refused with the reason, and nothing is added
  await dlg.getByLabel('Type').selectOption('user')
  await dlg.getByLabel('E-mail').fill('ana@example.com')
  await dlg.getByRole('button', { name: 'Add' }).click()
  await expect(dlg.getByRole('alert')).toContainText('Already on the list.')
  await expect(dlg.locator('[data-share-row]')).toHaveCount(2)
  // the server does not know the group: its verdict is shown and the list stays editable
  st.putError = { status: 400, code: 'invalid_member' }
  await dlg.getByRole('button', { name: 'Save access' }).click()
  await expect(dlg.locator('[data-share-server-error]')).toContainText('did not recognise')
  st.putError = null
  await dlg.getByRole('button', { name: 'Save access' }).click()
  await expect(dlg.getByRole('status').filter({ hasText: 'Access saved.' })).toBeVisible()
  expect(st.putBodies.at(-1)).toEqual({ members: [{ kind: 'user', principal: 'ana@example.com', role: 'editor' }, { kind: 'group', principal: 'Data Team', role: 'user' }] })
  // the server answered in its own order (groups first): that is not an unsaved change
  await expect(dlg.locator('[data-share-unsaved]')).toHaveCount(0)
  await expect(dlg.getByRole('button', { name: 'Save access' })).toBeDisabled()
  await expect(dlg.locator('[data-share-row]').first()).toContainText('ana@example.com') // the person's order on screen is kept
  // the group was typed "Data Team"; the server stores it lower-case and the row shows what is stored (the role and the order on screen are the person's)
  await expect(dlg.locator('[data-share-row]').filter({ hasText: /data team/ })).toHaveCount(1)
  await expect(dlg.locator('[data-share-row]').filter({ hasText: /Data Team/ })).toHaveCount(0)
  // closing and reopening shows the saved list
  await page.keyboard.press('Escape')
  await expect(dlg).toHaveCount(0)
  await page.getByRole('button', { name: 'Share', exact: true }).click()
  await expect(page.getByRole('dialog').locator('[data-share-row]')).toHaveCount(2)
  await ctx.close()
})

for (const variant of [LIGHT, { theme: 'dark', mobile: true }]) test(`AC1b: server validation errors identify the invalid member row (${variantName(variant)})`, async ({ browser }) => {
  const { ctx, page, dlg, st } = await openStudio(browser, variant)
  await dlg.getByLabel('Type').selectOption('group')
  await dlg.getByLabel('Group name').fill('Data Team')
  await dlg.getByRole('button', { name: 'Add' }).click()
  st.putError = { status: 400, code: 'invalid_member', errors: [{ kind: 'group', principal: 'Data Team', code: 'invalid_member' }] }
  await dlg.getByRole('button', { name: 'Save access' }).click()
  const row = dlg.locator('[data-share-row]').filter({ hasText: 'Data Team' })
  await expect(row.locator('[data-share-row-issue]')).toContainText('does not recognise this person or group')
  await axe(page, '[data-agent-share-dialog]')
  await shot(page, `share-dialog-row-error-${variantName(variant)}`)
  await ctx.close()
})

test('AC1 RED: edits made during a pending member save are not discarded', async ({ browser }) => {
  const { ctx, page, dlg } = await openStudio(browser, LIGHT)
  await dlg.getByLabel('E-mail').fill('ana@example.com')
  await dlg.getByRole('button', { name: 'Add' }).click()
  let announceRequest
  let releaseSave
  const requestStarted = new Promise((resolve) => { announceRequest = resolve })
  const saveGate = new Promise((resolve) => { releaseSave = resolve })
  await page.route(`**/api/studio-agents/${ID}/members`, async (route) => {
    const members = route.request().postDataJSON().members
    announceRequest()
    await saveGate
    await json(route, 200, { members })
  })
  await dlg.getByRole('button', { name: 'Save access' }).click()
  await requestStarted
  await dlg.getByLabel('E-mail').fill('bruno@example.com')
  await dlg.getByRole('button', { name: 'Add' }).click()
  releaseSave()
  await expect(dlg.getByText('Access saved.', { exact: true })).toBeVisible()
  await expect(dlg.locator('[data-share-row]')).toContainText(['ana@example.com', 'bruno@example.com'])
  await ctx.close()
})

test('AC1c: a role edited while a save is in flight stays on ITS principal when the server answers in its own (sorted) order, and the next save sends it', async ({ browser }) => {
  const { ctx, page, st, dlg } = await openStudio(browser, LIGHT)
  const add = async (email, role) => {
    await dlg.getByLabel('E-mail').fill(email)
    await dlg.getByLabel('Role', { exact: true }).selectOption(role)
    await dlg.getByRole('button', { name: 'Add' }).click()
  }
  await add('z@example.com', 'editor')
  await add('a@example.com', 'user')
  await add('m@example.com', 'user')
  let announce
  let release
  const started = new Promise((res) => { announce = res })
  const gate = new Promise((res) => { release = res })
  await page.route(`**/api/studio-agents/${ID}/members`, async (route) => {
    const members = route.request().postDataJSON().members
    st.putBodies.push({ members })
    announce()
    await gate
    st.members = byStore(members)
    await json(route, 200, { members: st.members })
  })
  await dlg.getByRole('button', { name: 'Save access' }).click()
  await started
  await dlg.getByLabel('Role of a@example.com').selectOption('editor') // in flight
  release()
  await expect(dlg.getByRole('status').filter({ hasText: 'Access saved.' })).toBeVisible()
  const roles = async () => dlg.locator('[data-share-row]').evaluateAll((rows) => rows.map((r) => [r.textContent.match(/[a-z]@example\.com/)[0], r.querySelector('select').value]))
  expect(await roles()).toEqual([['z@example.com', 'editor'], ['a@example.com', 'editor'], ['m@example.com', 'user']])
  await expect(dlg.locator('[data-share-unsaved]')).toBeVisible() // the in-flight edit is still to be saved
  await dlg.getByRole('button', { name: 'Save access' }).click()
  await expect(dlg.locator('[data-share-unsaved]')).toHaveCount(0)
  expect(st.putBodies.at(-1).members).toEqual([
    { kind: 'user', principal: 'z@example.com', role: 'editor' },
    { kind: 'user', principal: 'a@example.com', role: 'editor' },
    { kind: 'user', principal: 'm@example.com', role: 'user' },
  ])
  await ctx.close()
})

test('AC2: a broad request; the history shows each status and the reason as text; pending is withdrawn, approved is unshared', async ({ browser }) => {
  const history = [
    { id: 1, version: 1, scope: 'workspace', status: 'rejected', note: null, reason: '<b>too</b> broad', createdAt: 1, reviewedAt: 2 },
    { id: 2, version: 2, scope: 'account', status: 'approved', note: 'for everyone', reason: null, createdAt: 3, reviewedAt: 4 },
  ]
  const { ctx, st, dlg } = await openStudio(browser, LIGHT, { history })
  const reason = dlg.locator('[data-share-reason]')
  await expect(reason).toContainText('<b>too</b> broad') // the markup is text
  await expect(reason.locator('b')).toHaveCount(0)
  await expect(dlg.locator('[data-share-request-row][data-status="approved"]')).toContainText('Approved')
  // the new request: scope, version, note
  await dlg.getByLabel('With', { exact: true }).selectOption('account')
  await dlg.getByLabel('Version', { exact: true }).selectOption('1')
  await dlg.getByLabel('Note for the administrator (optional)').fill('Please')
  await dlg.getByRole('button', { name: 'Ask for approval' }).click()
  await expect(dlg.locator('[data-share-request-row][data-status="pending"]')).toBeVisible()
  expect(st.requests).toEqual([{ version: 1, scope: 'account', note: 'Please' }])
  await expect(dlg.getByRole('button', { name: 'Ask for approval' })).toBeDisabled() // one pending at a time
  // withdraw asks to confirm, then DELETE
  await dlg.locator('[data-share-withdraw="withdraw"]').click()
  await dlg.getByRole('button', { name: 'Withdraw now' }).click()
  await expect(dlg.locator('[data-share-request-row][data-status="withdrawn"]')).toBeVisible()
  expect(st.deletes).toEqual([100])
  // unshare the approved one
  await dlg.locator('[data-share-withdraw="unshare"]').click()
  await dlg.getByRole('button', { name: 'Stop now' }).click()
  await expect(dlg.locator('[data-share-request-row][data-status="approved"]')).toHaveCount(0)
  expect(st.deletes).toEqual([100, 2])
  await ctx.close()
})

test('AC2b: an unpublished agent cannot ask for a wide share; it says why', async ({ browser }) => {
  const { ctx, dlg } = await openStudio(browser, LIGHT, { published: null })
  await expect(dlg.locator('[data-share-not-published]')).toContainText('Publish a version')
  await expect(dlg.getByRole('button', { name: 'Ask for approval' })).toHaveCount(0)
  await ctx.close()
})

// ---- the admin queue -------------------------------------------------------------------------------------------------------------------
const ITEM = { id: 5, agentId: 12, agentName: '<i>Weekly</i> report', ownerLabel: 'ana@example.com', version: 2, versionHash: HASH, scope: 'account', note: 'Used by sales', createdAt: 1_765_000_000_000, connectors: [{ kind: 'a2a', target: 'crm-agent', sends: true }] }
async function adminBackend(page, init = {}) {
  const st = { pending: [ITEM], approved: [{ ...ITEM, id: 6, agentName: 'Old shared agent' }], calls: [], detailHash: HASH, decide: null, ...init }
  await page.route('**/api/agents/status', (r) => json(r, 200, { enabled: false, reason: 'env_off' }))
  await page.route('**/api/admin/agent-share-requests**', async (r) => {
    const req = r.request()
    const u = new URL(req.url())
    const m = req.method()
    const path = u.pathname.replace('/api/admin/agent-share-requests', '')
    if (path === '' && m === 'GET') return json(r, 200, { requests: u.searchParams.get('status') === 'approved' ? st.approved : st.pending })
    const one = /^\/(\d+)$/.exec(path)
    if (one && m === 'GET') {
      const it = [...st.pending, ...st.approved].find((x) => x.id === Number(one[1]))
      return json(r, 200, { ...it, versionHash: st.detailHash, status: 'pending', graph: GRAPH })
    }
    const dec = /^\/(\d+)\/(approve|reject|revoke)$/.exec(path)
    if (dec && m === 'POST') {
      st.calls.push({ id: Number(dec[1]), decision: dec[2], body: req.postDataJSON() })
      if (st.decide) return json(r, st.decide.status, { error: st.decide.code, code: st.decide.code })
      return json(r, 200, { status: dec[2] === 'approve' ? 'approved' : dec[2] === 'reject' ? 'rejected' : 'revoked' })
    }
    return json(r, 404, { error: 'not_found', code: 'not_found' })
  })
  return st
}
async function openAdmin(browser, variant, init) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  const st = await adminBackend(page, init)
  // the queue lives in the Observability Center (item 28, O5), not in Settings
  await page.route('**/api/admin/observability/meta', (r) => json(r, 200, { tabs: { activity: true, shares: true, agentApprovals: true, audit: true, schedules: false }, maxPeriodDays: 90, pendingAgentRequests: 1 }))
  await page.goto('/#/observability/agentApprovals')
  const panel = page.locator('[data-admin-agent-shares]')
  await expect(panel).toBeVisible()
  return { ctx, page, st, panel }
}

test('AC3: the admin reads the connectors and the definition, never runs it; Approve sends the hash of the version shown', async ({ browser }) => {
  const { ctx, st, panel } = await openAdmin(browser, LIGHT)
  const card = panel.locator('[data-request-id="5"]')
  await expect(card.getByRole('heading')).toHaveText('<i>Weekly</i> report') // text, not markup
  await expect(card.locator('i')).toHaveCount(0)
  await expect(card.locator('[data-share-connectors]')).toContainText('a2a: crm-agent')
  await expect(card.locator('[data-share-connectors]')).toContainText('sends data')
  await expect(card.getByRole('button', { name: /^(Run|Chat|Use)/ })).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Approve this version' })).toHaveCount(0) // not before the definition was opened
  await card.getByRole('button', { name: 'Review definition' }).click()
  await expect(card.locator('[data-share-definition]')).toContainText('Ask the CRM agent')
  await card.getByRole('button', { name: 'Approve this version' }).click()
  expect(st.calls).toEqual([{ id: 5, decision: 'approve', body: { expectedHash: HASH } }])
  await ctx.close()
})

test('AC3b: a hash_mismatch asks to review again; own_request disables Approve', async ({ browser }) => {
  const { ctx, st, panel } = await openAdmin(browser, LIGHT)
  const card = panel.locator('[data-request-id="5"]')
  await card.getByRole('button', { name: 'Review definition' }).click()
  st.decide = { status: 409, code: 'hash_mismatch' }
  await card.getByRole('button', { name: 'Approve this version' }).click()
  await expect(card.locator('[data-share-decision-error="hash_mismatch"]')).toContainText('The version changed')
  await expect(card.getByRole('button', { name: 'Approve this version' })).toHaveCount(0) // back to "Review definition"
  await expect(card.getByRole('button', { name: 'Review definition' })).toBeVisible()
  await card.getByRole('button', { name: 'Review definition' }).click()
  st.decide = { status: 403, code: 'own_request' }
  await card.getByRole('button', { name: 'Approve this version' }).click()
  await expect(card.locator('[data-share-decision-error="own_request"]')).toBeVisible()
  await expect(card.getByRole('button', { name: 'Approve this version' })).toBeDisabled()
  await ctx.close()
})

test('AC3c: rejecting and revoking need a reason, sent as typed', async ({ browser }) => {
  const { ctx, st, panel } = await openAdmin(browser, LIGHT)
  const card = panel.locator('[data-request-id="5"]')
  await card.getByRole('button', { name: 'Review definition' }).click()
  await card.getByRole('button', { name: 'Reject' }).click()
  await expect(card.getByRole('alert')).toContainText('Write the reason.')
  expect(st.calls).toEqual([])
  await card.getByLabel(/^Reason/).fill('  sends data outside  ')
  await card.getByRole('button', { name: 'Reject' }).click()
  await expect.poll(() => st.calls.length).toBe(1)
  expect(st.calls[0]).toEqual({ id: 5, decision: 'reject', body: { reason: 'sends data outside' } })
  const old = panel.locator('[data-request-id="6"]')
  await old.getByLabel(/^Reason/).fill('policy changed')
  await old.getByRole('button', { name: 'Revoke' }).click()
  await expect.poll(() => st.calls.length).toBe(2)
  expect(st.calls[1]).toEqual({ id: 6, decision: 'revoke', body: { reason: 'policy changed' } })
  await ctx.close()
})

// ---- the bell --------------------------------------------------------------------------------------------------------------------------
test('AC4: the bell shows the unread count, the decision with the reason as text, and marks it read', async ({ browser }) => {
  const ctx = await newVariantContext(browser, LIGHT)
  const page = await ctx.newPage()
  const marked = []
  let rows = [
    { id: 1, kind: 'agent.share.rejected', payload: { agentId: 12, requestId: 5, version: 2, scope: 'account', reason: '<b>not now</b>' }, createdAt: 2, readAt: null },
    { id: 2, kind: 'agent.share.approved', payload: { agentId: 12, requestId: 4, version: 1, scope: 'workspace' }, createdAt: 1, readAt: null },
    { id: 3, kind: 'agent.share.revoked', payload: { agentId: 9, requestId: 3, version: 2, scope: 'account', agentName: '<i>Sales</i> desk', reason: 'policy changed' }, createdAt: 0, readAt: null },
  ]
  await page.route('**/api/notifications?unread=1', (r) => json(r, 200, { notifications: rows }))
  await page.route('**/api/notifications/*/read', (r) => {
    const id = Number(/notifications\/(\d+)\/read/.exec(r.request().url())[1])
    marked.push(id)
    rows = rows.filter((x) => x.id !== id)
    return r.fulfill({ status: 204 })
  })
  await page.goto('/#/chat')
  if ((page.viewportSize()?.width ?? 1440) <= 760) await page.getByRole('button', { name: 'Open menu' }).first().click()
  const bell = page.locator('#app-sidebar [data-notification-trigger]')
  await expect(bell).toHaveAccessibleName('Notifications: 3 unread')
  await expect(page.locator('#app-sidebar [data-notification-badge]')).toHaveText('3')
  await bell.click()
  const panel = page.locator('[data-notification-panel]')
  await expect(panel).toContainText('Sharing your agent #12 (version 2) with the whole account was rejected.')
  await expect(panel.locator('[data-notification-reason]').first()).toContainText('<b>not now</b>')
  await expect(panel.locator('b')).toHaveCount(0)
  await expect(panel).toContainText('Your agent #12 (version 1) was approved for the whole workspace.')
  // a decision that carries the agent's name says the name, as text; an older one says the id
  await expect(panel).toContainText('Sharing your agent “<i>Sales</i> desk” (version 2) with the whole account was revoked.')
  await expect(panel.locator('i')).toHaveCount(0)
  await panel.locator('[data-notification-row]').first().getByRole('button', { name: 'Mark as read' }).click()
  await expect(panel.locator('[data-notification-row]')).toHaveCount(2)
  await expect(page.locator('#app-sidebar [data-notification-badge]')).toHaveText('2')
  expect(marked).toEqual([1])
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(bell).toBeFocused()
  await ctx.close()
})

test('AC4b: the bell does not poll while the tab is hidden, refreshes when it is shown again, and polls on its interval (fake clock, no sleeps)', async ({ browser }) => {
  const ctx = await newVariantContext(browser, LIGHT)
  const page = await ctx.newPage()
  let hits = 0
  await page.route('**/api/notifications?unread=1', (r) => {
    hits += 1
    return json(r, 200, { notifications: [] })
  })
  await page.addInitScript(() => {
    let hidden = false
    Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true })
    Object.defineProperty(document, 'visibilityState', { get: () => (hidden ? 'hidden' : 'visible'), configurable: true })
    window.__setHidden = (v) => {
      hidden = v
      document.dispatchEvent(new Event('visibilitychange'))
    }
  })
  await page.clock.install()
  await page.goto('/#/chat')
  await expect.poll(() => hits).toBe(1) // the first load
  await page.evaluate(() => window.__setHidden(true)) // hiding is not a reason to ask
  await page.clock.runFor(5 * 120_000) // five poll intervals pass while hidden
  await page.evaluate(() => new Promise((res) => setTimeout(res, 0))) // let any fetch the timers started reach the route
  expect(hits).toBe(1)
  await page.evaluate(() => window.__setHidden(false)) // showing it again refreshes at once
  await expect.poll(() => hits).toBe(2)
  await page.clock.runFor(125_000) // and then the interval is back
  await expect.poll(() => hits).toBe(3)
  await ctx.close()
})

// ---- a user member --------------------------------------------------------------------------------------------------------------------
test('AC5: a user member reads the published version (read only) and duplicates it into her own agent', async ({ browser }) => {
  const ctx = await newVariantContext(browser, LIGHT)
  const page = await ctx.newPage()
  const shared = { ...card, key: 'studio:7', name: 'Contract checker', access: 'user', ownerLabel: 'ana@example.com' }
  const dups = []
  await page.route('**/api/agents/status', (r) => json(r, 200, { enabled: false, reason: 'env_off' }))
  await page.route('**/api/agent-catalog**', (r) => json(r, 200, { agents: [shared], sources: [{ source: 'studio', ok: true }] }))
  await page.route(/\/api\/studio-agents\/7\/versions(\/\d+)?$/, (r) => {
    const one = /versions\/(\d+)$/.exec(r.request().url())
    if (one) return json(r, 200, { version: 3, graph: GRAPH, graphHash: 'h3', createdAt: '2026-12-01T00:00:00.000Z' })
    return json(r, 200, { versions: [{ version: 3, graphHash: 'h3', createdAt: '2026-12-01T00:00:00.000Z' }] }) // a user sees only the version she runs
  })
  await page.route('**/api/studio-agents/7/duplicate', (r) => {
    dups.push(r.request().method())
    return json(r, 201, { id: 31 })
  })
  await page.route(/\/api\/studio-agents\/31$/, (r) => json(r, 200, { agent: { ...card, key: 'studio:31' }, access: 'owner', draftGraph: GRAPH, revision: 1, latestVersion: 1, publishedVersion: null, members: [] }))
  await page.route('**/api/studio-agents/node-catalog', (r) => json(r, 200, CATALOG))
  await page.route('**/api/studio-agents/validate', (r) => json(r, 200, { ok: true, errors: [] }))
  await ctx.addInitScript(([k, v]) => localStorage.setItem(k, v), [TOURKEY, 'skipped'])
  await page.goto('/#/agents')
  await page.getByRole('button', { name: /Contract checker/ }).first().click()
  await expect(page.getByRole('button', { name: 'Edit in Studio' })).toHaveCount(0)
  await page.getByRole('button', { name: 'View published version' }).click()
  const view = page.locator('[data-published-view]')
  await expect(view).toContainText('Version 3')
  await expect(view).toContainText('Ask the CRM agent')
  await expect(view.getByRole('textbox')).toHaveCount(0) // read only
  await view.getByRole('button', { name: 'Duplicate for me' }).click()
  await expect(page).toHaveURL(/#\/agents\/studio\/31$/)
  expect(dups).toEqual(['POST'])
  await ctx.close()
})

// ---- a11y + screenshots ---------------------------------------------------------------------------------------------------------------
for (const variant of VARIANTS) {
  test(`AC6: the share dialog is axe clean and screenshotted (${variantName(variant)})`, async ({ browser }) => {
    const history = [
      { id: 1, version: 1, scope: 'workspace', status: 'rejected', note: 'for the whole team', reason: 'Sends data to an external agent', createdAt: 1_765_000_000_000, reviewedAt: 1 },
      { id: 2, version: 2, scope: 'account', status: 'pending', note: null, reason: null, createdAt: 1_765_100_000_000, reviewedAt: null },
    ]
    const { ctx, page, dlg } = await openStudio(browser, variant, { history, members: [{ kind: 'user', principal: 'ana@example.com', role: 'editor' }, { kind: 'group', principal: 'Data Team', role: 'user' }] })
    await expect(dlg.locator('[data-share-request-row]')).toHaveCount(2)
    await axe(page, '[data-agent-share-dialog]')
    await shot(page, `share-dialog-${variantName(variant)}`)
    await ctx.close()
  })
  test(`AC6: the admin queue is axe clean and screenshotted (${variantName(variant)})`, async ({ browser }) => {
    const { ctx, page, panel } = await openAdmin(browser, variant)
    await panel.locator('[data-request-id="5"]').getByRole('button', { name: 'Review definition' }).click()
    await expect(panel.locator('[data-share-definition]')).toBeVisible()
    await axe(page, '[data-admin-agent-shares]')
    await panel.scrollIntoViewIfNeeded()
    await shot(page, `admin-queue-${variantName(variant)}`)
    await ctx.close()
  })
  test(`AC6: the bell is axe clean and screenshotted (${variantName(variant)})`, async ({ browser }) => {
    const ctx = await newVariantContext(browser, variant)
    const page = await ctx.newPage()
    await page.route('**/api/notifications?unread=1', (r) =>
      json(r, 200, { notifications: [{ id: 1, kind: 'agent.share.rejected', payload: { agentId: 12, version: 2, scope: 'account', reason: 'Sends data to an external agent' }, createdAt: 2, readAt: null }, { id: 2, kind: 'agent.share.approved', payload: { agentId: 7, version: 1, scope: 'workspace' }, createdAt: 1, readAt: null }] })
    )
    await page.goto('/#/chat')
    if (variant.mobile) await page.getByRole('button', { name: 'Open menu' }).first().click()
    await page.locator('#app-sidebar [data-notification-trigger]').click()
    await expect(page.locator('[data-notification-panel]')).toBeVisible()
    await axe(page, '#app-sidebar')
    await shot(page, `bell-${variantName(variant)}`)
    await ctx.close()
  })
}

test('keyboard: the dialog takes focus, Tab stays inside it and Escape closes it back to the Share button', async ({ browser }) => {
  const { ctx, page, dlg } = await openStudio(browser, LIGHT)
  await expect(dlg.getByLabel('E-mail')).toBeFocused()
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => !!document.activeElement?.closest('[data-agent-share-dialog]'))).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(dlg).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toBeFocused()
  await ctx.close()
})
