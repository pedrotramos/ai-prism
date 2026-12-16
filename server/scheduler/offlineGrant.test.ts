// offlineGrant without a database (sched-g-t2, design-schedules-jobs.md §15.4): `begin` (the authorize URL), the missing configuration, and the source lint.
// Everything that touches schedule_grants runs in offlineGrant.pg.test.ts.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'

import { configFromEnv, createOfflineGrant, OfflineGrantError } from './offlineGrant.ts'
import { parseTokenKeys } from '../tokenKeys.ts'
import { BASE_SCOPES, OFFLINE_SCOPES } from '../../shared/schedulesOauth.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RING = parseTokenKeys(`k0:${randomBytes(32).toString('base64')}`)
const cfg = { host: 'https://ws.example.test', clientId: 'client-abc', redirectBase: 'https://app.example.test' }
const noDb = (async () => {
  throw new Error('begin must not touch the database')
}) as never
const make = (config: () => typeof cfg | null = () => cfg) => createOfflineGrant({ tx: noDb, ring: () => RING, config })

test('begin builds the authorize URL: client id, S256 PKCE, the app callback, exactly OFFLINE ∪ BASE scopes, a sealed state, and no secret', async () => {
  const { authorizeUrl, nonceCookie } = await make().begin('Ana@Test.invalid', 'popup', '#/schedules')
  const u = new URL(authorizeUrl)
  assert.equal(u.origin + u.pathname, 'https://ws.example.test/oidc/v1/authorize')
  assert.equal(u.searchParams.get('client_id'), 'client-abc')
  assert.equal(u.searchParams.get('response_type'), 'code')
  assert.equal(u.searchParams.get('redirect_uri'), 'https://app.example.test/api/schedules/grant/callback')
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
  assert.match(u.searchParams.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(new Set(u.searchParams.get('scope')!.split(' ')), new Set([...OFFLINE_SCOPES, ...BASE_SCOPES]))
  assert.equal(u.searchParams.has('prompt'), false, 'no prompt=none: the popup may need the Databricks UI')
  assert.equal(u.searchParams.has('client_secret'), false)
  const state = u.searchParams.get('state')!
  assert.match(state, /^[A-Za-z0-9_-]{20,2048}$/)
  assert.ok(!Buffer.from(state, 'base64url').toString('latin1').includes('ana@test.invalid'), 'the state is encrypted, not readable')
  assert.match(nonceCookie, /^[A-Za-z0-9_-]{16,}$/)
  assert.ok(!authorizeUrl.includes(nonceCookie), 'the cookie nonce rides only inside the sealed state')
})

test('begin: two calls never share a state, a nonce or a challenge', async () => {
  const g = make()
  const a = await g.begin('ana@test.invalid', 'popup')
  const b = await g.begin('ana@test.invalid', 'popup')
  assert.notEqual(a.nonceCookie, b.nonceCookie)
  const pa = new URL(a.authorizeUrl).searchParams
  const pb = new URL(b.authorizeUrl).searchParams
  for (const k of ['state', 'code_challenge']) assert.notEqual(pa.get(k), pb.get(k))
})

test('begin: `return` must be a hash route; anything else (open redirect, scheme, traversal, oversize) is refused', async () => {
  const g = make()
  for (const ok of ['#/', '#/schedules', '#/chat/new-1', undefined]) await g.begin('ana@test.invalid', 'redirect', ok)
  for (const bad of ['https://evil.test', '//evil.test', '/schedules', '#//evil.test', '#/a b', '#/..%2f', 'javascript:alert(1)', `#/${'a'.repeat(70)}`, '#/Upper']) {
    await assert.rejects(g.begin('ana@test.invalid', 'redirect', bad), (e: unknown) => e instanceof OfflineGrantError && e.code === 'invalid_return', bad)
  }
  await assert.rejects(g.begin('ana@test.invalid', 'tab' as never), OfflineGrantError)
  await assert.rejects(g.begin('', 'popup'), OfflineGrantError)
})

test('without the integration configured, begin refuses with oauth_not_configured and builds no URL', async () => {
  await assert.rejects(make(() => null).begin('ana@test.invalid', 'popup'), (e: unknown) => e instanceof OfflineGrantError && e.code === 'oauth_not_configured')
  await assert.rejects(make(() => ({ ...cfg, host: 'http://ws.example.test' })).begin('ana@test.invalid', 'popup'), (e: unknown) => e instanceof OfflineGrantError && e.code === 'oauth_not_configured', 'cleartext only to loopback')
})

test('offlineGrant.ts never logs and never reaches a platform other than the fixed OIDC paths', () => {
  const src = fs.readFileSync(path.join(HERE, 'offlineGrant.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
  assert.doesNotMatch(src, /console\.|process\.std(out|err)|\bdebugger\b/, 'the module has no logging channel of its own: events go through the injected sink, as fixed codes')
  assert.doesNotMatch(src, /all-apis|app_sp|runTurnHeadless|appServiceToken/, 'a grant never touches the app service principal (D61)')
  assert.doesNotMatch(src, /\.cause|JSON\.stringify\(\s*(e|err|error)\b/, 'an error is never forwarded with its cause or serialized')
})

test('the configuration of a PUBLIC client has no secret: host, client id and the app origin are enough', () => {
  const env = { DATABRICKS_HOST: 'https://ws.example.test', OAUTH_CONNECTION_CLIENT_ID: 'client-abc', A2A_OAUTH_REDIRECT_BASE: 'https://app.example.test' }
  assert.deepEqual(configFromEnv(env), { host: 'https://ws.example.test', clientId: 'client-abc', redirectBase: 'https://app.example.test' })
  assert.equal(configFromEnv({ ...env, OAUTH_CONNECTION_CLIENT_ID: '' }), null)
  assert.equal(configFromEnv({ ...env, OAUTH_CONNECTION_CLIENT_SECRET: 'ignored' })?.clientId, 'client-abc')
  assert.ok(!('clientSecret' in (configFromEnv({ ...env, OAUTH_CONNECTION_CLIENT_SECRET: 'ignored' }) ?? {})), 'a leftover secret in the environment is never read')
})

test('begin with a decrypt-only ring (a stale key cache) refuses with key_unavailable, not a raw error', async () => {
  const g = createOfflineGrant({ tx: noDb, ring: () => RING.decryptOnly(), config: () => cfg })
  await assert.rejects(g.begin('ana@test.invalid', 'popup'), (e: unknown) => e instanceof OfflineGrantError && e.code === 'key_unavailable')
})
