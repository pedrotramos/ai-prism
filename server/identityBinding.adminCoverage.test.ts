// S-01 (D19 = B): an "admin route" is a route behind requireAdmin, and the policy that refuses it while the identity is
// unverified lives in server/identityPolicy.ts (a path registry, because a feature gate before requireAdmin and an
// implicit OPTIONS never reach it). This test is driven by the mounted route table (tests/fixtures/routeTable.snapshot.txt,
// itself checked against the live app by tests/routeTable.snapshot.test.mjs and server/routes/routeTable.test.ts): it fails
// if ANY route with requireAdmin in its chain, under any method (plus HEAD and OPTIONS for a GET), escapes the policy.
//
//   node --test server/identityBinding.adminCoverage.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { requireAdmin } from './middleware/requireAdmin.ts'
import { failsClosedWhileUnverified, isAdminPath } from './identityPolicy.ts'

// every method the route table can hold: the dump joins a route's methods with `|` and prints app.all() as `_ALL`
function parseRouteLine(line: string) {
  const m = line.match(/ROUTE ([A-Z_]+(?:\|[A-Z_]+)*) (\/\S+) \[([^\]]*)\]/)
  if (!m) return []
  return m[1]!.split('|').map((method) => ({ method, path: m[2]!, chain: m[3]!.split(',') }))
}

const table = readFileSync(new URL('../tests/fixtures/routeTable.snapshot.txt', import.meta.url), 'utf8')
  .split('\n')
  .flatMap(parseRouteLine)
const adminRoutes = table.filter((r) => r.chain.includes('requireAdmin'))
const concrete = (p: string) => p.replace(/:[^/]+/g, '1')

test('the route table has the admin routes this test is about (the scan is not broken)', () => {
  assert.ok(adminRoutes.length >= 80, `found only ${adminRoutes.length} requireAdmin routes`)
  for (const must of ['/api/costs', '/api/costs/meta', '/api/deck-templates/default', '/api/deck-templates/:id/scope', '/api/admins']) {
    assert.ok(adminRoutes.some((r) => r.path === must), `${must} is not in the route table as an admin route`)
  }
})

test('the scanner includes an explicit OPTIONS admin registration', () => {
  assert.deepEqual(parseRouteLine('ROUTE OPTIONS /api/admin/example [auth,requireAdmin,<anonymous>]'), [
    { method: 'OPTIONS', path: '/api/admin/example', chain: ['auth', 'requireAdmin', '<anonymous>'] },
  ])
})

test('every requireAdmin route of the route table fails closed while unverified (its method, HEAD and OPTIONS for a GET)', () => {
  const escaped: string[] = []
  for (const { method, path } of adminRoutes) {
    const methods = method === 'GET' ? ['GET', 'HEAD', 'OPTIONS'] : method === '_ALL' ? ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] : [method, 'OPTIONS']
    for (const m of methods) if (!failsClosedWhileUnverified(m, concrete(path))) escaped.push(`${m} ${path}`)
  }
  assert.deepEqual(escaped, [], 'admin routes that would be served while the identity is unverified: add their path to ADMIN_PATHS in server/identityPolicy.ts')
})

test('the path registry has no admin path that the route table does not know (no stale entries)', () => {
  const stale = ['/api/admin/x', '/api/admins', '/api/costs', '/api/costs/meta'].filter((p) => !isAdminPath(p))
  assert.deepEqual(stale, [])
  const known = new Set(table.map((r) => r.path))
  for (const p of ['/api/deck-templates/default', '/api/deck-templates/:id/scope']) assert.ok(known.has(p), p)
})

test('plain reads stay allowed while unverified; the stateful GETs are refused (ruled as writes)', () => {
  for (const url of ['/api/me', '/api/models', '/api/sessions', '/api/search?q=x', '/api/keepalive', '/api/events', '/api/turns/abc/events', '/api/sessions/1/export', '/api/a2a/oauth', '/api/schedules/grant']) {
    assert.equal(failsClosedWhileUnverified('GET', url), false, url)
  }
  for (const url of ['/api/a2a/oauth/github/start?agent=a2a:1', '/api/a2a/oauth/github/callback?code=x&state=y', '/api/schedules/grant/start', '/api/schedules/grant/callback?code=x']) {
    assert.equal(failsClosedWhileUnverified('GET', url), true, url)
  }
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal(failsClosedWhileUnverified(m, '/api/me'), true, m)
})

test('requireAdmin refuses a request marked identityUnverified with 503 identity_unverified before any lookup', async () => {
  const sent: { status?: number; body?: unknown; headers: Record<string, string> } = { headers: {} }
  const res = {
    status(c: number) { sent.status = c; return this },
    setHeader(k: string, v: string) { sent.headers[k.toLowerCase()] = v; return this },
    json(b: unknown) { sent.body = b; return this },
  }
  let nexted = false
  await requireAdmin({ method: 'GET', email: 'a@example.com', token: 't', identityUnverified: true } as never, res as never, (() => { nexted = true }) as never)
  assert.equal(nexted, false)
  assert.equal(sent.status, 503)
  assert.equal((sent.body as { code: string }).code, 'identity_unverified')
  assert.ok(Number(sent.headers['retry-after']) > 0)
})

test('the scanner reads every method a route line can carry (multi-method, _ALL, HEAD)', () => {
  assert.deepEqual(parseRouteLine('1 ROUTE GET|HEAD /api/admin/x [auth,requireAdmin]').map((r) => r.method), ['GET', 'HEAD'])
  assert.deepEqual(parseRouteLine('2 ROUTE _ALL /api/admin/y [auth,requireAdmin]').map((r) => r.method), ['_ALL'])
  assert.deepEqual(parseRouteLine('3 USE jsonBodyParserMiddleware ^\\/?(?=\\/|$)'), [])
})

test('case, slash and percent-encoding variants of a guarded path are refused too (Express routes them to the same handler)', () => {
  const guardedGets = ['/api/a2a/oauth/github/start', '/api/a2a/oauth/github/callback', '/api/schedules/grant/start', '/api/schedules/grant/callback', '/api/admin/settings', '/api/admins', '/api/costs/meta']
  for (const base of guardedGets) {
    const variants = [
      base.toUpperCase(),
      base.replace(/\/(\w)/g, (_m, c: string) => '/' + c.toUpperCase()),
      base + '/',
      base + '//',
      base.replace('/api/', '//api//'),
      base + '?x=1#frag',
      base.replace(/a/g, '%61'),
      base.replace('/api', '/%41pi'),
      'http://example.test' + base,
    ]
    for (const v of variants) assert.equal(failsClosedWhileUnverified('GET', v), true, v)
  }
  // an encoded slash stays inside its segment: the provider param is still one segment, so this is still the OAuth start
  assert.equal(failsClosedWhileUnverified('GET', '/api/a2a/oauth/x%2Fy/start'), true)
  // and a plain read is still a read in every spelling
  for (const v of ['/API/ME', '/api/me/', '/api//models', '/api/Keepalive', '/API/A2A/OAUTH', '/api/schedules/GRANT']) assert.equal(failsClosedWhileUnverified('GET', v), false, v)
})
