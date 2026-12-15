// GET/POST/DELETE /api/schedules/bridge (design-schedules-jobs.md 5.2, 14.2): the caller's own bridge registration. Identity, the
// store and the SP's view of the job are fakes that follow the contracts of server/scheduler/bridgeStore.ts and spJobs.ts; the RLS
// of schedule_bridges is proven where the table is (T1, server/rls.test.js).
//
//   node --test server/routes/schedules.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { authed } from './authed.ts'
import registerScheduleRoutes from './schedules.ts'
import type { BridgeRow, BridgeStore } from '../scheduler/bridgeStore.ts'
import type { SpJobs } from '../scheduler/spJobs.ts'
import type { JobSnapshot } from '../scheduler/bridgeVerify.ts'
import { JSON_ROUTE_LIMITS } from '../middleware/security.ts'

const ANA = 'ana@example.com'
const BOB = 'bob@example.com'
const NOW = new Date('2026-12-14T12:00:00Z')

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-token-not-a-secret'
  next()
}

function jobOf(owner: string, over: Record<string, unknown> = {}): JobSnapshot {
  return {
    job_id: 777,
    creator_user_name: owner,
    run_as_user_name: owner,
    settings: {
      max_concurrent_runs: 1,
      queue: { enabled: true },
      email_notifications: {},
      tags: { ai_prism_kind: 'schedule_bridge', ai_prism_app: 'ai-prism', ai_prism_bridge_version: '1' },
      tasks: [{ task_key: 'bridge', max_retries: 0, spark_python_task: { python_file: `/Users/${owner}/.ai-prism/bridge.py` } }],
      ...over,
    },
  } as JobSnapshot
}

interface Opts {
  enabled?: boolean
  job?: JobSnapshot | { status: number }
  minVersion?: number
  now?: () => Date
  extraEnv?: Record<string, string>
  /** the admin envelope switch as the engine cache holds it (default on) */
  envelopeOn?: boolean
  appJson?: Record<string, unknown>
}

async function serve(opts: Opts = {}) {
  const rows = new Map<string, BridgeRow>()
  const storeCalls: string[] = []
  const store: BridgeStore = {
    async read(email) {
      storeCalls.push(`read:${email}`)
      return rows.get(String(email)) ?? null
    },
    async upsert(email, _t, row) {
      storeCalls.push(`upsert:${email}`)
      rows.set(String(email), { ...row })
    },
    async touch(email, _t, patch) {
      storeCalls.push(`touch:${email}`)
      const r = rows.get(String(email))
      if (r) rows.set(String(email), { ...r, ...patch })
    },
    async remove(email) {
      storeCalls.push(`remove:${email}`)
      return rows.delete(String(email))
    },
  }
  const spCalls: string[] = []
  const spJobs: SpJobs = {
    async getJob(jobId) {
      spCalls.push(`get:${jobId}`)
      const j = opts.job ?? jobOf(ANA)
      return 'status' in j ? { status: j.status } : { status: 200, job: j }
    },
  }
  const app = express()
  app.use(express.json())
  registerScheduleRoutes(app, {
    auth: fakeAuth,
    store,
    spJobs,
    env: { SCHEDULES_ENABLED: opts.enabled === false ? '0' : '1', DATABRICKS_APP_NAME: 'ai-prism', AI_PRISM_RESOURCE_TAGS: '{"cost_center":"1234"}', ...opts.extraEnv },
    minVersion: opts.minVersion ?? 1,
    now: opts.now ?? (() => NOW),
    envelopeEnabled: () => opts.envelopeOn !== false,
    appJson: () => opts.appJson ?? null,
  })
  const server = app.listen(0)
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, email: string | null, body?: unknown) => {
    const r = await fetch(`${base}/api/schedules/bridge`, {
      method,
      headers: { 'content-type': 'application/json', ...(email ? { 'x-test-email': email } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await r.text()
    return { status: r.status, text, json: text ? JSON.parse(text) : null }
  }
  return { call, rows, storeCalls, spCalls, close: () => server.close() }
}

const GOOD = { jobId: 777, scriptVersion: 1, acl: { spLevel: 'CAN_MANAGE_RUN', otherManagers: [] } }

test('the feature flag off: POST and DELETE answer 404 schedules_disabled and touch nothing', async () => {
  const s = await serve({ enabled: false })
  try {
    for (const m of ['POST', 'DELETE']) {
      const r = await s.call(m, ANA, m === 'POST' ? GOOD : undefined)
      assert.equal(r.status, 404, m)
      assert.equal(r.json.error, 'schedules_disabled', m)
    }
    assert.deepEqual([s.storeCalls, s.spCalls], [[], []])
  } finally {
    s.close()
  }
})

test('the feature flag off: GET answers 200 capability feature_off (the UI needs the reason) and reads nothing', async () => {
  const s = await serve({ enabled: false })
  try {
    const r = await s.call('GET', ANA)
    assert.equal(r.status, 200)
    assert.equal(r.json.capability, 'feature_off')
    assert.equal(r.json.state, 'none')
    assert.equal(r.json.degraded, false)
    assert.equal(r.json.activateUrl, null)
    assert.deepEqual([s.storeCalls, s.spCalls], [[], []])
  } finally {
    s.close()
  }
})

test('sched-t7: the admin envelope off: capability admin_off, with no database read; the env flag off still wins', async () => {
  const s = await serve({ envelopeOn: false })
  try {
    const r = await s.call('GET', ANA)
    assert.equal(r.status, 200)
    assert.equal(r.json.capability, 'admin_off')
    assert.deepEqual([s.storeCalls, s.spCalls], [[], []], 'the answer comes from the engine cache: no read of any kind')
  } finally {
    s.close()
  }
  const off = await serve({ enabled: false, envelopeOn: false })
  try {
    assert.equal((await off.call('GET', ANA)).json.capability, 'feature_off')
  } finally {
    off.close()
  }
})

test('GET carries capability ok and degraded false while the feature is on', async () => {
  const s = await serve()
  try {
    const r = await s.call('GET', ANA)
    assert.equal(r.json.capability, 'ok')
    assert.equal(r.json.degraded, false)
  } finally {
    s.close()
  }
})

test('GET builds activateUrl from DATABRICKS_HOST and SCHEDULES_ACTIVATE_PATH, and is null when either is missing (fail closed)', async () => {
  const both = await serve({ extraEnv: { DATABRICKS_HOST: 'https://adb-1.azuredatabricks.net/', SCHEDULES_ACTIVATE_PATH: '/Workspace/Users/dep@example.com/.bundle/ai-prism/dev/files/schedules/activate' } })
  const bare = await serve({ extraEnv: { DATABRICKS_HOST: 'adb-1.azuredatabricks.net' } })
  const none = await serve()
  try {
    assert.equal((await both.call('GET', ANA)).json.activateUrl, 'https://adb-1.azuredatabricks.net/#workspace/Workspace/Users/dep@example.com/.bundle/ai-prism/dev/files/schedules/activate')
    assert.equal((await bare.call('GET', ANA)).json.activateUrl, null)
    assert.equal((await none.call('GET', ANA)).json.activateUrl, null)
  } finally {
    both.close()
    bare.close()
    none.close()
  }
})

test('activateUrl falls back to the activation path the deploy wrote in _app.json; the env var overrides it; nothing written means null', async () => {
  const FILE = '/Workspace/Users/dep@example.com/.bundle/ai-prism/dev/files/bundle/schedules/activate'
  const host = { DATABRICKS_HOST: 'https://adb-1.azuredatabricks.net' }
  const fromFile = await serve({ extraEnv: host, appJson: { APP_NAME: 'ai-prism', SCHEDULES_ACTIVATE_PATH: FILE } })
  const override = await serve({ extraEnv: { ...host, SCHEDULES_ACTIVATE_PATH: '/Workspace/other/activate' }, appJson: { SCHEDULES_ACTIVATE_PATH: FILE } })
  const nameOnly = await serve({ extraEnv: host, appJson: { APP_NAME: 'ai-prism' } })
  const bad = await serve({ extraEnv: host, appJson: { SCHEDULES_ACTIVATE_PATH: 'https://evil.example/x' } })
  const notString = await serve({ extraEnv: host, appJson: { SCHEDULES_ACTIVATE_PATH: 42 } })
  try {
    assert.equal((await fromFile.call('GET', ANA)).json.activateUrl, `https://adb-1.azuredatabricks.net/#workspace${FILE}`)
    assert.equal((await override.call('GET', ANA)).json.activateUrl, 'https://adb-1.azuredatabricks.net/#workspace/Workspace/other/activate')
    for (const s of [nameOnly, bad, notString]) assert.equal((await s.call('GET', ANA)).json.activateUrl, null)
  } finally {
    for (const s of [fromFile, override, nameOnly, bad, notString]) s.close()
  }
})

test('readAppJson reads bundle/schedules/_app.json from the app root and is null when missing or malformed', async () => {
  const { readAppJson } = await import('./schedules.ts')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(`${tmpdir()}/t8-`)
  try {
    assert.equal(readAppJson(dir), null)
    mkdirSync(`${dir}/bundle/schedules`, { recursive: true })
    writeFileSync(`${dir}/bundle/schedules/_app.json`, '{not json')
    assert.equal(readAppJson(dir), null)
    writeFileSync(`${dir}/bundle/schedules/_app.json`, '["x"]')
    assert.equal(readAppJson(dir), null)
    writeFileSync(`${dir}/bundle/schedules/_app.json`, '{"APP_NAME":"a","SCHEDULES_ACTIVATE_PATH":"/p/activate"}')
    assert.deepEqual(readAppJson(dir), { APP_NAME: 'a', SCHEDULES_ACTIVATE_PATH: '/p/activate' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('activateUrl refuses a path that is not an absolute workspace path, or carries a scheme, query or fragment', async () => {
  for (const bad of ['schedules/activate', 'https://evil.example/x', '/a b?x=1', '/a#b', '//evil.example/x']) {
    const s = await serve({ extraEnv: { DATABRICKS_HOST: 'https://adb-1.azuredatabricks.net', SCHEDULES_ACTIVATE_PATH: bad } })
    try {
      assert.equal((await s.call('GET', ANA)).json.activateUrl, null, bad)
    } finally {
      s.close()
    }
  }
})

test('no identity: 401, and nothing is read', async () => {
  const s = await serve()
  try {
    assert.equal((await s.call('GET', null)).status, 401)
    assert.deepEqual(s.storeCalls, [])
  } finally {
    s.close()
  }
})

test('GET with no bridge says none and hands activation the tags and the minimum version', async () => {
  const s = await serve({ minVersion: 2 })
  try {
    const r = await s.call('GET', ANA)
    assert.equal(r.status, 200)
    assert.equal(r.json.state, 'none')
    assert.equal(r.json.minVersion, 2)
    assert.equal(r.json.appName, 'ai-prism')
    assert.deepEqual(r.json.jobTags, { cost_center: '1234', ai_prism_app: 'ai-prism' })
    assert.deepEqual(s.spCalls, [])
  } finally {
    s.close()
  }
})

test('POST of a good registration verifies as the SP and stores it active', async () => {
  const s = await serve()
  try {
    const r = await s.call('POST', ANA, GOOD)
    assert.equal(r.status, 200)
    assert.deepEqual(r.json, { state: 'active', jobId: 777, scriptVersion: 1, verifiedAt: NOW.toISOString(), jobTags: r.json.jobTags, minVersion: 1, appName: 'ai-prism', capability: 'ok', degraded: false, activateUrl: null })
    assert.deepEqual(s.spCalls, ['get:777'])
    assert.equal(s.rows.get(ANA)?.state, 'active')
    const g = await s.call('GET', ANA)
    assert.equal(g.json.state, 'active')
    assert.equal(g.json.jobId, 777)
  } finally {
    s.close()
  }
})

test('POST bodies that are not a registration are 400 invalid_bridge and call nothing', async () => {
  const s = await serve()
  try {
    const bad: unknown[] = [
      undefined,
      {},
      [],
      { ...GOOD, jobId: '777' },
      { ...GOOD, jobId: 0 },
      { ...GOOD, jobId: -3 },
      { ...GOOD, jobId: 1.5 },
      { ...GOOD, jobId: 2 ** 60 },
      { ...GOOD, scriptVersion: 0 },
      { ...GOOD, scriptVersion: '1' },
      { ...GOOD, acl: undefined },
      { ...GOOD, acl: { spLevel: 5, otherManagers: [] } },
      { ...GOOD, acl: { spLevel: 'CAN_MANAGE_RUN', otherManagers: 'bob' } },
      { ...GOOD, acl: { spLevel: 'CAN_MANAGE_RUN', otherManagers: Array.from({ length: 200 }, (_, i) => `u${i}@x.y`) } },
      { ...GOOD, acl: { spLevel: 'x'.repeat(100), otherManagers: [] } },
    ]
    for (const b of bad) {
      const r = await s.call('POST', ANA, b)
      assert.equal(r.status, 400, JSON.stringify(b))
      assert.equal(r.json.error, 'invalid_bridge', JSON.stringify(b))
    }
    assert.deepEqual([s.storeCalls, s.spCalls], [[], []])
  } finally {
    s.close()
  }
})

test('every refusal code is stored as broken with its code, answered 200 (the notebook reads the state)', async () => {
  const fixtures: [string, Opts, object, string][] = [
    ['cron present', { job: jobOf(ANA, { schedule: { quartz_cron_expression: '0 0 8 * * ?' } }) }, GOOD, 'bridge_unverified'],
    ['email notifications', { job: jobOf(ANA, { email_notifications: { on_failure: ['a@b.c'] } }) }, GOOD, 'bridge_unverified'],
    ['SP can manage', {}, { ...GOOD, acl: { spLevel: 'CAN_MANAGE', otherManagers: [] } }, 'sp_permission_too_broad'],
    ['another manager', {}, { ...GOOD, acl: { spLevel: 'CAN_MANAGE_RUN', otherManagers: [BOB] } }, 'sp_permission_too_broad'],
    ['SP cannot run', {}, { ...GOOD, acl: { spLevel: 'CAN_VIEW', otherManagers: [] } }, 'sp_permission_missing'],
    ['path outside home', { job: jobOf(ANA, { tasks: [{ task_key: 'b', max_retries: 0, spark_python_task: { python_file: '/Workspace/Shared/bridge.py' } }] }) }, GOOD, 'script_outside_home'],
    ['wrong run_as', { job: Object.assign(jobOf(ANA), { run_as_user_name: BOB }) }, GOOD, 'not_run_as_owner'],
    ['somebody elses job', { job: jobOf(BOB) }, GOOD, 'not_run_as_owner'],
    ['outdated script', { minVersion: 3 }, GOOD, 'script_outdated'],
    ['job gone', { job: { status: 404 } }, GOOD, 'bridge_missing'],
    ['job hidden from the SP', { job: { status: 403 } }, GOOD, 'sp_permission_missing'],
  ]
  for (const [name, opts, body, code] of fixtures) {
    const s = await serve(opts)
    try {
      const r = await s.call('POST', ANA, body)
      assert.equal(r.status, 200, name)
      assert.equal(r.json.state, 'broken', name)
      assert.equal(r.json.code, code, name)
      assert.equal(s.rows.get(ANA)?.state, 'broken', name)
      assert.equal(s.rows.get(ANA)?.code, code, name)
    } finally {
      s.close()
    }
  }
})

test('a transient Jobs failure at registration is 503 jobs_unavailable and stores nothing', async () => {
  const s = await serve({ job: { status: 500 } })
  try {
    const r = await s.call('POST', ANA, GOOD)
    assert.equal(r.status, 503)
    assert.equal(r.json.error, 'jobs_unavailable')
    assert.equal(s.rows.size, 0)
  } finally {
    s.close()
  }
})

test('isolation: the store is only ever asked about the caller, and a second user sees none', async () => {
  const s = await serve()
  try {
    await s.call('POST', ANA, GOOD)
    const b = await s.call('GET', BOB)
    assert.equal(b.json.state, 'none')
    assert.ok(s.storeCalls.every((c) => c.endsWith(`:${ANA}`) || c === `read:${BOB}`), s.storeCalls.join())
    // Bob registering Anas job is refused by the owner check, not stored under Ana
    const x = await s.call('POST', BOB, GOOD)
    assert.equal(x.json.code, 'not_run_as_owner')
    assert.equal(s.rows.get(ANA)?.state, 'active')
  } finally {
    s.close()
  }
})

test('DELETE unregisters the caller only; the app never edits or deletes the job', async () => {
  const s = await serve()
  try {
    await s.call('POST', ANA, GOOD)
    s.spCalls.length = 0
    const r = await s.call('DELETE', ANA)
    assert.equal(r.status, 200)
    assert.equal(r.json.state, 'none')
    assert.equal(s.rows.has(ANA), false)
    assert.deepEqual(s.spCalls, [])
    // idempotent
    assert.equal((await s.call('DELETE', ANA)).status, 200)
    assert.equal((await s.call('DELETE', BOB)).json.state, 'none')
  } finally {
    s.close()
  }
})

test('the SP client has no write verb at all (the type is the guarantee)', async () => {
  const mod = await import('../scheduler/spJobs.ts')
  const client = mod.createSpJobs({ token: async () => 't', host: () => 'https://ws.example.com', fetchImpl: (async () => new Response('{}')) as never })
  assert.deepEqual(Object.keys(client), ['getJob'])
})

test('GET re-verifies lazily when the last verification is older than 24 h, and not before', async () => {
  let now = NOW
  const s = await serve({ now: () => now })
  try {
    await s.call('POST', ANA, GOOD)
    s.spCalls.length = 0
    now = new Date(NOW.getTime() + 23 * 3600_000)
    await s.call('GET', ANA)
    assert.deepEqual(s.spCalls, [])
    now = new Date(NOW.getTime() + 25 * 3600_000)
    const r = await s.call('GET', ANA)
    assert.deepEqual(s.spCalls, ['get:777'])
    assert.equal(r.json.state, 'active')
    assert.equal(r.json.verifiedAt, now.toISOString())
  } finally {
    s.close()
  }
})

test('lazy re-verification: a deleted job turns the bridge broken/bridge_missing; a Jobs outage keeps it', async () => {
  let now = NOW
  // drive the same server with a mutable job
  const cur: { job: JobSnapshot | { status: number } } = { job: jobOf(ANA) }
  const rows = new Map<string, BridgeRow>()
  const app = express()
  app.use(express.json())
  registerScheduleRoutes(app, {
    auth: fakeAuth,
    store: {
      read: async (e) => rows.get(String(e)) ?? null,
      upsert: async (e, _t, r) => void rows.set(String(e), { ...r }),
      touch: async (e, _t, p) => void rows.set(String(e), { ...rows.get(String(e))!, ...p }),
      remove: async (e) => rows.delete(String(e)),
    },
    spJobs: { getJob: async () => ('status' in cur.job ? { status: cur.job.status } : { status: 200, job: cur.job }) },
    env: { SCHEDULES_ENABLED: '1', DATABRICKS_APP_NAME: 'ai-prism' },
    envelopeEnabled: () => true,
    minVersion: 1,
    now: () => now,
  })
  const server = app.listen(0)
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/schedules/bridge`
  const h = { 'content-type': 'application/json', 'x-test-email': ANA }
  try {
    await fetch(base, { method: 'POST', headers: h, body: JSON.stringify(GOOD) })
    now = new Date(NOW.getTime() + 30 * 3600_000)
    cur.job = { status: 502 }
    const outage = await (await fetch(base, { headers: h })).json()
    assert.equal(outage.state, 'active', 'a Jobs outage is not a broken bridge')
    cur.job = { status: 404 }
    const gone = await (await fetch(base, { headers: h })).json()
    assert.equal(gone.state, 'broken')
    assert.equal(gone.code, 'bridge_missing')
    cur.job = jobOf(ANA, { schedule: { quartz_cron_expression: 'x' } })
    now = new Date(now.getTime() + 30 * 3600_000)
    const edited = await (await fetch(base, { headers: h })).json()
    assert.equal(edited.state, 'broken')
    assert.equal(edited.code, 'bridge_unverified')
  } finally {
    server.close()
  }
})

test('the write verbs name their body class in the JSON route table', () => {
  for (const method of ['POST', 'DELETE']) {
    const e = JSON_ROUTE_LIMITS.find((r) => r.method === method && r.path === '/api/schedules/bridge')
    assert.ok(e, `${method} /api/schedules/bridge`)
    assert.equal(e!.class, 'default')
  }
})

test('responses never carry a token, the self-reported ACL or the caller token', async () => {
  const s = await serve()
  try {
    const r = await s.call('POST', ANA, GOOD)
    assert.ok(!/fake-token|otherManagers|spLevel|Bearer/.test(r.text), r.text)
    assert.ok(!/fake-token|Bearer/.test((await s.call('GET', ANA)).text))
  } finally {
    s.close()
  }
})
