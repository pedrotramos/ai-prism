// The Observability Center's read routes (item 28, O2): GET /api/admin/observability/meta and /activity. Stubbed database layer: this file
// proves the route contract (the gate, the validation codes, the timeout answer, the audit-before-read of a per-user drill-down), not SQL.
//
//   node --test --test-timeout=60000 tests/routes/adminObservability.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'

const ADMIN = 'boss@test.invalid'
const TARGET = 'someone@test.invalid'
const today = new Date().toISOString().slice(0, 10)
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10)

async function boot(overrides = {}) {
  const calls = []
  const observability = {
    meta: async () => {
      calls.push(['meta'])
      return { tabs: { activity: true, shares: true, agentApprovals: false, audit: true, schedules: false }, maxPeriodDays: 90, pendingAgentRequests: null }
    },
    recordUserView: async (email, _token, user, period) => {
      calls.push(['audit', email, user, period])
    },
    activityReport: async (email, _token, params) => {
      calls.push(['read', email, params])
      return { period: { from: params.from, to: params.to }, user: params.user ?? null, totals: {}, byDay: [], byUser: [], breakdowns: {}, notes: [], generatedAt: 'now', cached: false }
    },
    ...overrides,
  }
  const { default: register } = await import('../../server/routes/adminObservability.ts')
  const app = express()
  app.use(express.json())
  register(app, {
    auth: (req, _res, next) => {
      req.email = req.headers['x-test-email'] || ADMIN
      req.token = 'tok'
      next()
    },
    requireAdmin: (req, res, next) => (req.headers['x-test-admin'] === '1' ? next() : res.status(403).json({ error: 'admin_required', code: 'admin_required' })),
    ensureReady: async () => {},
    observability,
  })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const get = async (path, admin = true) => {
    const res = await fetch(base + path, { headers: admin ? { 'x-test-admin': '1' } : {} })
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers }
  }
  const close = () =>
    new Promise((r) => {
      server.close(r)
      server.closeAllConnections()
    })
  return { calls, get, close }
}

test('both routes refuse a non-admin before reading anything', async () => {
  const t = await boot()
  try {
    for (const p of ['/api/admin/observability/meta', '/api/admin/observability/activity', `/api/admin/observability/activity?user=${TARGET}`]) {
      const r = await t.get(p, false)
      assert.equal(r.status, 403, p)
      assert.equal(r.body.code, 'admin_required')
      assert.equal(r.headers.get('cache-control'), 'private, no-store', p)
    }
    assert.deepEqual(t.calls, [], 'nothing was read or audited')
  } finally {
    await t.close()
  }
})

test('meta: the tabs the server supports, the period cap, never cached', async () => {
  const t = await boot()
  try {
    const r = await t.get('/api/admin/observability/meta')
    assert.equal(r.status, 200)
    assert.equal(r.body.maxPeriodDays, 90)
    assert.equal(r.body.tabs.schedules, false, 'D66: the schedules slot is off')
    assert.equal(r.headers.get('cache-control'), 'private, no-store')
  } finally {
    await t.close()
  }
})

test('activity: the period is validated (90 days, ISO days, from <= to <= today) and the user is an exact e-mail', async () => {
  const t = await boot()
  try {
    const bad = [
      `from=${daysAgo(100)}&to=${today}`, // 101 days
      `from=${today}&to=${daysAgo(3)}`, // reversed
      `from=${daysAgo(3)}`, // one end only
      `from=2026-02-30&to=${today}`, // not a day
      `from=${daysAgo(1)}&to=${daysAgo(-3)}`, // the future
      'from=abc&to=def',
    ]
    for (const qs of bad) {
      const r = await t.get(`/api/admin/observability/activity?${qs}`)
      assert.deepEqual([r.status, r.body.code], [400, 'bad_period'], qs)
    }
    for (const u of ['not-an-email', `${TARGET}%`, 'a@b.c d', `${'x'.repeat(250)}@t.io`, 'a@b@example.com']) {
      const r = await t.get(`/api/admin/observability/activity?user=${encodeURIComponent(u)}`)
      assert.deepEqual([r.status, r.body.code], [400, 'invalid_user'], u)
    }
    assert.equal((await t.get(`/api/admin/observability/activity?user=a&user=b`)).body.code, 'invalid_user', 'a repeated parameter is refused')
    assert.deepEqual(t.calls, [], 'a refused request reads and audits nothing')
    const ok = await t.get(`/api/admin/observability/activity?from=${daysAgo(89)}&to=${today}`)
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.body.period, { from: daysAgo(89), to: today })
    assert.equal(ok.headers.get('cache-control'), 'private, no-store')
    const dflt = await t.get('/api/admin/observability/activity')
    assert.equal(dflt.status, 200)
    assert.equal(dflt.body.period.to, today, 'no period: the last 30 days')
    assert.equal(t.calls.filter((c) => c[0] === 'audit').length, 0, 'an aggregate page is not audited')
  } finally {
    await t.close()
  }
})

test('activity: a database timeout answers 503 activity_timeout; any other failure is a plain 500 that leaks nothing', async () => {
  for (const [err, status, code] of [
    [Object.assign(new Error('canceling statement due to statement timeout host=10.0.0.1'), { code: '57014' }), 503, 'activity_timeout'],
    [new Error('connection to server at "10.0.0.1" refused'), 500, 'internal_error'],
  ]) {
    const t = await boot({ activityReport: async () => { throw err } })
    try {
      const r = await t.get('/api/admin/observability/activity')
      assert.deepEqual([r.status, r.body.code], [status, code])
      assert.ok(!JSON.stringify(r.body).includes('10.0.0.1'), 'no cause text reaches the caller')
    } finally {
      await t.close()
    }
  }
})

test('drill-down: observability.user_view is written BEFORE the data is read, with the admin, the user and the period; a failed audit is a 500 and no data', async () => {
  const t = await boot()
  try {
    const r = await t.get(`/api/admin/observability/activity?user=${encodeURIComponent(TARGET.toUpperCase())}&from=${daysAgo(6)}&to=${today}`)
    assert.equal(r.status, 200)
    assert.deepEqual(t.calls.map((c) => c[0]), ['audit', 'read'], 'audit first')
    assert.deepEqual(t.calls[0].slice(1), [ADMIN, TARGET, { from: daysAgo(6), to: today }], 'the e-mail is lowercased')
    assert.equal(t.calls[1][2].user, TARGET)
  } finally {
    await t.close()
  }
  const failing = await boot({ recordUserView: async () => { throw new Error('audit refused') } })
  try {
    const r = await failing.get(`/api/admin/observability/activity?user=${encodeURIComponent(TARGET)}`)
    assert.deepEqual([r.status, r.body.code], [500, 'internal_error'])
    assert.deepEqual(failing.calls, [], 'the data was never read')
  } finally {
    await failing.close()
  }
})

test('every answer of the activity route, errors included, is private, no-store', async () => {
  const timeout = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
  const cases = [
    ['/api/admin/observability/activity?from=bad&to=bad', {}, 400],
    ['/api/admin/observability/activity?user=not-an-email', {}, 400],
    ['/api/admin/observability/activity', { activityReport: async () => { throw timeout } }, 503],
    ['/api/admin/observability/activity', { activityReport: async () => { throw new Error('boom') } }, 500],
    ['/api/admin/observability/meta', { meta: async () => { throw new Error('boom') } }, 500],
  ]
  for (const [path, over, status] of cases) {
    const t = await boot(over)
    try {
      const r = await t.get(path)
      assert.equal(r.status, status, path)
      assert.equal(r.headers.get('cache-control'), 'private, no-store', `${status} ${path}`)
    } finally {
      await t.close()
    }
  }
})
