// The Observability Center's admin routes (observability + shares) never let an intermediary cache ANY answer: the header is set by a
// middleware mounted BEFORE auth and requireAdmin, so a 401/403 sent by those middleware carries it too (QA r2 on PR #329). Stubbed middleware
// and database layer: this proves the mounting order, not SQL.
//
//   node --test --test-timeout=60000 tests/routes/adminNoStore.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'

const NO_STORE = 'private, no-store'

async function boot() {
  const app = express()
  app.use(express.json())
  const deps = {
    // the same shape the real middleware answer with: a refusal sent from inside the middleware, before any handler
    auth: (req, res, next) => (req.headers['x-test-anon'] === '1' ? res.status(401).json({ error: 'unauthorized' }) : ((req.email = 'boss@test.invalid'), (req.token = 'tok'), next())),
    requireAdmin: (req, res, next) => (req.headers['x-test-admin'] === '1' ? next() : res.status(403).json({ error: 'admin_required', code: 'admin_required' })),
    ensureReady: async () => {},
  }
  const { default: obs } = await import('../../server/routes/adminObservability.ts')
  const { default: shares } = await import('../../server/domains/artifacts/routes/adminShares.ts')
  obs(app, { ...deps, observability: { meta: async () => ({}), activityReport: async () => ({}), recordUserView: async () => {} } })
  shares(app, deps)
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (method, path, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'POST' ? '{}' : undefined })
    return { status: res.status, cache: res.headers.get('cache-control') }
  }
  const close = () =>
    new Promise((r) => {
      server.close(r)
      server.closeAllConnections()
    })
  return { call, close }
}

const PATHS = [
  ['GET', '/api/admin/observability/meta'],
  ['GET', '/api/admin/observability/activity'],
  ['GET', '/api/admin/observability/activity?user=someone@test.invalid'],
  ['GET', '/api/admin/shares'],
  ['POST', '/api/admin/shares/1/revoke'],
]

test('401 (not signed in) and 403 (not an admin) from the middleware carry private, no-store on both route families', async () => {
  const t = await boot()
  try {
    for (const [m, p] of PATHS) {
      const anon = await t.call(m, p, { 'x-test-anon': '1' })
      assert.deepEqual([anon.status, anon.cache], [401, NO_STORE], `401 ${m} ${p}`)
      const nonAdmin = await t.call(m, p)
      assert.deepEqual([nonAdmin.status, nonAdmin.cache], [403, NO_STORE], `403 ${m} ${p}`)
    }
  } finally {
    await t.close()
  }
})

test('an unknown path under either family (404) is no-store too', async () => {
  const t = await boot()
  try {
    for (const p of ['/api/admin/observability/nope', '/api/admin/shares/1/nope']) {
      const r = await t.call('GET', p, { 'x-test-admin': '1' })
      assert.deepEqual([r.status, r.cache], [404, NO_STORE], p)
    }
  } finally {
    await t.close()
  }
})

test('the guard does not leak onto other admin routes', async () => {
  const t = await boot()
  try {
    const r = await t.call('GET', '/api/admin/audit', { 'x-test-admin': '1' })
    assert.equal(r.cache, null, 'not mounted here: no header, unchanged')
  } finally {
    await t.close()
  }
})
