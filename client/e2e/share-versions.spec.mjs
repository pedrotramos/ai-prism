// Version-scoped shares (v2-scope versioning-v5, E2E item 2): the owner picks "Only these versions" and ticks two, and the recipient's shared view switches between EXACTLY
// those two. Every /api/shares* and /api/artifacts* request is answered with page.route (no backend), so the dialog, the access picker, the version checklist and the
// received view are real UI paths. Light and dark; the screenshots for the PR go to EVIDENCE_DIR.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import fs from 'node:fs'
import path from 'node:path'
import { newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()
const EVIDENCE = process.env.EVIDENCE_DIR || ''
const shot = async (page, name) => {
  if (!EVIDENCE) return
  fs.mkdirSync(EVIDENCE, { recursive: true })
  await page.screenshot({ path: path.join(EVIDENCE, `${name}.png`) })
}
const TOKEN = 'VeRsIoNsTeStToKeN1234'
const at = (n) => new Date(Date.now() + n * 86400_000).toISOString()
const meta = (n, title) => ({ versionNo: n, title, source: n === 1 ? 'chat_create' : 'studio_save', createdBy: 'e2e-user@example.com', createdAt: at(-n), sealed: true, review: 'none', baseVersionNo: n > 1 ? n - 1 : null, bytes: 120 })
const OWNER_VERSIONS = [meta(3, 'Memo v3'), meta(2, 'Memo v2'), meta(1, 'Memo v1')]
const DOC = { 1: '# Memo one\n\nThe first draft.', 3: '# Memo three\n\nThe third version.' }

const SUMMARY = { token: TOKEN, mode: 'snapshot', kind: 'artifact', title: 'Memo v3', owner: 'e2e-user@example.com', createdAt: at(0), expiresAt: at(30), revokedAt: null, recipients: 1, myRole: 'owner', lastViewedAt: null, sessionId: null, artifact: { kind: 'document', id: '21' } }

async function installOwner(page, posts) {
  let made = false
  await page.route('**/api/artifacts**', (route) => {
    const u = new URL(route.request().url())
    if (u.pathname.endsWith('/versions')) return route.fulfill({ json: { items: OWNER_VERSIONS, draft: false, phase: 'idle', nextCursor: null } })
    if (u.pathname.endsWith('/state')) return route.fulfill({ json: { phase: 'idle', phaseUntil: null, versionNo: 3, revision: 9, draft: false } })
    return route.fulfill({ json: { items: [{ kind: 'document', id: '21', title: 'Memo v3', updatedAt: at(-1), updatedBy: null, sessionId: String(ids.s1), projectId: null, share: null, readOnly: false, owner: 'e2e-user@example.com' }], nextCursor: null } })
  })
  await page.route('**/api/shares**', async (route) => {
    const req = route.request()
    const p = new URL(req.url()).pathname.replace(/^\/api\/shares\/?/, '')
    if (req.method() === 'GET' && p === 'preview') return route.fulfill({ json: { dataSources: [], requiresAcknowledgment: false, authorCount: 1, existingShares: made ? [SUMMARY] : [], policy: { live: true, maxRole: 'manage', maxExpiryDays: 90, allowNeverExpire: true } } })
    if (req.method() === 'POST' && p === '') {
      posts.push(req.postDataJSON())
      made = true
      return route.fulfill({ status: 201, json: { token: TOKEN, url: `/#/s/${TOKEN}`, mode: 'snapshot', expiresAt: at(30), dataSources: [], access: 'versions' } })
    }
    if (req.method() === 'GET' && p === '') return route.fulfill({ json: { items: made ? [SUMMARY] : [], nextCursor: null } })
    if (req.method() === 'GET' && p === `${TOKEN}/recipients`) return route.fulfill({ json: [{ kind: 'user', principal: 'bob@example.com', role: 'view', addedBy: 'e2e-user@example.com', addedAt: at(0) }] })
    return route.fulfill({ status: 404, json: { error: 'share_not_found' } })
  })
}

async function installRecipient(page, calls) {
  await page.route('**/api/shares**', async (route) => {
    const req = route.request()
    const p = new URL(req.url()).pathname.replace(/^\/api\/shares\/?/, '')
    calls.push(`${req.method()} ${p}`)
    if (req.method() === 'GET' && p === TOKEN) {
      return route.fulfill({ json: { mode: 'snapshot', kind: 'artifact', access: 'versions', title: 'Memo', owner: 'ana.lima@example.com', createdAt: at(-2), expiresAt: at(20), myRole: 'view', artifact: { kind: 'document' }, versions: [meta(3, 'Memo v3'), meta(1, 'Memo v1')] } })
    }
    const m = /^[^/]+\/versions\/(\d+)$/.exec(p)
    if (req.method() === 'GET' && m && DOC[Number(m[1])]) {
      const n = Number(m[1])
      return route.fulfill({ json: { ...meta(n, `Memo v${n}`), kind: 'document', artifactId: '21', content: { markdown: DOC[n] } } })
    }
    return route.fulfill({ status: 404, json: { error: 'share_not_found' } })
  })
}

for (const [name, variant] of [['dark', { theme: 'dark', mobile: false }], ['light', { theme: 'light', mobile: false }]]) {
  test(`the owner picks "only these versions", ticks v1 and v3 and shares: the body names access and the versions (${name})`, async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, variant)
    const page = await ctx.newPage()
    const posts = []
    await installOwner(page, posts)
    await SCREENS.welcome(page, baseURL, ids)
    await page.getByRole('button', { name: 'Artifacts', exact: true }).click()
    const card = page.getByRole('list', { name: 'Artifacts' }).getByRole('listitem').first()
    await card.hover()
    await card.getByRole('button', { name: /^Share Memo v3/ }).click()
    const d = page.getByRole('dialog')
    await expect(d.getByRole('radio', { name: 'Only these versions' })).toBeChecked()
    await expect(d.getByRole('radio', { name: 'Can see every version' })).toBeEnabled()
    await expect(d.getByRole('radio', { name: 'Can edit' })).toBeEnabled()
    const list = d.getByRole('list', { name: 'Only these versions' })
    await expect(list.getByRole('checkbox')).toHaveCount(3)
    // the newest is ticked first; tick v1 too and untick nothing
    await expect(list.getByRole('checkbox', { name: /v3/ })).toBeChecked()
    await list.getByRole('checkbox', { name: /v1/ }).check()
    await d.getByRole('textbox', { name: 'Add people or groups' }).fill('Bob@example.com')
    await d.getByRole('button', { name: 'Add', exact: true }).click()
    await shot(page, `after-${name}-share-versions-dialog`)
    const submit = d.getByRole('button', { name: 'Share', exact: true })
    await expect(submit).toBeEnabled()
    await submit.click()
    await expect(d.getByRole('button', { name: 'Copy link' })).toBeVisible()
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({ kind: 'artifact', artifact: { kind: 'document', id: '21' }, access: 'versions', versionNos: [1, 3], recipients: [{ kind: 'user', principal: 'bob@example.com' }] })
    expect(posts[0].mode).toBeUndefined()
    expect(posts[0].baseRevision).toBeUndefined() // not a legacy artifact
    await ctx.close()
  })

  test(`the recipient's shared view switches between exactly the listed versions and shows each one's content (${name})`, async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, variant)
    const page = await ctx.newPage()
    const calls = []
    await installRecipient(page, calls)
    await page.goto(`${baseURL}/#/s/${TOKEN}`)
    const pick = page.getByLabel('Version')
    await expect(pick.locator('option')).toHaveCount(2)
    await expect(pick.locator('option').nth(0)).toContainText('v3')
    await expect(pick.locator('option').nth(1)).toContainText('v1')
    await expect(page.getByText('You see only the versions ana.lima shared.')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Memo three' })).toBeVisible()
    await pick.selectOption('1')
    await expect(page.getByRole('heading', { name: 'Memo one' })).toBeVisible()
    await shot(page, `after-${name}-shared-versions-view`)
    expect(calls.filter((c) => c.startsWith('GET') && c.includes('/versions/')).map((c) => c.split('/').pop())).toEqual(['3', '1'])
    await expect(page.getByRole('button', { name: 'Make my copy of v1' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Export .docx' })).toBeVisible()
    const axe = await new AxeBuilder({ page }).analyze()
    expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([])
    await ctx.close()
  })
}
