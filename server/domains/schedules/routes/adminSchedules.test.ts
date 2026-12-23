import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from '../../../routes/authed.ts'
import registerAdminScheduleRoutes from './adminSchedules.ts'
import registerScheduleGrantRoutes from './schedulesGrant.ts'
import { createOfflineGrant } from '../offlineGrant.ts'
import { createTokenKeyProvider } from '../../../tokenKeyStore.ts'
import { ScheduleError } from '../../../db/schedules.ts'
import { JSON_ROUTE_LIMITS } from '../../../middleware/security.ts'
import { buildTokenKeyRing } from '../../../tokenKeys.ts'

// sched-t7: the admin routes of scheduled tasks (/api/admin/schedules...). Identity is mocked and the data layer is a recording fake: the audit, the
// allowlist and the RLS are proven against a real Postgres in server/db/schedulesAdmin.pg.test.ts; here the ROUTE contract is pinned.
//
//   AC1 a non-admin gets 403 on every route (and no identity 401) and nothing reaches the data layer
//   AC1 the list answers the data layer's page and nothing else; bad filters are 400 with a code
//   + pause needs a reason of 1..500 chars; owner pause validates the e-mail; every write route has a body-limit class; a write tells the engine
//   node --test server/domains/schedules/routes/adminSchedules.test.ts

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
    /** the schedule's owner, read by the admin (the grant check of a resume is the OWNER's, never the admin's) */
    owner: USER as string | null,
    async scheduleOwnerAsAdmin(email: string, _t: unknown, id: string) {
      rec('ownerOf', email, id)
      return db.owner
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

async function serve(env: Record<string, string | undefined> = { SCHEDULES_ENABLED: '1' }, keyRing: () => Promise<{ canEncrypt: boolean }> = async () => ({ canEncrypt: true }), grants: Record<string, string> = {}) {
  const db = makeDb()
  const grantLookups: string[] = []
  const signals: unknown[] = []
  const app = express()
  app.use(express.json())
  registerAdminScheduleRoutes(app, { auth: fakeAuth, requireAdmin: fakeRequireAdmin, db, env, keyRing, signal: (s: unknown) => signals.push(s), grantState: async (o: string) => (grantLookups.push(o), { state: grants[o] ?? 'active', capability: 'ok' }) } as unknown as Parameters<typeof registerAdminScheduleRoutes>[1])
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
  return { db, signals, grantLookups, call, close: () => new Promise((r) => server.close(r)) }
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

// ---- sched-k4 D2: the settings answer says WHY schedules cannot run yet (readiness), and a pre-enable is still saved -------------------------------------------------
const READY_ENV = { SCHEDULES_ENABLED: '1', DATABRICKS_HOST: 'https://dbc-1.cloud.databricks.com', DATABRICKS_APP_URL: 'https://app.example.com', OAUTH_CONNECTION_CLIENT_ID: 'cid-1', SCHEDULES_KEY_STORE: 'uc' }

test('sched-k4 D2: GET settings reports readiness: integration and key store, with the same checks the grant capability uses', async () => {
  const cases: Array<[string, Record<string, string | undefined>, { integration: boolean; keyStore: boolean; ready: boolean }]> = [
    ['nothing configured', { SCHEDULES_ENABLED: '1' }, { integration: false, keyStore: true, ready: false }],
    ['integration only', { ...READY_ENV, SCHEDULES_KEY_STORE: 'secret-scope' }, { integration: true, keyStore: false, ready: false }],
    ['both', READY_ENV, { integration: true, keyStore: true, ready: true }],
    ['secret scope', { ...READY_ENV, SCHEDULES_KEY_STORE: 'secret_scope', SCHEDULES_KEY_SCOPE: 'aiprism-x-schedule-keys' }, { integration: true, keyStore: true, ready: true }],
    ['a client id of blanks', { ...READY_ENV, OAUTH_CONNECTION_CLIENT_ID: '   ' }, { integration: false, keyStore: true, ready: false }],
  ]
  for (const [label, env, want] of cases) {
    const s = await serve(env)
    try {
      const r = await s.call('GET', '/api/admin/schedules/settings', ADMIN)
      assert.equal(r.status, 200, label)
      assert.deepEqual(r.body.readiness, want, label)
    } finally {
      await s.close()
    }
  }
})

test('sched-k4 D2: the readiness carries no value of the deploy (no client id, no host, no scope name), only booleans', async () => {
  const s = await serve({ ...READY_ENV, SCHEDULES_KEY_STORE: 'secret_scope', SCHEDULES_KEY_SCOPE: 'aiprism-secretname-schedule-keys' })
  try {
    const r = await s.call('GET', '/api/admin/schedules/settings', ADMIN)
    assert.deepEqual(Object.values(r.body.readiness).map((v) => typeof v), ['boolean', 'boolean', 'boolean'])
    const text = JSON.stringify(r.body)
    for (const v of ['cid-1', 'dbc-1', 'secretname']) assert.ok(!text.includes(v), v)
  } finally {
    await s.close()
  }
})

test('sched-k4 D2: an admin may PRE-ENABLE: enabled=true is saved with nothing configured, and the answer still says it is not ready', async () => {
  const s = await serve({ SCHEDULES_ENABLED: '1' })
  try {
    const r = await s.call('PUT', '/api/admin/schedules/settings', ADMIN, { enabled: true })
    assert.equal(r.status, 200)
    assert.equal(r.body.readiness.ready, false)
    assert.ok(s.db.calls.some((c) => c.fn === 'writeEnvelope'), 'the write reached the data layer')
    assert.deepEqual(s.signals, [{ enabled: true }])
  } finally {
    await s.close()
  }
})

test('sched-k4 D2 regression: an unset store with no k1 row is not ready when grant start answers key_unavailable', async () => {
  const env = { ...READY_ENV, SCHEDULES_KEY_STORE: undefined }
  const keys = createTokenKeyProvider({ env, refs: async () => [] })
  const grant = createOfflineGrant({
    config: () => ({ host: 'https://dbc-1.cloud.databricks.com', clientId: 'cid-1', redirectBase: 'https://app.example.com' }),
    ring: () => keys.ring(),
    tx: async (_owner, fn) => fn({ query: async () => ({ rows: [] }) } as never)
  })
  const app = express()
  const db = makeDb()
  app.use(express.json())
  registerAdminScheduleRoutes(app, { auth: fakeAuth, requireAdmin: fakeRequireAdmin, db, env } as never)
  registerScheduleGrantRoutes(app, { auth: fakeAuth, grant, env, envelopeEnabled: () => true, envelopeGate: async () => true })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (url: string, email: string) => {
    const response = await fetch(`${base}${url}`, { headers: { 'x-test-email': email } })
    const body = await response.json()
    return { status: response.status, body }
  }
  try {
    const grantView = await call('/api/schedules/grant', USER)
    const start = await call('/api/schedules/grant/start?mode=popup', USER)
    const settings = await call('/api/admin/schedules/settings', ADMIN)
    assert.equal(grantView.body.capability, 'ok')
    assert.deepEqual([start.status, start.body.code], [503, 'key_unavailable'])
    assert.deepEqual(settings.body.readiness, { integration: true, keyStore: false, ready: false })
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve(undefined)))
  }
})

// sched-k4 QA r1 fix 1: "ready" means the key ring can SEAL, the same check the grant start uses (a usable primary key for the configured backend), not a valid SCHEDULES_KEY_STORE
test('sched-k4 D2: readiness follows the key ring the grant start uses: no key, an unreadable primary or a ring that cannot encrypt is NOT ready', async () => {
  const unavailable = Object.assign(new Error('the token key ring is empty'), { code: 'key_unavailable' })
  const cases: Array<[string, () => Promise<{ canEncrypt: boolean }>, boolean]> = [
    ['usable', async () => ({ canEncrypt: true }), true],
    ['empty ring (key_unavailable)', async () => Promise.reject(unavailable), false],
    ['primary unreadable', async () => Promise.reject(Object.assign(new Error('x'), { code: 'uc_secrets_unavailable' })), false],
    ['decrypt-only ring (exposed scope)', async () => ({ canEncrypt: false }), false],
    ['an unknown failure', async () => Promise.reject(new Error('boom')), false],
  ]
  for (const [label, ring, ok] of cases) {
    const s = await serve(READY_ENV, ring)
    try {
      const r = await s.call('GET', '/api/admin/schedules/settings', ADMIN)
      assert.deepEqual(r.body.readiness, { integration: true, keyStore: ok, ready: ok }, label)
    } finally {
      await s.close()
    }
  }
})

test('sched-k4 D2: a misconfigured store is not ready and the ring is not even asked', async () => {
  let asked = 0
  const s = await serve({ ...READY_ENV, SCHEDULES_KEY_STORE: 'secret-scope' }, async () => (asked++, { canEncrypt: true }))
  try {
    assert.deepEqual((await s.call('GET', '/api/admin/schedules/settings', ADMIN)).body.readiness, { integration: true, keyStore: false, ready: false })
    assert.equal(asked, 0)
  } finally {
    await s.close()
  }
})

// sched-resume-grant: under the grant identity an admin resume needs the OWNER's grant (an admin cannot authorize for someone else): 409 grant_required, nothing resumed.
test('admin resume: the owner has no usable grant -> 409 grant_required and nothing is resumed; with one it resumes (id route and owner route)', async () => {
  const s = await serve({ SCHEDULES_ENABLED: '1' }, undefined, { [USER]: 'none' })
  try {
    for (const [p, b] of [['/api/admin/schedules/7/resume', {}], ['/api/admin/schedule-owners/resume', { owner: USER }]] as const) {
      const r = await s.call('POST', p, ADMIN, b)
      assert.equal(r.status, 409, p)
      assert.equal(r.body.code, 'grant_required', p)
    }
    assert.ok(!s.db.calls.some((c) => c.fn === 'resume' || c.fn === 'resumeOwner'), 'the data layer never resumes')
    assert.deepEqual([...new Set(s.grantLookups)], [USER], 'the lookup is the schedule\'s owner, never the admin')
  } finally {
    await s.close()
  }
  const ok = await serve({ SCHEDULES_ENABLED: '1' }, undefined, { [USER]: 'active' })
  try {
    assert.equal((await ok.call('POST', '/api/admin/schedules/7/resume', ADMIN, {})).status, 200)
    assert.equal((await ok.call('POST', '/api/admin/schedule-owners/resume', ADMIN, { owner: USER })).status, 200)
  } finally {
    await ok.close()
  }
})

test('admin resume: an unknown schedule is 404 (not grant_required)', async () => {
  const s = await serve({ SCHEDULES_ENABLED: '1' }, undefined, { [USER]: 'none' })
  try {
    s.db.owner = null
    assert.equal((await s.call('POST', '/api/admin/schedules/7/resume', ADMIN, {})).status, 404)
  } finally {
    await s.close()
  }
})

describe("adminSchedules.r2-slow-probe", () => {
  const ADMIN = 'admin@example.com'
  const USER = 'user@example.com'
  const ENV = {
    SCHEDULES_ENABLED: '1',
    DATABRICKS_HOST: 'https://dbc-1.cloud.databricks.com',
    DATABRICKS_APP_URL: 'https://app.example.com',
    OAUTH_CONNECTION_CLIENT_ID: 'cid-1',
    SCHEDULES_KEY_STORE: 'uc',
  }

  function auth(req: Request, res: Response, next: NextFunction) {
    const email = req.headers['x-test-email'] as string | undefined
    if (!email) return res.status(401).json({ error: 'no identity' })
    authed(req).email = email
    authed(req).token = 'test-token'
    next()
  }

  function requireAdmin(req: Request, res: Response, next: NextFunction) {
    if (authed(req).email !== ADMIN) return res.status(403).json({ error: 'admin_required' })
    authed(req).isAdmin = true
    next()
  }

  test('slow shared ring: readiness agrees with a successful grant start after the shared probe completes', async () => {
    const validRing = buildTokenKeyRing([{ id: 'k1', key: Buffer.alloc(32, 7) }], 'k1')
    let release!: (ring: typeof validRing) => void
    const slowRing = new Promise<typeof validRing>((resolve) => (release = resolve))
    const keyRing = () => slowRing
    const grant = createOfflineGrant({
      config: () => ({ host: ENV.DATABRICKS_HOST, clientId: ENV.OAUTH_CONNECTION_CLIENT_ID, redirectBase: ENV.DATABRICKS_APP_URL }),
      ring: keyRing,
    })
    const app = express()
    app.use(express.json())
    const db = { readScheduleEnvelope: async () => ({ enabled: true }) }
    registerAdminScheduleRoutes(app, { auth, requireAdmin, env: ENV, db, keyRing } as never)
    registerScheduleGrantRoutes(app, { auth, grant, env: ENV, envelopeEnabled: () => true, envelopeGate: async () => true })
    const server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const call = (path: string, email: string) => fetch(base + path, { headers: { 'x-test-email': email }, redirect: 'manual' })
    const settingsPromise = call('/api/admin/schedules/settings', ADMIN).then(async (r) => ({ status: r.status, body: await r.json() }))
    const startPromise = call('/api/schedules/grant/start?mode=popup', USER).then((r) => ({ status: r.status, location: r.headers.get('location') }))
    try {
      const settings = await settingsPromise
      release(validRing)
      const start = await startPromise
      assert.equal(start.status, 302)
      assert.match(start.location ?? '', /^https:\/\/dbc-1\.cloud\.databricks\.com\/oidc\/v1\/authorize/)
      assert.deepEqual(settings.body.readiness, { integration: true, keyStore: true, ready: true })
    } finally {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve(undefined)))
    }
  })
})
