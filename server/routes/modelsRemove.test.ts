// P5 / item 9: admins remove models from the catalog.
//   DELETE /api/admin/model-endpoints/:id         admin only; custom → deleted, curated → hidden (reversible)
//   POST   /api/admin/model-endpoints/:id/restore admin only; brings a hidden curated model back (not enabled)
// Identity and the database are injected: no Postgres, no workspace.
//   node --test server/routes/modelsRemove.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from './authed.ts'
import registerModelRoutes from './models.ts'
import { pickModelId } from '../models.ts'
import { MODELS } from '../llm.ts'

const ADMIN = 'admin@example.com'
const CURATED = 'databricks-claude-sonnet-5-5'

let overrides: Record<string, unknown> = {}
async function serve() {
  const calls: { fn: string; id: string; hide?: boolean; admin?: boolean }[] = []
  const deps = {
    auth: (req: Request, res: Response, next: NextFunction) => {
      const email = req.headers['x-test-email'] as string
      if (!email) return res.status(401).json({ error: 'no identity' })
      authed(req).email = email
      authed(req).token = 'obo-token'
      next()
    },
    requireAdmin: (req: Request, res: Response, next: NextFunction) => {
      if (authed(req).email === ADMIN) { authed(req).isAdmin = true; return next() }
      res.status(403).json({ error: 'admin_required', code: 'admin_required' })
    },
    removeModelOverride: async (_e: string, _t: string, id: string, o: { hide: boolean; remainsOffered?: (after: Record<string, unknown>) => boolean }, a: { admin?: boolean }) => {
      // what db.removeModelOverride does inside its transaction: apply the removal to the catalog, run the guard, refuse with last_model
      if (o.remainsOffered) {
        const after = { ...overrides }
        if (o.hide) after[id] = { endpointId: id, enabled: false, removed: true }
        else delete after[id]
        if (!o.remainsOffered(after)) throw Object.assign(new Error('last_model'), { code: 'last_model' })
      }
      calls.push({ fn: 'remove', id, hide: o.hide, admin: a.admin }) },
    restoreModelOverride: async (_e: string, _t: string, id: string, o: { admin?: boolean }) => { calls.push({ fn: 'restore', id, admin: o.admin }) },
  }
  const app = express()
  app.use(express.json())
  registerModelRoutes(app, deps as unknown as Parameters<typeof registerModelRoutes>[1])
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const hdr = (email?: string): Record<string, string> => (email ? { 'x-test-email': email } : {})
  return {
    calls,
    del: (id: string, email?: string) => fetch(`${base}/api/admin/model-endpoints/${encodeURIComponent(id)}`, { method: 'DELETE', headers: hdr(email) }),
    restore: (id: string, email?: string) => fetch(`${base}/api/admin/model-endpoints/${encodeURIComponent(id)}/restore`, { method: 'POST', headers: hdr(email) }),
    close: () => new Promise((r) => server.close(r)),
  }
}

test('non-admin gets 403 on remove and restore, and nothing is written', async () => {
  const s = await serve()
  try {
    assert.equal((await s.del(CURATED, 'user@example.com')).status, 403)
    assert.equal((await s.restore(CURATED, 'user@example.com')).status, 403)
    assert.equal((await s.del(CURATED)).status, 401)
    assert.deepEqual(s.calls, [])
  } finally { await s.close() }
})

test('admin removes a custom model → deleted; a curated one → hidden (reversible)', async () => {
  const s = await serve()
  try {
    const a = await s.del('my-custom-endpoint', ADMIN)
    assert.equal(a.status, 200)
    assert.deepEqual(await a.json(), { ok: true, mode: 'deleted' })
    const b = await s.del(CURATED, ADMIN)
    assert.deepEqual(await b.json(), { ok: true, mode: 'hidden' })
    assert.deepEqual(s.calls, [
      { fn: 'remove', id: 'my-custom-endpoint', hide: false, admin: true },
      { fn: 'remove', id: CURATED, hide: true, admin: true },
    ])
  } finally { await s.close() }
})

test('admin restores a hidden model', async () => {
  const s = await serve()
  try {
    const r = await s.restore(CURATED, ADMIN)
    assert.equal(r.status, 200)
    assert.deepEqual(s.calls, [{ fn: 'restore', id: CURATED, admin: true }])
  } finally { await s.close() }
})

test('a reference to a removed model id falls back to the app default (first enabled model)', () => {
  const list = [{ id: 'a-default' }, { id: 'b-other' }]
  assert.equal(pickModelId(list, 'b-other', 'fallback'), 'b-other')
  assert.equal(pickModelId(list, 'removed-model', 'fallback'), 'a-default')
  assert.equal(pickModelId(list, undefined, 'fallback'), 'a-default')
  assert.equal(pickModelId([], 'removed-model', 'fallback'), 'fallback')
})

test('the last chat model the catalog offers cannot be removed (409); an image model can', async () => {
  // every curated chat model is removed, so the only thing offered is the one custom model
  const allCuratedRemoved = Object.fromEntries(
    MODELS.filter((m) => (m.modality || 'chat') === 'chat').map((m) => [m.id, { endpointId: m.id, enabled: false, removed: true }])
  )
  const only = 'acme-only'
  overrides = { ...allCuratedRemoved, [only]: { endpointId: only, enabled: true } }
  const s = await serve()
  try {
    const r = await s.del(only, ADMIN)
    assert.equal(r.status, 409)
    assert.equal(((await r.json()) as { code: string }).code, 'last_model')
    assert.deepEqual(s.calls, [])
    // with another model still enabled the same removal goes through
    overrides = { ...overrides, 'acme-two': { endpointId: 'acme-two', enabled: true } }
    assert.equal((await s.del(only, ADMIN)).status, 200)
    // an image model never counts: the chat picker is unaffected
    assert.equal((await s.del('databricks-gemini-3-1-flash-image', ADMIN)).status, 200)
  } finally { overrides = {}; await s.close() }
})
