// GET /api/admin/models/list-rates (T4 / item 10): admin only, returns
// list-price suggestions per model and writes NOTHING. Identity, catalog and
// the gateway lookup are injected: no Postgres, no workspace.
//   node --test server/routes/modelsRates.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from './authed.ts'
import registerModelRoutes from './models.ts'

const ADMIN = 'admin@example.com'
const catalog = [
  { id: 'databricks-claude-sonnet-5-5', modality: 'chat', priceIn: null, priceOut: null, inferredPriceIn: 2, inferredPriceOut: 10 },
  { id: 'databricks-new-model', modality: 'chat', priceIn: 1, priceOut: 4, inferredPriceIn: null, inferredPriceOut: null },
  { id: 'databricks-gemini-3-1-flash-image', modality: 'image', priceIn: null, priceOut: null, inferredPriceIn: null, inferredPriceOut: null },
  { id: 'my-custom', modality: 'chat', priceIn: 5, priceOut: 6, inferredPriceIn: null, inferredPriceOut: null },
]

async function serve(over: Record<string, unknown> = {}) {
  const asked: { ids: string[]; tokens: (string | null)[] }[] = []
  const writes: string[] = []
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
    adminCatalog: async () => catalog,
    appToken: async () => 'sp-token',
    fetchRates: async (ids: string[], o: { tokens: (string | null)[] }) => {
      asked.push({ ids, tokens: o.tokens })
      return { rates: { 'databricks-claude-sonnet-5-5': { in: 3, out: 15 }, 'databricks-new-model': { in: 1, out: 4 } }, status: 'ok' }
    },
    upsertModelOverride: async (id: string) => { writes.push(id) },
    ...over,
  }
  const app = express()
  app.use(express.json())
  registerModelRoutes(app, deps as Parameters<typeof registerModelRoutes>[1])
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    asked, writes,
    post: (email?: string) => fetch(`${base}/api/admin/models/list-rates`, { headers: email ? { 'x-test-email': email } : {} }),
    close: () => new Promise((r) => server.close(r)),
  }
}

test('non-admin gets 403 and the gateway is never called', async () => {
  const s = await serve()
  try {
    const r = await s.post('user@example.com')
    assert.equal(r.status, 403)
    assert.equal(s.asked.length, 0)
    assert.equal((await s.post()).status, 401)
  } finally { await s.close() }
})

test('admin gets per-model suggestions (current vs list, source) and nothing is written', async () => {
  const s = await serve()
  try {
    const r = await s.post(ADMIN)
    assert.equal(r.status, 200)
    const body = (await r.json()) as { status: string; suggestions: Record<string, unknown>[] }
    assert.equal(body.status, 'ok')
    assert.deepEqual(body.suggestions, [
      { id: 'databricks-claude-sonnet-5-5', current: { in: 2, out: 10 }, list: { in: 3, out: 15 }, source: 'gateway', changed: true },
      { id: 'databricks-new-model', current: { in: 1, out: 4 }, list: { in: 1, out: 4 }, source: 'gateway', changed: false },
    ])
    assert.deepEqual(s.writes, [])
    // only databricks-* chat ids are asked about (image + custom stay manual); SP first, then the admin's token
    assert.deepEqual(s.asked[0]!.ids.sort(), ['databricks-claude-sonnet-5-5', 'databricks-new-model'])
    assert.deepEqual(s.asked[0]!.tokens, ['sp-token', 'obo-token'])
  } finally { await s.close() }
})

test('denied / unavailable degrade to 200 with a status the UI explains, never a 500', async () => {
  for (const status of ['denied', 'unavailable']) {
    const s = await serve({ fetchRates: async () => ({ rates: {}, status }) })
    try {
      const r = await s.post(ADMIN)
      assert.equal(r.status, 200)
      assert.deepEqual(await r.json(), { status, suggestions: [], noRate: [] })
    } finally { await s.close() }
  }
  const s = await serve({ fetchRates: async () => { throw new Error('boom') } })
  try {
    const r = await s.post(ADMIN)
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { status: 'unavailable', suggestions: [], noRate: [] })
  } finally { await s.close() }
})

test('a non-ok status never yields suggestions, even if the lookup handed back rates', async () => {
  const s = await serve({ fetchRates: async () => ({ rates: { 'databricks-claude-sonnet-5-5': { in: 3, out: 15 } }, status: 'unavailable' }) })
  try {
    const r = await s.post(ADMIN)
    assert.deepEqual(await r.json(), { status: 'unavailable', suggestions: [], noRate: [] })
  } finally { await s.close() }
})

test('models without a gateway rate are reported as noRate (manual), never as a suggestion', async () => {
  const s = await serve({ fetchRates: async () => ({ rates: { 'databricks-claude-sonnet-5-5': { in: 3, out: 15 } }, status: 'ok' }) })
  try {
    const body = (await (await s.post(ADMIN)).json()) as { status: string; suggestions: { id: string }[]; noRate: string[] }
    assert.deepEqual(body.suggestions.map((x) => x.id), ['databricks-claude-sonnet-5-5'])
    assert.deepEqual(body.noRate, ['databricks-new-model'])
  } finally { await s.close() }
})

test('a failed lookup reports no suggestions and no noRate list', async () => {
  const s = await serve({ fetchRates: async () => ({ rates: {}, status: 'unavailable' }) })
  try {
    assert.deepEqual(await (await s.post(ADMIN)).json(), { status: 'unavailable', suggestions: [], noRate: [] })
  } finally { await s.close() }
})
