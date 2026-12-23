// The optional OAuth connection capability (D60, runner-t7): the single predicate capability(email), its status model and reason
// precedence, the health window under an injected clock, and Verify's single token call.
//
//   node --test server/domains/mcp/oauthConnection.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

import { createOauthConnection, HEALTH_WINDOW_MS, orgFromConfig } from './oauthConnection.ts'
import type { OauthConnectionDeps } from './oauthConnection.ts'
import { OAUTH_CONNECTION_SUPPORTED, requestedScopes } from '../../../shared/oauthConnection.ts'
import type { OauthSettings } from '../../../shared/oauthConnection.ts'

const KEY = Buffer.alloc(32, 7).toString('base64')
const FULL_ENV = { OAUTH_CONNECTION_CLIENT_ID: 'client-id-canary', DATABRICKS_HOST: 'https://adb-1.example.net', A2A_OAUTH_REDIRECT_BASE: 'https://app.example.com' } // a PUBLIC client: no secret, no key env (zero-ops)
const ON_BOTH: OauthSettings = { enabled: true, features: { offlineSchedules: true, budgetUsage: true } }
const BOTH_SUPPORTED = { offlineSchedules: true, budgetUsage: true }
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0)

function make(over: Partial<OauthConnectionDeps> & { fetchCalls?: { n: number } } = {}) {
  const calls = over.fetchCalls || { n: 0 }
  const clock = { t: NOW }
  const deps: OauthConnectionDeps = {
    env: FULL_ENV,
    supported: BOTH_SUPPORTED,
    readSettings: async () => ON_BOTH,
    readHealth: async () => ({ lastOkAt: null, lastErrorAt: null, lastErrorCode: null }),
    readGrant: async () => null,
    report: async () => {},
    fetch: (async () => {
      calls.n++
      return new Response('{}', { status: 400 })
    }) as typeof fetch,
    now: () => clock.t,
    ...over,
  }
  return { oc: createOauthConnection(deps), calls, clock }
}

test('shipped build flags: both features are unsupported', () => {
  assert.deepEqual({ ...OAUTH_CONNECTION_SUPPORTED }, { offlineSchedules: false, budgetUsage: false })
})

test('AC1 reason precedence: every row of the D60.1 status table', async () => {
  const rows: { name: string; deps: Partial<OauthConnectionDeps>; org: string; orgCode?: string; user: string; userCode?: string; offline: string; budget: string }[] = [
    { name: 'unsupported wins over a disabled switch', deps: { supported: { offlineSchedules: false, budgetUsage: false }, readSettings: async () => ({ enabled: false, features: { offlineSchedules: false, budgetUsage: false } }) }, org: 'disabled', user: 'not_consented', offline: 'unsupported', budget: 'unsupported' },
    { name: 'unsupported on a configured, enabled app', deps: { supported: { offlineSchedules: false, budgetUsage: false } }, org: 'ready', orgCode: 'unverified', user: 'not_consented', offline: 'unsupported', budget: 'unsupported' },
    { name: 'no key at all = disabled', deps: { readSettings: async () => ({ enabled: false, features: { offlineSchedules: true, budgetUsage: true } }) }, org: 'disabled', user: 'not_consented', offline: 'disabled', budget: 'disabled' },
    { name: 'feature_off for the feature not chosen', deps: { readSettings: async () => ({ enabled: true, features: { offlineSchedules: true, budgetUsage: false } }) }, org: 'ready', orgCode: 'unverified', user: 'not_consented', offline: 'not_consented', budget: 'feature_off' },
    { name: 'not_configured: missing client id', deps: { env: { ...FULL_ENV, OAUTH_CONNECTION_CLIENT_ID: '' } }, org: 'not_configured', orgCode: 'missing_client_id', user: 'not_consented', offline: 'not_configured', budget: 'not_configured' },
    { name: 'not_configured: missing host', deps: { env: { ...FULL_ENV, DATABRICKS_HOST: '' } }, org: 'not_configured', orgCode: 'missing_host', user: 'not_consented', offline: 'not_configured', budget: 'not_configured' },
    { name: 'not_configured: missing app origin', deps: { env: { ...FULL_ENV, A2A_OAUTH_REDIRECT_BASE: '' } }, org: 'not_configured', orgCode: 'missing_origin', user: 'not_consented', offline: 'not_configured', budget: 'not_configured' },
    { name: 'ready with leftover client secret and token-key env vars that nothing reads', deps: { env: { ...FULL_ENV, OAUTH_CONNECTION_CLIENT_SECRET: 'old', AI_PRISM_TOKEN_KEYS: 'garbage' }, readHealth: async () => ({ lastOkAt: NOW - 1000, lastErrorAt: null, lastErrorCode: null }) }, org: 'ready', user: 'not_consented', offline: 'not_consented', budget: 'not_consented' },
    { name: 'unreachable after a recent failure', deps: { readHealth: async () => ({ lastOkAt: null, lastErrorAt: NOW - 60_000, lastErrorCode: 'http_5xx' }) }, org: 'unreachable', orgCode: 'http_5xx', user: 'not_consented', offline: 'unreachable', budget: 'unreachable' },
    { name: 'ready, no grant: not_consented', deps: { readHealth: async () => ({ lastOkAt: NOW - 1000, lastErrorAt: null, lastErrorCode: null }) }, org: 'ready', user: 'not_consented', offline: 'not_consented', budget: 'not_consented' },
    { name: 'refused grant', deps: { readGrant: async () => ({ state: 'refused', code: 'invalid_grant', scopes: [] }), readHealth: async () => ({ lastOkAt: NOW - 1000, lastErrorAt: null, lastErrorCode: null }) }, org: 'ready', user: 'refused', userCode: 'invalid_grant', offline: 'refused', budget: 'refused' },
    { name: 'a grant that predates the budget feature: scope_missing', deps: { readGrant: async () => ({ state: 'consented', scopes: requestedScopes({ offlineSchedules: true, budgetUsage: false }) }), readHealth: async () => ({ lastOkAt: NOW - 1000, lastErrorAt: null, lastErrorCode: null }) }, org: 'ready', user: 'consented', offline: 'ok', budget: 'scope_missing' },
    { name: 'consented with every scope: ok', deps: { readGrant: async () => ({ state: 'consented', scopes: requestedScopes({ offlineSchedules: true, budgetUsage: true }) }), readHealth: async () => ({ lastOkAt: NOW - 1000, lastErrorAt: null, lastErrorCode: null }) }, org: 'ready', user: 'consented', offline: 'ok', budget: 'ok' },
  ]
  for (const r of rows) {
    const { oc } = make(r.deps)
    const v = await oc.capability('ana@example.com')
    assert.equal(v.org, r.org, `${r.name}: org`)
    assert.equal(v.orgCode, r.orgCode, `${r.name}: orgCode`)
    assert.equal(v.user, r.user, `${r.name}: user`)
    assert.equal(v.userCode, r.userCode, `${r.name}: userCode`)
    assert.equal(v.features.offline_schedules.reason, r.offline, `${r.name}: offline reason`)
    assert.equal(v.features.budget_usage.reason, r.budget, `${r.name}: budget reason`)
    assert.equal(v.features.offline_schedules.available, r.offline === 'ok', `${r.name}: offline available`)
    assert.equal(v.features.budget_usage.available, r.budget === 'ok', `${r.name}: budget available`)
  }
})

test('the user state is not_consented whenever the org is not ready, even with a grant', async () => {
  const { oc } = make({ env: { ...FULL_ENV, OAUTH_CONNECTION_CLIENT_ID: '' }, readGrant: async () => ({ state: 'consented', scopes: requestedScopes({ offlineSchedules: true, budgetUsage: true }) }) })
  const v = await oc.capability('ana@example.com')
  assert.equal(v.org, 'not_configured')
  assert.equal(v.user, 'not_consented')
})

test('orgFromConfig: the pure config check for a PUBLIC client: client id, workspace host and app origin, in that order; no secret, no key env', () => {
  assert.deepEqual(orgFromConfig({}), { state: 'not_configured', code: 'missing_client_id' })
  assert.deepEqual(orgFromConfig({ OAUTH_CONNECTION_CLIENT_ID: 'x' }), { state: 'not_configured', code: 'missing_host' })
  assert.deepEqual(orgFromConfig({ OAUTH_CONNECTION_CLIENT_ID: 'x', DATABRICKS_HOST: 'h' }), { state: 'not_configured', code: 'missing_origin' })
  assert.deepEqual(orgFromConfig({ OAUTH_CONNECTION_CLIENT_ID: 'x', DATABRICKS_HOST: 'h', DATABRICKS_APP_URL: 'https://app.example.com' }), { state: 'ready', code: undefined }, 'the app’s own URL is the origin when nothing overrides it')
  assert.deepEqual(orgFromConfig(FULL_ENV), { state: 'ready', code: undefined })
})

test('AC2 capability() never throws and never calls the network (an injected fetch counts 0), whatever fails inside', async () => {
  const boom = async () => {
    throw new Error('db down: password=hunter2')
  }
  const calls = { n: 0 }
  for (const over of [{}, { readSettings: boom }, { readHealth: boom }, { readGrant: boom }, { env: {} }, { readSettings: (async () => ({ enabled: 'yes' })) as never }]) {
    const { oc } = make({ ...over, fetchCalls: calls })
    const v = await oc.capability('ana@example.com')
    assert.ok(v && typeof v === 'object')
    assert.equal(v.features.offline_schedules.available, false)
  }
  const { oc } = make({ readSettings: boom, fetchCalls: calls })
  const v = await oc.capability('ana@example.com')
  assert.equal(v.org, 'unreachable')
  assert.equal(v.orgCode, 'internal')
  assert.equal(JSON.stringify(v).includes('hunter2'), false, 'an internal error text never reaches the view')
  assert.equal(calls.n, 0)
  // and an absent e-mail still answers
  assert.ok(await make().oc.capability(''))
})

test('AC3 health: unreachable after a reported failure, ready after a success, with the 15-minute window under an injected clock', async () => {
  const state = { lastOkAt: null as number | null, lastErrorAt: null as number | null, lastErrorCode: null as string | null }
  const clock = { t: NOW }
  const oc = createOauthConnection({
    env: FULL_ENV,
    supported: BOTH_SUPPORTED,
    readSettings: async () => ON_BOTH,
    readHealth: async () => ({ ...state }),
    readGrant: async () => null,
    report: async (ok, code) => {
      if (ok) state.lastOkAt = clock.t
      else {
        state.lastErrorAt = clock.t
        state.lastErrorCode = code ?? 'internal'
      }
    },
    fetch: (async () => new Response('{}')) as typeof fetch,
    now: () => clock.t,
  })
  assert.equal((await oc.capability('a@example.com')).org, 'ready')
  assert.equal((await oc.capability('a@example.com')).orgCode, 'unverified')
  await oc.reportTokenEndpoint({ ok: false, code: 'timeout' })
  oc.invalidate()
  let v = await oc.capability('a@example.com')
  assert.equal(v.org, 'unreachable')
  assert.equal(v.orgCode, 'timeout')
  clock.t += HEALTH_WINDOW_MS - 1
  oc.invalidate()
  assert.equal((await oc.capability('a@example.com')).org, 'unreachable', 'still inside the window')
  clock.t += 2
  oc.invalidate()
  assert.equal((await oc.capability('a@example.com')).org, 'ready', 'the window lapsed with no new failure')
  await oc.reportTokenEndpoint({ ok: false, code: 'http_5xx' })
  clock.t += 1000
  await oc.reportTokenEndpoint({ ok: true })
  oc.invalidate()
  v = await oc.capability('a@example.com')
  assert.equal(v.org, 'ready', 'a success after the failure clears it')
  assert.equal(v.orgCode, undefined)
})

test('reportTokenEndpoint never throws, and keeps only a fixed code', async () => {
  const seen: unknown[] = []
  const { oc } = make({ report: async (ok, code) => void seen.push([ok, code]) })
  await oc.reportTokenEndpoint({ ok: false, code: 'Bearer abc.def.ghi leaked' })
  assert.deepEqual(seen, [[false, 'internal']])
  const bad = make({ report: async () => { throw new Error('db') } })
  await bad.oc.reportTokenEndpoint({ ok: true })
})

test('settings and health are cached for 60 s; invalidate drops them', async () => {
  let reads = 0
  const { oc, clock } = make({ readSettings: async () => (reads++, ON_BOTH) })
  await oc.capability('a@example.com')
  await oc.capability('b@example.com')
  assert.equal(reads, 1)
  clock.t += 61_000
  await oc.capability('a@example.com')
  assert.equal(reads, 2)
  oc.invalidate()
  await oc.capability('a@example.com')
  assert.equal(reads, 3)
})

test('AC7 verify makes exactly one token call, reports the outcome, and never echoes a secret', async () => {
  const reports: unknown[] = []
  const sent: { url: string; init: RequestInit }[] = []
  const mk = (status: number, body: unknown) =>
    make({
      report: async (ok, code) => void reports.push([ok, code]),
      fetch: (async (url: string, init: RequestInit) => {
        sent.push({ url: String(url), init })
        return new Response(JSON.stringify(body), { status })
      }) as typeof fetch,
    }).oc
  // invalid_grant = the client authenticated
  let r = await mk(400, { error: 'invalid_grant', error_description: 'secret-canary token-canary' }).verify('https://app.example.com/api/oauth-connection/callback')
  assert.deepEqual(r, { ok: true })
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.url, 'https://adb-1.example.net/oidc/v1/token')
  assert.match(String(sent[0]!.init.body), /grant_type=authorization_code/)
  assert.match(String(sent[0]!.init.body), /client_id=client-id-canary/, 'a public client: the id rides in the body')
  assert.equal(JSON.stringify(sent[0]!.init.headers ?? {}).toLowerCase().includes('authorization'), false, 'and there is no Authorization header')
  assert.deepEqual(reports, [[true, undefined]])
  // invalid_client = the secret or id is wrong
  r = await mk(401, { error: 'invalid_client' }).verify('https://app.example.com/api/oauth-connection/callback')
  assert.deepEqual(r, { ok: false, code: 'invalid_client' })
  assert.deepEqual(reports[1], [false, 'invalid_client'])
  r = await mk(503, {}).verify('https://app.example.com/cb')
  assert.deepEqual(r, { ok: false, code: 'http_5xx' })
  assert.equal(sent.length, 3, 'one call per verify')
  for (const v of [r, ...reports]) {
    const s = JSON.stringify(v)
    for (const canary of ['secret-canary', 'client-id-canary', 'token-canary']) assert.equal(s.includes(canary), false)
  }
})

void test('verify classifies the live Databricks token-endpoint answers (probed on a real workspace)', async () => {
  const cb = 'https://app.example.com/api/oauth-connection/callback'
  const run = async (status: number, body: unknown) => {
    const reports: unknown[] = []
    const oc = make({ report: async (ok, code) => void reports.push([ok, code]), fetch: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch }).oc
    return { r: await oc.verify(cb), reports }
  }
  // known client, invalid code: 400 invalid_request "Invalid authorization code" -> the client is known
  let x = await run(400, { error: 'invalid_request', error_description: 'Invalid authorization code' })
  assert.deepEqual(x.r, { ok: true })
  assert.deepEqual(x.reports, [[true, undefined]])
  // unknown client id: 401 invalid_client
  x = await run(401, { error: 'invalid_client', error_description: 'Client authentication failed' })
  assert.deepEqual(x.r, { ok: false, code: 'invalid_client' })
  // an invalid_request about something else is still not a proof of a known client
  x = await run(400, { error: 'invalid_request', error_description: 'Missing parameter: grant_type' })
  assert.deepEqual(x.r, { ok: false, code: 'internal' })
  // a bare invalid_request without any description stays internal
  x = await run(400, { error: 'invalid_request' })
  assert.deepEqual(x.r, { ok: false, code: 'internal' })
  // redirect errors keep their code
  x = await run(400, { error: 'invalid_request', error_description: 'Invalid redirect_uri' })
  assert.deepEqual(x.r, { ok: false, code: 'redirect_mismatch' })
})

void test('verify: a success after a recorded failure clears the unreachable state', async () => {
  let stored: { lastOkAt: number | null; lastErrorAt: number | null; lastErrorCode: string | null } = { lastOkAt: null, lastErrorAt: NOW - 1000, lastErrorCode: 'internal' }
  const { oc } = make({
    readHealth: async () => stored,
    report: async (ok, code) => { stored = ok ? { ...stored, lastOkAt: NOW } : { ...stored, lastErrorAt: NOW, lastErrorCode: code ?? 'internal' } },
    fetch: (async () => new Response(JSON.stringify({ error: 'invalid_request', error_description: 'Invalid authorization code' }), { status: 400 })) as typeof fetch,
  })
  assert.equal((await oc.capability('a@example.com')).org, 'unreachable')
  oc.invalidate()
  assert.deepEqual(await oc.verify('https://a/cb'), { ok: true })
  assert.equal((await oc.capability('a@example.com')).org, 'ready')
})

test('verify: network failure and timeout map to fixed codes; an unconfigured app makes no call', async () => {
  const calls = { n: 0 }
  const net = make({ fetchCalls: calls, fetch: (async () => { calls.n++; throw new Error('ECONNREFUSED secret-canary') }) as typeof fetch }).oc
  assert.deepEqual(await net.verify('https://a/cb'), { ok: false, code: 'network' })
  const to = make({ fetch: (async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e }) as typeof fetch }).oc
  assert.deepEqual(await to.verify('https://a/cb'), { ok: false, code: 'timeout' })
  const none = make({ env: {}, fetchCalls: calls })
  const before = calls.n
  assert.deepEqual(await none.oc.verify('https://a/cb'), { ok: false, code: 'not_configured' })
  assert.equal(calls.n, before)
})

test('requestedScopes: the base scopes plus those of the enabled features only', () => {
  assert.deepEqual(requestedScopes({ offlineSchedules: false, budgetUsage: false }), ['openid', 'email', 'offline_access'])
  const off = requestedScopes({ offlineSchedules: true, budgetUsage: false })
  assert.ok(off.includes('sql') && !off.includes('billing'))
  assert.ok(requestedScopes({ offlineSchedules: false, budgetUsage: true }).includes('billing'))
})
