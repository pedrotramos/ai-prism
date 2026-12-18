// SH1 (D84): validatePrincipal(kind, principal, token) → normalized | 'invalid' | 'unverified'. The principal is resolved through
// SCIM with the CALLER's token. 200 with a match = the normalized principal; 200 with none = 'invalid'; the caller's token not
// allowed to filter SCIM (401/403/404) = 'unverified' (the fallback of the design: accepted, shown as "não verificado"); a SCIM
// outage (5xx, timeout, network, malformed body) THROWS ScimUnavailableError (fail closed: the route answers 503 with retry).
//
//   node --test server/principal.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { validatePrincipal, ScimUnavailableError } from './principal.ts'

type Call = { url: string; auth: string | null }
function fake(status: number, body: unknown, calls: Call[] = []) {
  const fetchImpl = (async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url: String(url), auth: init?.headers?.authorization ?? null })
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}
const opts = (f: ReturnType<typeof fake>) => ({ fetchImpl: f.fetchImpl, host: () => 'https://ws.test', servicePrincipalToken: null })

test('a user found in SCIM comes back normalized, and the call carries the CALLER token and an escaped filter', async () => {
  const f = fake(200, { totalResults: 1, Resources: [{ userName: 'ana@corp.test' }] })
  assert.equal(await validatePrincipal('user', ' Ana@Corp.Test ', 'tok-ana', opts(f)), 'ana@corp.test')
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0]!.auth, 'Bearer tok-ana')
  const u = new URL(f.calls[0]!.url)
  assert.equal(u.pathname, '/api/2.0/preview/scim/v2/Users')
  assert.equal(u.searchParams.get('filter'), 'userName eq "Ana@Corp.Test"', 'the name as typed (trimmed): SCIM decides about case')
})

test('a group found in SCIM is normalized (lowercase), filtered by displayName', async () => {
  const f = fake(200, { totalResults: 1, Resources: [{ displayName: 'Data Team' }] })
  assert.equal(await validatePrincipal('group', 'Data Team', 'tok', opts(f)), 'data team')
  const u = new URL(f.calls[0]!.url)
  assert.equal(u.pathname, '/api/2.0/preview/scim/v2/Groups')
  assert.equal(u.searchParams.get('filter'), 'displayName eq "Data Team"')
})

test('an unknown principal (no match) is invalid; so is a Resources entry that is not the principal asked for', async () => {
  assert.equal(await validatePrincipal('user', 'ghost@corp.test', 't', opts(fake(200, { totalResults: 0, Resources: [] }))), 'invalid')
  assert.equal(await validatePrincipal('user', 'ghost@corp.test', 't', opts(fake(200, {}))), 'invalid')
  assert.equal(await validatePrincipal('user', 'ghost@corp.test', 't', opts(fake(200, { Resources: [{ userName: 'someone-else@corp.test' }] }))), 'invalid')
})

test('syntactically invalid principals are invalid without any SCIM call', async () => {
  const f = fake(200, {})
  assert.equal(await validatePrincipal('user', 'not-an-email', 't', opts(f)), 'invalid')
  assert.equal(await validatePrincipal('user', '', 't', opts(f)), 'invalid')
  assert.equal(await validatePrincipal('group', 'a"b', 't', opts(f)), 'invalid') // a quote would break out of the filter
  assert.equal(await validatePrincipal('group', 'a\\b', 't', opts(f)), 'invalid')
  assert.equal(await validatePrincipal('robot', 'x@y.z', 't', opts(f)), 'invalid')
  assert.equal(f.calls.length, 0)
})

test('neither the token nor the app may filter SCIM (401/403/404 both): unverified; the principal is still syntax-checked', async () => {
  for (const status of [401, 403, 404]) {
    assert.equal(await validatePrincipal('user', 'ana@corp.test', 't', opts(fake(status, {}))), 'unverified', String(status))
  }
})

test('D84 typo safety: after caller SCIM is denied, a service-principal no-match keeps the principal invalid', async () => {
  const calls: Call[] = []
  const fetchImpl = (async (url: string, init?: { headers?: Record<string, string> }) => {
    const auth = init?.headers?.authorization ?? null
    calls.push({ url, auth })
    if (auth === 'Bearer obo-token') return new Response('{}', { status: 403 })
    if (auth === 'Bearer app-token') return new Response('{"totalResults":0,"Resources":[]}', { status: 200 })
    return new Response('{}', { status: 500 })
  }) as unknown as typeof fetch
  const deps = {
    fetchImpl,
    host: () => 'https://ws.test',
    servicePrincipalToken: 'app-token',
  } as Parameters<typeof validatePrincipal>[3]

  assert.equal(await validatePrincipal('user', 'typo@corp.test', 'obo-token', deps), 'invalid')
  assert.deepEqual(calls.map((c) => c.auth), ['Bearer obo-token', 'Bearer app-token'])
})

test('no workspace host or no token: unverified (local dev); nothing is called', async () => {
  const f = fake(200, {})
  assert.equal(await validatePrincipal('user', 'ana@corp.test', 't', { fetchImpl: f.fetchImpl, host: () => '' }), 'unverified')
  assert.equal(await validatePrincipal('user', 'ana@corp.test', null, opts(f)), 'unverified')
  assert.equal(f.calls.length, 0)
})

test('a SCIM outage fails closed: 5xx, a malformed body, a network error and a timeout all throw ScimUnavailableError', async () => {
  await assert.rejects(validatePrincipal('user', 'ana@corp.test', 't', opts(fake(500, {}))), ScimUnavailableError)
  await assert.rejects(validatePrincipal('user', 'ana@corp.test', 't', opts(fake(200, 'not json'))), ScimUnavailableError)
  const boom = { fetchImpl: (async () => { throw new Error('ECONNRESET') }) as unknown as typeof fetch, host: () => 'https://ws.test' }
  await assert.rejects(validatePrincipal('user', 'ana@corp.test', 't', boom), ScimUnavailableError)
  const hang = { fetchImpl: ((_u: string, init?: { signal?: AbortSignal }) => new Promise((_r, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))) as unknown as typeof fetch, host: () => 'https://ws.test', timeoutMs: 20 }
  await assert.rejects(validatePrincipal('user', 'ana@corp.test', 't', hang), ScimUnavailableError)
})

test('C2: a user token denied by SCIM is retried with the app, same exact filter; the app\'s answer decides (found, none, or still denied)', async () => {
  const run = async (appStatus: number, appBody: unknown) => {
    const calls: Call[] = []
    const fetchImpl = (async (url: string, init?: { headers?: Record<string, string> }) => {
      const auth = init?.headers?.authorization ?? null
      calls.push({ url, auth })
      if (auth === 'Bearer obo') return new Response('{}', { status: 403 })
      return new Response(JSON.stringify(appBody), { status: appStatus })
    }) as unknown as typeof fetch
    const verdict = await validatePrincipal('group', 'Data Team', 'obo', { fetchImpl, host: () => 'https://ws.test', servicePrincipalToken: 'app', log: { info() {}, warn() {} } })
    return { verdict, calls }
  }
  const found = await run(200, { Resources: [{ displayName: 'DATA TEAM' }] })
  assert.equal(found.verdict, 'data team', 'case-insensitive compare, stored lowercase')
  assert.equal(found.calls.length, 2)
  assert.equal(found.calls[1]!.url, found.calls[0]!.url, 'the same exact lookup')
  assert.equal((await run(200, { Resources: [] })).verdict, 'invalid')
  assert.equal((await run(403, {})).verdict, 'unverified')
  await assert.rejects(run(500, {}), ScimUnavailableError)
})

test('C2: a service-principal token can be a function (lazy); with no app identity the verdict is unverified after ONE call', async () => {
  const f = fake(403, {})
  assert.equal(await validatePrincipal('user', 'ana@corp.test', 't', { fetchImpl: f.fetchImpl, host: () => 'https://ws.test', servicePrincipalToken: async () => null, log: { info() {}, warn() {} } }), 'unverified')
  assert.equal(f.calls.length, 1)
})
