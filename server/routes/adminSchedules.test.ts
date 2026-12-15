// sched-t7: the admin routes of scheduled tasks (/api/admin/schedules...). Identity is mocked and the data layer is a recording fake: the audit, the
// allowlist and the RLS are proven against a real Postgres in server/db/schedulesAdmin.pg.test.ts; here the ROUTE contract is pinned.
//
//   AC1 a non-admin gets 403 on every route (and no identity 401) and nothing reaches the data layer
//   AC1 the list answers the data layer's page and nothing else; bad filters are 400 with a code
//   + pause needs a reason of 1..500 chars; owner pause validates the e-mail; every write route has a body-limit class; a write tells the engine
//   node --test server/routes/adminSchedules.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from './authed.ts'
import registerAdminScheduleRoutes from './adminSchedules.ts'
import { ScheduleError } from '../db/schedules.ts'
import { JSON_ROUTE_LIMITS } from '../middleware/security.ts'

const ADMIN = 'admin@example.com'
const USER = 'user@example.com'

function makeDb() {
  const calls: Array<{ fn: string; email: string; args: unknown[] }> = []
  const rec = (fn: string, email: string, ...args: unknown[]) => calls.push({ fn, email, args })
  const db = {
    calls,
    pause: 'paused' as string,
    resume: 'resumed' as string,
    throwWith: null as Error | null,
    envelope: { enabled: false, maxRunCostUsd: 1, maxPerUser: 10, minFrequency: 'hourly' },
    async listSchedulesForAdmin(email: string, _t: unknown, o: unknown) {
      rec('list', email, o)
      if (db.throwWith) throw db.throwWith
      return { items: [{ id: '1', ownerEmail: USER }], nextCursor: null }
    },
    async pauseScheduleAsAdmin(email: string, _t: unknown, id: string, reason: string) {
      rec('pause', email, id, reason)
      return db.pause
    },
    async resumeScheduleAsAdmin(email: string, _t: unknown, id: string) {
      rec('resume', email, id)
      return db.resume
    },
    async pauseOwnerAsAdmin(email: string, _t: unknown, owner: string, reason: string) {
      rec('pauseOwner', email, owner, reason)
      return 2
    },
    async resumeOwnerAsAdmin(email: string, _t: unknown, owner: string) {
      rec('resumeOwner', email, owner)
      return 2
    },
    async readScheduleEnvelope(email: string) {
      rec('readEnvelope', email)
      return db.envelope
    },
    async writeScheduleEnvelope(email: string, _t: unknown, s: any) {
      rec('writeEnvelope', email, s)
      if (db.throwWith) throw db.throwWith
      db.envelope = { ...db.envelope, ...s }
    },
  }
  return db
}

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-obo-token-not-a-secret'
  next()
}
function fakeRequireAdmin(req: Request, res: Response, next: NextFunction) {
  if (authed(req).email === ADMIN) {
    authed(req).isAdmin = true
    return next()
  }
  res.status(403).json({ error: 'admin_required', code: 'admin_required' })
}

async function serve(env: Record<string, string | undefined> = { SCHEDULES_ENABLED: '1' }) {
  const db = makeDb()
  const signals: unknown[] = []
  const app = express()
  app.use(express.json())
  registerAdminScheduleRoutes(app, { auth: fakeAuth, requireAdmin: fakeRequireAdmin, db, env, signal: (s: unknown) => signals.push(s) } as unknown as Parameters<typeof registerAdminScheduleRoutes>[1])
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, p: string, email: string | null, body?: unknown) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...(email ? { 'x-test-email': email } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  return { db, signals, call, close: () => new Promise((r) => server.close(r)) }
}

const ROUTES: Array<[string, string, unknown?]> = [
  ['GET', '/api/admin/schedules'],
  ['GET', '/api/admin/schedules/settings'],
  ['PUT', '/api/admin/schedules/settings', { enabled: true }],
  ['POST', '/api/admin/schedules/7/pause', { reason: 'why' }],
  ['POST', '/api/admin/schedules/7/resume', {}],
  ['POST', '/api/admin/schedule-owners/pause', { owner: USER, reason: 'why' }],
  ['POST', '/api/admin/schedule-owners/resume', { owner: USER }],
]

test('AC1 a non-admin gets 403 (no identity 401) on every route and nothing reaches the data layer', async () => {
  const s = await serve()
  try {
    for (const [m, p, b] of ROUTES) {
      const r = await s.call(m, p, USER, b)
      assert.equal(r.status, 403, `${m} ${p}`)
      assert.equal(r.body.code, 'admin_required')
      assert.equal((await s.call(m, p, null, b)).status, 401, `${m} ${p}`)
    }
    assert.equal(s.db.calls.length, 0)
    assert.equal(s.signals.length, 0)
  } finally {
    await s.close()
  }
})

test('the admin routes work with the env flag off too (so the admin can read how to turn it on); settings say whether the flag is on', async () => {
  const s = await serve({})
  try {
    const r = await s.call('GET', '/api/admin/schedules/settings', ADMIN)
    assert.equal(r.status, 200)
    assert.equal(r.body.featureFlag, false)
    assert.deepEqual(r.body.ranges, { maxRunCostUsd: [0.05, 50], maxPerUser: [1, 50] })
    assert.deepEqual(r.body.frequencies, ['hourly', 'daily', 'weekly', 'monthly'])
    assert.equal((await serve().then(async (t) => { const x = await t.call('GET', '/api/admin/schedules/settings', ADMIN); await t.close(); return x })).body.featureFlag, true)
  } finally {
    await s.close()
  }
})

test('list: the filters are passed down validated; the answer is the data layer page', async () => {
  const s = await serve()
  try {
    const r = await s.call('GET', '/api/admin/schedules?status=paused_admin&owner=a%40example.com&cursor=12&limit=5', ADMIN)
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { items: [{ id: '1', ownerEmail: USER }], nextCursor: null })
    assert.deepEqual(s.db.calls[0]!.args[0], { status: 'paused_admin', owner: 'a@example.com', cursor: '12', limit: 5 })
    assert.equal((await s.call('GET', '/api/admin/schedules?status=bogus', ADMIN)).status, 400)
    assert.equal((await s.call('GET', '/api/admin/schedules?cursor=x1', ADMIN)).body.code, 'bad_cursor')
    assert.equal((await s.call('GET', '/api/admin/schedules?limit=0', ADMIN)).body.code, 'bad_limit')
  } finally {
    await s.close()
  }
})

test('settings: a write validates the keys, tells this process’s engine the switch, and answers the stored settings', async () => {
  const s = await serve()
  try {
    assert.equal((await s.call('PUT', '/api/admin/schedules/settings', ADMIN, {})).body.code, 'invalid_setting')
    assert.equal((await s.call('PUT', '/api/admin/schedules/settings', ADMIN, { other: 1 })).body.code, 'invalid_setting')
    assert.equal((await s.call('PUT', '/api/admin/schedules/settings', ADMIN, { enabled: 'yes' })).body.code, 'invalid_setting')
    assert.equal(s.db.calls.filter((c) => c.fn === 'writeEnvelope').length, 0)
    const r = await s.call('PUT', '/api/admin/schedules/settings', ADMIN, { enabled: true, maxPerUser: 4 })
    assert.equal(r.status, 200)
    assert.equal(r.body.enabled, true)
    assert.equal(r.body.maxPerUser, 4)
    assert.deepEqual(s.signals, [{ enabled: true }])
    await s.call('PUT', '/api/admin/schedules/settings', ADMIN, { maxPerUser: 5 })
    assert.equal(s.signals.length, 1, 'only a change of the switch is a signal')
    s.db.throwWith = new ScheduleError('invalid_setting')
    assert.equal((await s.call('PUT', '/api/admin/schedules/settings', ADMIN, { maxPerUser: 5000 })).status, 400)
  } finally {
    await s.close()
  }
})

test('pause and resume: the admin is the caller, the reason is required (<= 500), the statuses map to codes', async () => {
  const s = await serve()
  try {
    assert.equal((await s.call('POST', '/api/admin/schedules/7/pause', ADMIN, {})).body.code, 'reason_required')
    assert.equal((await s.call('POST', '/api/admin/schedules/7/pause', ADMIN, { reason: 'x'.repeat(501) })).body.code, 'reason_too_long')
    assert.equal((await s.call('POST', '/api/admin/schedules/abc/pause', ADMIN, { reason: 'x' })).status, 404)
    assert.equal((await s.call('POST', '/api/admin/schedules/7/pause', ADMIN, { reason: ' because ' })).status, 200)
    assert.deepEqual(s.db.calls.at(-1), { fn: 'pause', email: ADMIN, args: ['7', 'because'] })
    s.db.pause = 'not_active'
    assert.equal((await s.call('POST', '/api/admin/schedules/7/pause', ADMIN, { reason: 'x' })).body.code, 'not_active')
    s.db.pause = 'not_found'
    assert.equal((await s.call('POST', '/api/admin/schedules/7/pause', ADMIN, { reason: 'x' })).status, 404)
    assert.equal((await s.call('POST', '/api/admin/schedules/7/resume', ADMIN, {})).status, 200)
    s.db.resume = 'not_paused'
    const r = await s.call('POST', '/api/admin/schedules/7/resume', ADMIN, {})
    assert.equal(r.status, 409)
    assert.equal(r.body.code, 'not_paused')
  } finally {
    await s.close()
  }
})

test('owner pause and resume: a valid e-mail is required; the answer is how many schedules changed', async () => {
  const s = await serve()
  try {
    assert.equal((await s.call('POST', '/api/admin/schedule-owners/pause', ADMIN, { reason: 'x' })).body.code, 'owner_required')
    assert.equal((await s.call('POST', '/api/admin/schedule-owners/pause', ADMIN, { owner: 'not an email', reason: 'x' })).body.code, 'owner_required')
    assert.equal((await s.call('POST', '/api/admin/schedule-owners/pause', ADMIN, { owner: USER })).body.code, 'reason_required')
    assert.deepEqual((await s.call('POST', '/api/admin/schedule-owners/pause', ADMIN, { owner: USER, reason: 'x' })).body, { changed: 2 })
    assert.deepEqual((await s.call('POST', '/api/admin/schedule-owners/resume', ADMIN, { owner: USER })).body, { changed: 2 })
  } finally {
    await s.close()
  }
})

test('a data-layer failure answers 500 internal_error with no message text', async () => {
  const s = await serve()
  try {
    s.db.throwWith = new Error('password authentication failed for user "x"')
    const r = await s.call('GET', '/api/admin/schedules', ADMIN)
    assert.equal(r.status, 500)
    assert.deepEqual(r.body, { error: 'internal_error', code: 'internal_error' })
  } finally {
    await s.close()
  }
})

test('every state-changing admin schedule route has a body-limit class (small JSON = default)', () => {
  for (const w of ['PUT /api/admin/schedules/settings', 'POST /api/admin/schedules/:id/pause', 'POST /api/admin/schedules/:id/resume', 'POST /api/admin/schedule-owners/pause', 'POST /api/admin/schedule-owners/resume']) {
    const hit = JSON_ROUTE_LIMITS.find((r: { method: string; path: string }) => `${r.method} ${r.path}` === w)
    assert.ok(hit, `${w} has an entry`)
    assert.equal(hit.class, 'default', w)
  }
})
