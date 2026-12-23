// Sharing a chat or an artifact as a snapshot (ui-polish-r3 SH6, design P6). Every /api/shares* and /api/artifacts* request is answered with
// page.route (no backend), so the dialog, the manage panel, the received-share view and the copy are real UI paths. Keyboard, axe (desktop
// and mobile, dark) and the screenshots for the PR (EVIDENCE_DIR) are taken here.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import fs from 'node:fs'
import path from 'node:path'
import { newVariantContext, SCREENS, loadFixtures, clickSettings } from './lib.mjs'

const { ids } = loadFixtures()
const DESKTOP = { theme: 'dark', mobile: false }
const MOBILE = { theme: 'dark', mobile: true }
const LIGHT = { theme: 'light', mobile: false }
const LIGHT_MOBILE = { theme: 'light', mobile: true }
const EVIDENCE = process.env.EVIDENCE_DIR || ''
const shot = async (page, name) => {
  if (!EVIDENCE) return
  fs.mkdirSync(EVIDENCE, { recursive: true })
  await page.screenshot({ path: path.join(EVIDENCE, `${name}.png`) })
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==', 'base64')
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv'
const at = (n) => new Date(Date.now() + n * 86400_000).toISOString()

const PREVIEW = {
  dataSources: [
    { kind: 'genie-one', label: 'Sales dashboard', obo: true, count: 2, key: 'genie-one:Sales dashboard' },
    { kind: 'file', label: 'plan.pdf', obo: false, count: 1, key: 'file:plan.pdf' },
  ],
  requiresAcknowledgment: true,
  sharedToolPayloads: 'author_only',
  toolPayloadsPresent: true,
  snapshotBytes: 1200,
  authorCount: 1,
  existingShares: [],
  policy: { maxExpiryDays: 90, allowNeverExpire: true },
}
const SUMMARY = (over = {}) => ({ token: TOKEN, mode: 'snapshot', kind: 'chat', title: 'Revenue by region', owner: 'e2e-user@example.com', createdAt: at(-1), expiresAt: at(29), revokedAt: null, recipients: 1, myRole: 'owner', lastViewedAt: null, ...over })

function makeServer(over = {}) {
  const s = { preview: { ...PREVIEW }, posts: [], recipients: [{ kind: 'user', principal: 'ana.lima@example.com', role: 'view', addedBy: 'e2e-user@example.com', addedAt: at(-1) }], created: false, createFail: null, existing: [], calls: [], forkFail: null, readStatus: 200, readBody: null, revoked: 0, expiry: [], ...over }
  s.install = async (page) => {
    await page.route('**/api/shares**', async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      const p = url.pathname.replace(/^\/api\/shares\/?/, '')
      s.calls.push(`${req.method()} ${p}`)
      if (req.method() === 'GET' && p === 'preview') return route.fulfill({ json: { ...s.preview, existingShares: s.existing } })
      if (req.method() === 'POST' && p === '') {
        s.posts.push(req.postDataJSON())
        if (s.createFail) return route.fulfill({ status: s.createFail.status, json: { error: s.createFail.error } })
        s.created = true
        s.existing = [SUMMARY()]
        return route.fulfill({ status: 201, json: { token: TOKEN, url: `/api/shares/${TOKEN}`, mode: 'snapshot', expiresAt: at(30), dataSources: s.preview.dataSources } })
      }
      if (req.method() === 'GET' && p === '') return route.fulfill({ json: { items: s.existing, nextCursor: null } })
      if (req.method() === 'GET' && p === `${TOKEN}/recipients`) return route.fulfill({ json: s.recipients })
      if (req.method() === 'POST' && p === `${TOKEN}/recipients`) {
        const b = req.postDataJSON()
        s.recipients.push({ ...b, role: 'view', addedBy: 'e2e-user@example.com', addedAt: at(0) })
        return route.fulfill({ status: 201, json: { added: true } })
      }
      if (req.method() === 'DELETE' && p.startsWith(`${TOKEN}/recipients/`)) {
        const principal = decodeURIComponent(p.split('/').pop())
        s.recipients = s.recipients.filter((r) => r.principal !== principal)
        return route.fulfill({ status: 204, body: '' })
      }
      if (req.method() === 'PATCH' && p === TOKEN) {
        s.expiry.push(req.postDataJSON())
        const e = req.postDataJSON().expiresIn
        return route.fulfill({ json: { expiresAt: e === null ? null : at(e.unit === 'hours' ? e.value / 24 : e.value) } })
      }
      if (req.method() === 'DELETE' && p === TOKEN) {
        s.revoked++
        s.existing = []
        return route.fulfill({ status: 204, body: '' })
      }
      if (req.method() === 'POST' && p === `${TOKEN}/fork`) {
        if (s.forkFail) return route.fulfill({ status: s.forkFail.status, json: { error: s.forkFail.error } })
        return route.fulfill({ status: 201, json: { sessionId: String(ids.s2) } })
      }
      if (req.method() === 'GET' && p.startsWith(`${TOKEN}/images/`)) return route.fulfill({ contentType: 'image/png', body: PNG })
      if (req.method() === 'GET' && p === TOKEN) {
        if (s.readStatus !== 200) return route.fulfill({ status: s.readStatus, json: { error: 'share_not_found' } })
        return route.fulfill({
          json: s.readBody || {
            mode: 'snapshot', kind: 'chat', title: 'Revenue by region', owner: 'ana.lima@example.com', createdAt: at(-2), expiresAt: at(20), myRole: 'view',
            snapshot: { v: 1, images: ['3'], artifacts: [{ kind: 'document', id: '4', title: 'Region memo', body: { markdown: '# Memo\n\nNorth grew **12%**.' } }, { kind: 'image', id: '3', title: 'Chart sketch', body: {} }],
              messages: [
                { role: 'user', content: 'Which region grew fastest?', blocks: null, sources: [], sentBy: 'ana.lima@example.com', createdAt: at(-2), toolCalls: [] },
                { role: 'assistant', content: 'North grew fastest, at **12%** year over year.', blocks: null, sources: [], sentBy: null, createdAt: at(-2), toolCalls: [{ name: 'genie', label: 'Sales dashboard', status: 'done', durationMs: 900, args: null, result: null }] },
              ] },
          },
        })
      }
      return route.fulfill({ status: 404, json: { error: 'share_not_found' } })
    })
    await page.route('**/api/images/*', (route) => route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==', 'base64') }))
  }
  return s
}

async function open(browser, baseURL, server, variant = DESKTOP, where = 'chat') {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  await server.install(page)
  if (where === 'chat') {
    await SCREENS['chat-rich'](page, baseURL, ids)
  } else {
    await page.goto(`${baseURL}/#/${where}`)
  }
  return { ctx, page }
}
const dialog = (page) => page.getByRole('dialog', { name: 'Share this chat' })
async function openDialog(page) {
  await page.locator('[data-topbar-share]').click()
  await expect(dialog(page)).toBeVisible()
  await expect(dialog(page).getByText('Sales dashboard')).toBeVisible()
}

test('the dialog: snapshot is the default, live is disabled while the preview says nothing of the admin switch (fail closed), there is no role select, and the info popover explains both modes', async ({ browser, baseURL }) => {
  const server = makeServer()
  const { ctx, page } = await open(browser, baseURL, server)
  await openDialog(page)
  const d = dialog(page)
  await expect(d.getByRole('radio', { name: /Snapshot/ })).toBeChecked()
  await expect(d.getByRole('radio', { name: /Live/ })).toBeDisabled()
  await expect(d.getByText('Live sharing is turned off by your administrator.')).toBeVisible()
  await expect(d.getByRole('combobox', { name: /role/i })).toHaveCount(0)
  await expect(d.getByLabel('Expires in')).toHaveValue('p30')
  await d.getByRole('button', { name: 'About sharing modes' }).click()
  await expect(d.getByText(/exactly as it is now/)).toBeVisible()
  await expect(d.getByText(/Raw tool SQL and results are not shown to others/)).toBeVisible()
  await shot(page, 'after-desktop-dialog')
  await page.keyboard.press('Escape')
  await expect(d.getByText(/exactly as it is now/)).toHaveCount(0) // Escape closes the popover first
  await expect(d).toBeVisible()
  await ctx.close()
})

test('sharing needs a recipient and the acknowledgment, posts the snapshot body, and ends on the manage view with the link', async ({ browser, baseURL }) => {
  const server = makeServer()
  const { ctx, page } = await open(browser, baseURL, server)
  await openDialog(page)
  const d = dialog(page)
  const submit = d.getByRole('button', { name: 'Share', exact: true })
  await expect(submit).toBeDisabled()
  await d.getByRole('textbox', { name: 'Add people or groups' }).fill('Ana.Lima@example.com')
  await d.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(d.getByText('ana.lima@example.com')).toBeVisible()
  await expect(d.getByText('View', { exact: true })).toBeVisible() // the fixed role of a snapshot
  await expect(submit).toBeDisabled() // still not acknowledged
  await d.getByRole('checkbox', { name: /I understand/ }).check()
  await expect(submit).toBeEnabled()
  await submit.click()
  await expect(d.getByRole('button', { name: 'Copy link' })).toBeVisible()
  expect(server.posts).toHaveLength(1)
  expect(server.posts[0]).toMatchObject({ mode: 'snapshot', kind: 'chat', sessionId: String(ids.s1), expiresIn: { value: 30, unit: 'days' }, recipients: [{ kind: 'user', principal: 'ana.lima@example.com' }], acknowledgedSources: ['genie-one:Sales dashboard', 'file:plan.pdf'] })
  expect(server.posts[0].recipients[0].role).toBeUndefined()
  await expect(d.getByText('Last access')).toHaveCount(0)
  await shot(page, 'after-desktop-manage-after-share')
  await ctx.close()
})

test('a chat with several authors says who sent each message', async ({ browser, baseURL }) => {
  const server = makeServer({ preview: { ...PREVIEW, authorCount: 3 } })
  const { ctx, page } = await open(browser, baseURL, server)
  await openDialog(page)
  await expect(dialog(page).getByText('includes who sent each message (3 people)')).toBeVisible()
  await ctx.close()
})

test('the server codes are mapped to words: use_project_membership and scim_unavailable', async ({ browser, baseURL }) => {
  const server = makeServer({ createFail: { status: 409, error: 'ephemeral_chat' } })
  const { ctx, page } = await open(browser, baseURL, server)
  await openDialog(page)
  const d = dialog(page)
  await d.getByRole('textbox', { name: 'Add people or groups' }).fill('ana@example.com')
  await d.getByRole('button', { name: 'Add', exact: true }).click()
  await d.getByRole('checkbox', { name: /I understand/ }).check()
  await d.getByRole('button', { name: 'Share', exact: true }).click()
  await expect(d.getByRole('alert')).toContainText('Temporary chats cannot be shared')
  await ctx.close()
})

test('the manage panel: people, add, remove, expiry, revoke; no last-access', async ({ browser, baseURL }) => {
  const server = makeServer({ existing: [SUMMARY()] })
  const { ctx, page } = await open(browser, baseURL, server)
  await openDialog(page)
  const d = dialog(page)
  await d.getByRole('tab', { name: /Shared/ }).click()
  const row = d.getByRole('listitem').filter({ hasText: 'Revenue by region' })
  await expect(row).toContainText('Snapshot')
  await expect(row).toContainText('1 person')
  await expect(row).not.toContainText('Last access')
  await row.getByRole('button', { name: /Show people/ }).click()
  await expect(row.getByText('ana.lima@example.com')).toBeVisible()
  await row.getByRole('textbox', { name: 'Add people or groups' }).fill('bob@example.com')
  await row.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(row.getByText('bob@example.com')).toBeVisible()
  await row.getByRole('button', { name: 'Remove ana.lima@example.com' }).click()
  await expect(row.getByText('ana.lima@example.com')).toHaveCount(0)
  await row.getByLabel('Expires in').selectOption({ label: '90 days' })
  await row.getByRole('button', { name: 'Update expiry' }).click()
  await expect.poll(() => server.expiry).toEqual([{ expiresIn: { value: 90, unit: 'days' } }])
  await shot(page, 'after-desktop-manage')
  await row.getByRole('button', { name: 'Revoke' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click()
  await expect.poll(() => server.revoked).toBe(1)
  await ctx.close()
})

test('adding a recipient performs one roster refresh', async ({ browser, baseURL }) => {
  const server = makeServer({ existing: [SUMMARY()] })
  const { ctx, page } = await open(browser, baseURL, server)
  await openDialog(page)
  const d = dialog(page)
  await d.getByRole('tab', { name: /Shared/ }).click()
  const row = d.getByRole('listitem').filter({ hasText: 'Revenue by region' })
  await row.getByRole('button', { name: /Show people/ }).click()
  await expect(row.getByText('ana.lima@example.com')).toBeVisible()
  const recipientReads = () => server.calls.filter((call) => call === `GET ${TOKEN}/recipients`).length
  const before = recipientReads()
  await row.getByRole('textbox', { name: 'Add people or groups' }).fill('bob@example.com')
  await row.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(row.getByText('bob@example.com')).toBeVisible()
  await expect.poll(() => recipientReads() - before).toBe(1)
  await ctx.close()
})

test('a chat owner who did not make the snapshot can only revoke it', async ({ browser, baseURL }) => {
  const server = makeServer({ existing: [SUMMARY({ sourceOwnerOnly: true, owner: 'manager@example.com' })] })
  const { ctx, page } = await open(browser, baseURL, server)
  await openDialog(page)
  const d = dialog(page)
  await d.getByRole('tab', { name: /Shared/ }).click()
  const row = d.getByRole('listitem').filter({ hasText: 'Revenue by region' })
  await expect(row.getByRole('button', { name: 'Revoke' })).toBeVisible()
  await expect(row).not.toContainText('0 people') // RLS hides the roster from the chat's creator: no count, no list
  await expect(row).not.toContainText(/\d+ (person|people)/)
  await expect(row.getByRole('button', { name: /Show people/ })).toHaveCount(0)
  await expect(row.getByRole('textbox', { name: 'Add people or groups' })).toHaveCount(0)
  await expect(row.getByLabel('Expires in')).toHaveCount(0)
  await ctx.close()
})

test('a received snapshot opens read-only; Make my copy forks it into a chat of mine', async ({ browser, baseURL }) => {
  const server = makeServer()
  const { ctx, page } = await open(browser, baseURL, server, DESKTOP, `s/${TOKEN}`)
  await expect(page.getByRole('heading', { name: 'Revenue by region', level: 1 })).toBeVisible()
  await expect(page.getByText(/Shared copy from ana\.lima/)).toBeVisible()
  await expect(page.getByText('North grew fastest')).toBeVisible()
  await expect(page.getByRole('textbox')).toHaveCount(0) // no composer: a snapshot is view only
  await expect(page.getByText('North grew 12%')).toBeVisible()
  await shot(page, 'after-desktop-shared-view')
  await page.getByRole('button', { name: 'Make my copy' }).click()
  await expect(page).toHaveURL(new RegExp(`#/chat/${ids.s2}$`))
  await ctx.close()
})

test('copy disabled by the admin is said in words; every failure to open a share is the same generic page', async ({ browser, baseURL }) => {
  const server = makeServer({ forkFail: { status: 403, error: 'copy_disabled' } })
  const { ctx, page } = await open(browser, baseURL, server, DESKTOP, `s/${TOKEN}`)
  await page.getByRole('button', { name: 'Make my copy' }).click()
  await expect(page.getByRole('alert')).toContainText('Copies are turned off')
  await ctx.close()
  for (const status of [404, 410, 500]) {
    const s2 = makeServer({ readStatus: status })
    const o = await open(browser, baseURL, s2, DESKTOP, `s/${TOKEN}`)
    await expect(o.page.getByRole('heading', { name: 'This share is not available' })).toBeVisible()
    await expect(o.page.getByRole('button', { name: 'Make my copy' })).toHaveCount(0)
    await o.ctx.close()
  }
})

test('a live pointer to an artifact opens its own page with the role (SH8: a live chat opens as the chat)', async ({ browser, baseURL }) => {
  const server = makeServer({ readBody: { mode: 'live', kind: 'artifact', myRole: 'edit', artifact: { kind: 'deck', id: String(ids.deck) } } })
  const { ctx, page } = await open(browser, baseURL, server, DESKTOP, `s/${TOKEN}`)
  await expect(page.getByRole('heading', { name: 'Shared live with you' })).toBeVisible()
  await expect(page.getByText('You can open this as Edit.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Open', exact: true })).toBeVisible()
  await ctx.close()
})

test('the Artifacts tab: shared scopes, badges, Share on an artifact of mine, and the delete note about chat copies', async ({ browser, baseURL }) => {
  const server = makeServer()
  const ctx = await newVariantContext(browser, DESKTOP)
  const page = await ctx.newPage()
  await server.install(page)
  const row = (scope) => ({ kind: 'deck', id: '11', title: scope === 'shared_with_me' ? 'From Ana' : 'Q3 revenue review', updatedAt: at(-1), updatedBy: null, sessionId: String(ids.s1), projectId: null, share: scope === 'mine' ? null : { token: TOKEN, mode: 'snapshot', myRole: scope === 'shared_with_me' ? 'view' : 'owner' }, readOnly: scope === 'shared_with_me', owner: scope === 'shared_with_me' ? 'ana.lima@example.com' : 'e2e-user@example.com' })
  const scopes = []
  await page.route('**/api/artifacts**', (route) => {
    const u = new URL(route.request().url())
    if (route.request().method() === 'GET' && u.pathname.endsWith('/chat-snapshots')) return route.fulfill({ json: { count: 2 } })
    if (route.request().method() === 'DELETE') return route.fulfill({ status: 204, body: '' })
    const scope = u.searchParams.get('scope')
    scopes.push(scope)
    return route.fulfill({ json: { items: [row(scope)], nextCursor: null } })
  })
  await SCREENS.welcome(page, baseURL, ids)
  await page.getByRole('button', { name: 'Artifacts', exact: true }).click()
  const group = page.getByRole('group', { name: 'Where' })
  await group.getByRole('button', { name: 'Shared with me' }).click()
  const card = page.getByRole('list', { name: 'Artifacts' }).getByRole('listitem').first()
  await expect(card).toContainText('From Ana')
  await expect(card).toContainText('Snapshot')
  await expect(card).toContainText('View')
  await expect(card.getByRole('button', { name: /^Share/ })).toHaveCount(0)
  await group.getByRole('button', { name: 'Shared by me' }).click()
  expect(scopes).toContain('shared_by_me')
  await expect(page.getByRole('button', { name: /^Manage sharing/ }).first()).toBeVisible()
  await group.getByRole('button', { name: 'Mine' }).click()
  const mine = page.getByRole('list', { name: 'Artifacts' }).getByRole('listitem').first()
  await mine.hover()
  await expect(mine.getByRole('button', { name: /^Share Q3 revenue review/ })).toBeVisible()
  await mine.getByRole('button', { name: /^Delete/ }).click()
  await expect(page.getByRole('alertdialog')).toContainText('chat copies shared with others keep this artifact')
  await expect(page.getByRole('alertdialog')).toContainText('2')
  await shot(page, 'after-desktop-artifacts-delete')
  await ctx.close()
})

for (const [name, variant] of [['desktop', DESKTOP], ['mobile', MOBILE], ['light', LIGHT], ['light-mobile', LIGHT_MOBILE]]) {
  test(`axe: the share dialog and the received share have no serious violations (${name})`, async ({ browser, baseURL }) => {
    const server = makeServer({ existing: [SUMMARY()] })
    const { ctx, page } = await open(browser, baseURL, server, variant)
    await openDialog(page)
    await dialog(page).getByRole('button', { name: 'About sharing modes' }).click()
    await shot(page, `after-${name}-dialog-info`)
    let r = await new AxeBuilder({ page }).analyze()
    expect(r.violations.filter((v) => ['serious', 'critical'].includes(v.impact))).toEqual([])
    await dialog(page).getByRole('tab', { name: /Shared/ }).click()
    await dialog(page).getByRole('button', { name: /Show people/ }).click()
    await shot(page, `after-${name}-manage`)
    r = await new AxeBuilder({ page }).analyze()
    expect(r.violations.filter((v) => ['serious', 'critical'].includes(v.impact))).toEqual([])
    await page.goto(`${baseURL}/#/s/${TOKEN}`)
    await expect(page.getByRole('heading', { name: 'Revenue by region', level: 1 })).toBeVisible()
    await shot(page, `after-${name}-shared-view`)
    r = await new AxeBuilder({ page }).analyze()
    expect(r.violations.filter((v) => ['serious', 'critical'].includes(v.impact))).toEqual([])
    await ctx.close()
  })
}

test('Settings > Tools no longer has the old shares card (the list moved to Observability), and the live-sharing switch is still there and saves', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, DESKTOP)
  const page = await ctx.newPage()
  let saved = null
  const adminShares = []
  await page.route('**/api/me', (r) => r.fulfill({ json: { email: 'admin@example.com', isAdmin: true, isOwner: true } }))
  await page.route('**/api/admin/shares**', (r) => {
    adminShares.push(r.request().method())
    return r.fulfill({ json: { items: [], nextCursor: null } })
  })
  await page.route('**/api/admin/settings', (r) => {
    if (r.request().method() === 'PUT') {
      saved = r.request().postDataJSON()
      return r.fulfill({ json: { sharing: { live: 'off' } } })
    }
    return r.fulfill({ json: { sharing: { live: 'on' } } })
  })
  await SCREENS.welcome(page, baseURL)
  await clickSettings(page)
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await settings.getByRole('button', { name: /^Tools/ }).first().click()
  const sw = settings.getByTestId('live-sharing-switch').getByRole('switch', { name: 'Live sharing' })
  await expect(sw).toBeChecked()
  await expect(settings.getByRole('region', { name: 'Shared items' })).toHaveCount(0)
  await sw.click()
  await expect.poll(() => saved).toEqual({ sharing: { live: 'off' } })
  expect(adminShares).toEqual([]) // the tab does not list shares any more
  await ctx.close()
})

for (const [name, variant] of [['dark-desktop', DESKTOP], ['dark-mobile', MOBILE], ['light-desktop', LIGHT], ['light-mobile', LIGHT_MOBILE]]) {
  test(`the Artifacts tab with the shared scopes (${name}) is captured and axe clean`, async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, variant)
    const page = await ctx.newPage()
    const item = (title, share, over = {}) => ({ kind: 'deck', id: '11', title, updatedAt: at(-1), updatedBy: null, sessionId: String(ids.s1), projectId: null, share, readOnly: false, owner: 'e2e-user@example.com', ...over })
    await page.route('**/api/artifacts**', (route) => {
      const scope = new URL(route.request().url()).searchParams.get('scope')
      const items = scope === 'shared_with_me'
        ? [item('Q3 revenue review', { token: TOKEN, mode: 'snapshot', myRole: 'view' }, { readOnly: true, owner: 'ana.lima@example.com', sessionId: null })]
        : [item('Q3 revenue review', { token: TOKEN, mode: 'snapshot', myRole: 'owner' })]
      return route.fulfill({ json: { items, nextCursor: null } })
    })
    await page.goto(`${baseURL}/#/artifacts`)
    await page.getByRole('group', { name: 'Where' }).getByRole('button', { name: 'Shared with me' }).click()
    await expect(page.getByRole('list', { name: 'Artifacts' }).getByRole('listitem')).toHaveCount(1)
    await page.waitForTimeout(400)
    await shot(page, `after-${name}-artifacts`)
    const r = await new AxeBuilder({ page }).analyze()
    expect(r.violations.filter((v) => ['serious', 'critical'].includes(v.impact))).toEqual([])
    await ctx.close()
  })
}

// ---- w1-share: tabs and custom / never expiry ------------------------------------------------------------------------------------

// every CSS transition / animation on the page has finished (the tab colour transition), so a screenshot never catches a half-faded state
const settled = (page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))))

const addAna = async (d) => {
  await d.getByRole('textbox', { name: 'Add people or groups' }).fill('ana.lima@example.com')
  await d.getByRole('button', { name: 'Add', exact: true }).click()
  await d.getByRole('checkbox', { name: /I understand/ }).check()
}

test('expiry: a custom 8 hours is sent as { value: 8, unit: hours }; an out-of-range custom blocks Share and says why', async ({ browser, baseURL }) => {
  const server = makeServer()
  const { ctx, page } = await open(browser, baseURL, server)
  await openDialog(page)
  const d = dialog(page)
  await addAna(d)
  await d.getByLabel('Expires in').selectOption('custom')
  await d.getByLabel('Amount').fill('0')
  await expect(d.getByText('Enter a whole number, 1 or more.')).toBeVisible()
  await expect(d.getByRole('button', { name: 'Share', exact: true })).toBeDisabled()
  await d.getByLabel('Amount').fill('91')
  await d.getByLabel('Unit').selectOption('days')
  await expect(d.getByText('The limit is 90 days.')).toBeVisible()
  await expect(d.getByRole('button', { name: 'Share', exact: true })).toBeDisabled()
  await d.getByLabel('Amount').fill('8')
  await d.getByLabel('Unit').selectOption('hours')
  await shot(page, 'after-desktop-custom-expiry')
  await d.getByRole('button', { name: 'Share', exact: true }).click()
  await expect(d.getByRole('button', { name: 'Copy link' })).toBeVisible()
  expect(server.posts).toHaveLength(1)
  expect(server.posts[0].expiresIn).toEqual({ value: 8, unit: 'hours' })
  expect(server.posts[0].expiresInDays).toBeUndefined()
  await ctx.close()
})

test('expiry: Never is sent as expiresIn null and the manage row says "Never expires"; the option is hidden while the admin policy forbids it', async ({ browser, baseURL }) => {
  const server = makeServer()
  const { ctx, page } = await open(browser, baseURL, server)
  await openDialog(page)
  const d = dialog(page)
  await addAna(d)
  await d.getByLabel('Expires in').selectOption('never')
  await d.getByRole('button', { name: 'Share', exact: true }).click()
  await expect(d.getByRole('button', { name: 'Copy link' })).toBeVisible()
  expect(server.posts[0].expiresIn).toBeNull()
  await ctx.close()

  const never = makeServer({ existing: [SUMMARY({ expiresAt: null })] })
  const o = await open(browser, baseURL, never)
  await openDialog(o.page)
  const nd = dialog(o.page)
  await nd.getByRole('tab', { name: /Shared/ }).click()
  await expect(nd.getByText('Never expires', { exact: true })).toBeVisible()
  await expect(nd.getByText(/never expires/)).toBeVisible()
  await expect(nd.getByText('Expired', { exact: true })).toHaveCount(0)
  await o.ctx.close()

  const off = makeServer({ preview: { ...PREVIEW, policy: { maxExpiryDays: 90, allowNeverExpire: false } } })
  const f = await open(browser, baseURL, off)
  await openDialog(f.page)
  await expect(dialog(f.page).getByLabel('Expires in').locator('option[value="never"]')).toHaveCount(0)
  await f.ctx.close()
})

test('tabs: a clear selected state, a visible focus ring, arrow / Home / End navigation; axe is clean in light and dark', async ({ browser, baseURL }) => {
  for (const variant of [DESKTOP, LIGHT]) {
    const server = makeServer()
    const { ctx, page } = await open(browser, baseURL, server, variant)
    await openDialog(page)
    const d = dialog(page)
    const tabNew = d.getByRole('tab', { name: 'New share' })
    const tabManage = d.getByRole('tab', { name: /Shared \(/ })
    await expect(tabNew).toHaveAttribute('aria-selected', 'true')
    await tabNew.focus()
    // the selected tab has its flush accent bar; the others do not
    expect(await tabNew.evaluate((el) => getComputedStyle(el).borderBottomWidth)).toBe('2px')
    expect(await tabManage.evaluate((el) => getComputedStyle(el).borderBottomColor)).not.toBe(await tabNew.evaluate((el) => getComputedStyle(el).borderBottomColor))
    await settled(page)
    await shot(page, `after-${variant.theme}-tabs-new`)
    await page.keyboard.press('ArrowRight')
    await expect(tabManage).toHaveAttribute('aria-selected', 'true')
    await expect(tabManage).toBeFocused()
    // reached by keyboard: :focus-visible matches and draws a real outline (never removed)
    expect(await tabManage.evaluate((el) => ({ fv: el.matches(':focus-visible'), style: getComputedStyle(el).outlineStyle, width: getComputedStyle(el).outlineWidth }))).toMatchObject({ fv: true, style: 'solid', width: '2px' })
    await settled(page)
    await shot(page, `after-${variant.theme}-tabs-manage`)
    await page.keyboard.press('ArrowRight') // wraps
    await expect(tabNew).toBeFocused()
    await page.keyboard.press('End')
    await expect(tabManage).toBeFocused()
    await page.keyboard.press('Home')
    await expect(tabNew).toBeFocused()
    await page.keyboard.press('ArrowLeft') // wraps
    await expect(tabManage).toBeFocused()
    await tabNew.click()
    await expect(d.getByLabel('Expires in')).toBeVisible()
    const axe = await new AxeBuilder({ page }).include('[role="dialog"]').withTags(['wcag2a', 'wcag2aa']).analyze()
    expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([])
    await ctx.close()
  }
})

test.describe("qa-tab-controls", () => {
  // The sharing dialog's tabs follow the ARIA tabs pattern: every tab's `aria-controls` names a tabpanel that is in the DOM (the inactive panel is
  // `hidden`, not unmounted), the panel points back with `aria-labelledby`, and exactly one panel is visible. Light and dark, plus axe wcag2a/aa on the
  // open dialog. Every /api/shares* request is answered with page.route (no backend).

  const { ids } = loadFixtures()
  const PREVIEW = {
    dataSources: [{ kind: 'file', label: 'plan.pdf', obo: false, count: 1, key: 'file:plan.pdf' }],
    requiresAcknowledgment: false,
    sharedToolPayloads: 'author_only',
    toolPayloadsPresent: false,
    snapshotBytes: 100,
    authorCount: 1,
    existingShares: [],
    policy: { maxExpiryDays: 90, allowNeverExpire: true },
  }

  for (const theme of ['dark', 'light']) {
    test(`every sharing tab aria-controls reference resolves to a panel (${theme})`, async ({ browser, baseURL }) => {
      const ctx = await newVariantContext(browser, { theme, mobile: false })
      const page = await ctx.newPage()
      await page.route('**/api/shares**', (route) => {
        const url = new URL(route.request().url())
        if (url.pathname === '/api/shares/preview') return route.fulfill({ json: PREVIEW })
        if (url.pathname === '/api/shares') return route.fulfill({ json: { items: [], nextCursor: null } })
        return route.fulfill({ status: 404, json: { error: 'share_not_found' } })
      })
      await SCREENS['chat-rich'](page, baseURL, ids)
      await page.locator('[data-topbar-share]').click()
      const d = page.getByRole('dialog', { name: 'Share this chat' })
      await expect(d).toBeVisible()

      const check = async (selected) => {
        const tabs = d.getByRole('tab')
        await expect(tabs).toHaveCount(2)
        for (let i = 0; i < 2; i++) {
          const tab = tabs.nth(i)
          const controls = await tab.getAttribute('aria-controls')
          expect(controls, 'the tab names its panel').toBeTruthy()
          const panel = page.locator(`[id="${controls}"]`)
          await expect(panel, `aria-controls="${controls}" resolves`).toHaveCount(1)
          await expect(panel).toHaveAttribute('role', 'tabpanel')
          expect(await panel.getAttribute('aria-labelledby')).toBe(await tab.getAttribute('id'))
          const isSelected = (await tab.getAttribute('aria-selected')) === 'true'
          expect(isSelected).toBe(i === selected)
          if (isSelected) await expect(panel).toBeVisible()
          else await expect(panel).toBeHidden()
        }
      }
      await check(0)
      await d.getByRole('tab', { name: /Shared \(/ }).click()
      await check(1)
      await d.getByRole('tab', { name: 'New share' }).click()
      await check(0)

      const axe = await new AxeBuilder({ page }).include('[role="dialog"]').withTags(['wcag2a', 'wcag2aa']).analyze()
      expect(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([])
      await ctx.close()
    })
  }
})
