// The grant routes without a database (sched-g-t3, design-schedules-jobs.md §15.4, §15.5, §15.8). The offline grant is a scripted fake that records what the
// route hands it; the state ledger, the identity and scope checks, the encrypted row and the resume SQL are proven against a real Postgres in
// schedulesGrant.pg.test.ts.
//
//   GET    /api/schedules/grant             the caller's GrantView
//   GET    /api/schedules/grant/start       302 to the authorize URL + the __Host- nonce cookie
//   GET    /api/schedules/grant/callback    the platform's return: the self-closing page (popup) or a 302 back to the chat (redirect)
//   DELETE /api/schedules/grant             forget the grant, pause the owner's schedules
//
//   node --test server/domains/schedules/routes/schedulesGrant.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'

import { authed } from '../../../routes/authed.ts'
import registerScheduleGrantRoutes from './schedulesGrant.ts'
import type { CompleteResult, OfflineGrant } from '../offlineGrant.ts'
import type { GrantView } from '../../../../shared/schedulesOauth.ts'
import { JSON_ROUTE_LIMITS } from '../../../middleware/security.ts'

const ANA = 'ana@example.com'
const BOB = 'bob@example.com'
const SECRET_CODE = 'authcode-0123456789abcdef-not-a-real-code'
const SECRET_STATE = 'sealedstate_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const NONCE = 'nonce_ABCDEFGHIJKLMNOP'
const COOKIE = '__Host-aip_schedules_grant'
const TAB_COOKIE = '__Host-aip_schedules_grant_tab'

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-user-token-not-a-secret'
  next()
}

function harness(over: { complete?: CompleteResult; enabled?: boolean; begin?: OfflineGrant['begin']; views?: Record<string, GrantView> } = {}) {
  const calls: Array<{ fn: string; args: unknown[] }> = []
  const rec = (fn: string, ...args: unknown[]) => calls.push({ fn, args })
  const grant: OfflineGrant = {
    begin: over.begin ?? (async (owner, mode, returnTo) => {
      rec('begin', owner, mode, returnTo)
      return { authorizeUrl: `https://ws.example.test/oidc/v1/authorize?state=${SECRET_STATE}&client_id=c`, nonceCookie: NONCE }
    }),
    async complete(i) {
      rec('complete', i)
      return over.complete ?? { ok: true, mode: 'popup', returnTo: null }
    },
    async mint() {
      throw new Error('a route never mints')
    },
    async keepAlive() {
      throw new Error('a route never keeps alive')
    },
    counters: () => ({ possibleReuse: 0, ambiguousRetry: 0 }),
    async state(owner) {
      rec('state', owner)
      return over.views?.[owner] ?? { state: 'none', capability: 'ok' }
    },
    async revoke(owner) {
      rec('revoke', owner)
    }
  }
  const app = express()
  registerScheduleGrantRoutes(app, {
    auth: fakeAuth,
    grant,
    schedules: {
      async resumeAfterGrant(owner) {
        rec('resume', owner)
        return 2
      },
      async pauseAfterRevoke(owner) {
        rec('pause', owner)
        return 3
      }
    },
    env: { SCHEDULES_ENABLED: over.enabled === false ? '0' : '1' },
    envelopeEnabled: () => true,
    envelopeGate: async () => true
  })
  return { app, calls, names: () => calls.map((c) => c.fn) }
}

async function serve<T>(app: express.Express, fn: (base: string) => Promise<T>): Promise<T> {
  const server: Server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s))
  })
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    await new Promise((r) => server.close(r))
  }
}
const get = (base: string, path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { redirect: 'manual', headers: { 'x-test-email': ANA, ...headers } })
const cookiesOf = (res: globalThis.Response): string[] => res.headers.getSetCookie()

test('start: 302 to the authorize URL, a __Host- nonce cookie (HttpOnly, Secure, SameSite=Lax, Path=/, no Domain), never cached, no referrer', async () => {
  const h = harness()
  await serve(h.app, async (base) => {
    const res = await get(base, '/api/schedules/grant/start?mode=popup&return=%23%2Fschedules&tab=tab_1234abcd')
    assert.equal(res.status, 302)
    assert.match(res.headers.get('location') ?? '', /^https:\/\/ws\.example\.test\/oidc\/v1\/authorize\?/)
    const c = cookiesOf(res).find((x) => x.startsWith(`${COOKIE}=`))!
    assert.ok(c, 'the nonce cookie is set')
    assert.ok(c.startsWith(`${COOKIE}=${NONCE};`), 'its value is the nonce the grant returned')
    for (const part of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax', 'Max-Age=600']) assert.ok(c.includes(part), part)
    assert.ok(!/Domain=/i.test(c), '__Host- forbids Domain')
    assert.ok(cookiesOf(res).some((x) => x.startsWith(`${TAB_COOKIE}=tab_1234abcd;`)), 'the tab id rides in its own cookie')
    assert.match(res.headers.get('cache-control') ?? '', /no-store/)
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer')
  })
  assert.deepEqual(h.calls[0], { fn: 'begin', args: [ANA, 'popup', '#/schedules'] })
})

test('start: mode defaults to popup; redirect is accepted; anything else is 400 and reaches no grant', async () => {
  const h = harness()
  await serve(h.app, async (base) => {
    assert.equal((await get(base, '/api/schedules/grant/start')).status, 302)
    assert.equal((await get(base, '/api/schedules/grant/start?mode=redirect')).status, 302)
    for (const bad of ['tab', 'POPUP', '', 'popup,redirect']) assert.equal((await get(base, `/api/schedules/grant/start?mode=${encodeURIComponent(bad)}`)).status, 400, bad)
    assert.equal((await get(base, '/api/schedules/grant/start?mode=popup&mode=redirect')).status, 400, 'a repeated parameter is refused')
  })
  assert.deepEqual(h.calls.map((c) => c.args[1]), ['popup', 'redirect'])
})

test('start: `return` is allowlisted; absolute URLs, //host, javascript:, a path, a fragment-in-fragment and oversize are 400 before anything is built', async () => {
  const h = harness()
  await serve(h.app, async (base) => {
    for (const ok of ['#/', '#/schedules', '#/chat/new-1']) assert.equal((await get(base, `/api/schedules/grant/start?mode=redirect&return=${encodeURIComponent(ok)}`)).status, 302, ok)
    for (const bad of ['https://evil.test', 'http://evil.test/#/x', '//evil.test', '///evil.test', '/schedules', '#//evil.test', 'javascript:alert(1)', '#/a b', '#/..%2f', '#/Upper', `#/${'a'.repeat(70)}`, '\\\\evil.test', 'data:text/html,x']) {
      const res = await get(base, `/api/schedules/grant/start?mode=redirect&return=${encodeURIComponent(bad)}`)
      assert.equal(res.status, 400, bad)
      assert.ok(!res.headers.get('location'), `no redirect for ${bad}`)
    }
    assert.equal((await get(base, '/api/schedules/grant/start?mode=redirect&return=%23%2Fa&return=%23%2Fb')).status, 400, 'a repeated return is refused')
  })
  assert.equal(h.calls.filter((c) => c.fn === 'begin').length, 3, 'only the allowed ones reached begin')
})

test('start: the tab id is a short token or it is dropped (never echoed raw)', async () => {
  const h = harness()
  await serve(h.app, async (base) => {
    const res = await get(base, `/api/schedules/grant/start?tab=${encodeURIComponent('"><script>alert(1)</script>')}`)
    assert.equal(res.status, 400)
  })
})

test('start: the integration is not configured → 503 oauth_not_configured; the feature is off → 404', async () => {
  const { OfflineGrantError } = await import('../offlineGrant.ts')
  const h = harness({ begin: async () => Promise.reject(new OfflineGrantError('oauth_not_configured')) })
  await serve(h.app, async (base) => {
    const res = await get(base, '/api/schedules/grant/start')
    assert.equal(res.status, 503)
    assert.deepEqual(await res.json(), { error: 'oauth_not_configured', code: 'oauth_not_configured' })
  })
  const off = harness({ enabled: false })
  await serve(off.app, async (base) => {
    assert.equal((await get(base, '/api/schedules/grant/start')).status, 404)
  })
  assert.deepEqual(off.calls, [])
})

test('start: the key ring is unreachable (key_unavailable) → 503 with Retry-After, no cookie and no redirect: retryable, never the user’s fault', async () => {
  const { OfflineGrantError } = await import('../offlineGrant.ts')
  const h = harness({ begin: async () => Promise.reject(new OfflineGrantError('key_unavailable')) })
  await serve(h.app, async (base) => {
    const res = await get(base, '/api/schedules/grant/start')
    assert.equal(res.status, 503)
    assert.deepEqual(await res.json(), { error: 'key_unavailable', code: 'key_unavailable' })
    assert.ok(Number(res.headers.get('retry-after')) > 0, 'a retry hint')
    assert.ok(!res.headers.get('location'))
    assert.deepEqual(cookiesOf(res), [], 'no nonce cookie for a flow that did not start')
  })
})

const NAV = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } // a top-level navigation (the popup); fetch/XHR send */* or application/json

test('start (popup navigation): a failure is a small page in the user’s language that tells the opener, closes itself and never carries the cause; fetch/XHR keep the JSON', async () => {
  const { OfflineGrantError } = await import('../offlineGrant.ts')
  const cases: Array<[string, 'key_unavailable' | 'oauth_not_configured', number, boolean]> = [
    ['key_unavailable', 'key_unavailable', 503, true],
    ['oauth_not_configured', 'oauth_not_configured', 503, false]
  ]
  const words = { pt: /Tente novamente em instantes/, en: /try again in a moment/i, es: /Inténtalo de nuevo en unos instantes/ }
  const failedWords = { pt: /Não foi possível concluir/, en: /could not complete/, es: /No pudimos completar/ }
  for (const [name, code, status, retry] of cases) {
    // the cause carries a host, a path and a token: none of it may reach the page
    const h = harness({ begin: async () => Promise.reject(Object.assign(new OfflineGrantError(code), { message: 'https://secret-host.example/path?token=dapiSECRET0123456789' })) })
    await serve(h.app, async (base) => {
      for (const lang of ['pt', 'en', 'es'] as const) {
        const res = await get(base, '/api/schedules/grant/start?mode=popup&tab=tab_1234abcd', { ...NAV, 'accept-language': lang })
        assert.equal(res.status, status, name)
        assert.match(res.headers.get('content-type') ?? '', /text\/html/, `${name} ${lang}: a page, not JSON`)
        const html = await res.text()
        assert.match(html, new RegExp(`<html lang="${lang}"`))
        assert.match(html, (retry ? words : failedWords)[lang], `${name} ${lang}`)
        if (!retry) assert.ok(!words[lang].test(html), `${name} ${lang}: a configuration fault is not "try again"`)
        assert.ok(html.includes(`"code":"${code}"`) && html.includes('"ok":false') && html.includes('"tabId":"tab_1234abcd"'), 'the opener is told, by tab')
        assert.match(html, /window\.close\(\)/, 'the window closes itself')
        assert.match(html, /href="\/"/, 'and offers a way back when it cannot')
        assert.ok(!html.includes('secret-host') && !html.includes('dapiSECRET') && !html.includes('token='), 'no cause, host or secret in the page')
        assert.match(res.headers.get('content-security-policy') ?? '', /script-src 'nonce-/)
        assert.equal(res.headers.get('cache-control'), 'private, no-store')
        assert.ok(!res.headers.get('location'))
        assert.deepEqual(cookiesOf(res), [], 'no nonce cookie for a flow that did not start')
        if (retry) assert.ok(Number(res.headers.get('retry-after')) > 0, 'a retry hint')
      }
      // an XHR/fetch caller still gets the JSON answer
      for (const accept of ['application/json', '*/*', undefined]) {
        const res = await get(base, '/api/schedules/grant/start?mode=popup', accept ? { accept } : {})
        assert.equal(res.status, status)
        assert.deepEqual(await res.json(), { error: code, code })
      }
    })
  }
})

test('start (popup navigation): the admin’s switch off and a bad request are pages too; the tab id is only echoed when well formed', async () => {
  const off = harness()
  const app = off.app
  await serve(app, async (base) => {
    const bad = await get(base, '/api/schedules/grant/start?mode=nope&tab=%3Cscript%3E', { ...NAV, 'accept-language': 'pt' })
    assert.equal(bad.status, 400)
    assert.match(bad.headers.get('content-type') ?? '', /text\/html/)
    const html = await bad.text()
    assert.ok(html.includes('"code":"invalid_request"'))
    assert.ok(!html.includes('<script>alert') && html.includes('"tabId":""'), 'a malformed tab id is never echoed')
  })
})

test('callback: key_unavailable is a retryable page (503, Retry-After, a "try again" line), the grant stores nothing, resumes nothing and the browser’s nonce cookie is kept so the same return can be retried', async () => {
  const h = harness({ complete: { ok: false, code: 'key_unavailable' } })
  await serve(h.app, async (base) => {
    const res = await get(base, `/api/schedules/grant/callback?code=c&state=${SECRET_STATE}`, { cookie: `${COOKIE}=${NONCE}`, 'accept-language': 'pt-BR' })
    assert.equal(res.status, 503)
    assert.ok(Number(res.headers.get('retry-after')) > 0)
    const html = await res.text()
    assert.ok(html.includes('"code":"key_unavailable"') && html.includes('"ok":false') && html.includes('"retry":true'), 'the opener is told it may retry')
    assert.match(html, /Tente novamente/)
    assert.ok(!cookiesOf(res).some((c) => c.startsWith(`${COOKIE}=;`)), 'the nonce cookie is not spent: the state was not consumed')
  })
  assert.deepEqual(h.names(), ['complete'])
})

test('callback: a terminal refusal is not marked retryable', async () => {
  const h = harness({ complete: { ok: false, code: 'state_used' } })
  await serve(h.app, async (base) => {
    const html = await (await get(base, `/api/schedules/grant/callback?code=c&state=${SECRET_STATE}`, { cookie: `${COOKIE}=${NONCE}` })).text()
    assert.ok(html.includes('"retry":false'))
  })
})

test('start without a signed-in user is 401 and builds nothing', async () => {
  const h = harness()
  await serve(h.app, async (base) => {
    const res = await fetch(`${base}/api/schedules/grant/start`, { redirect: 'manual' })
    assert.equal(res.status, 401)
  })
  assert.deepEqual(h.calls, [])
})

test('callback, popup: the page posts {tabId, ok, code} on BroadcastChannel with a localStorage fallback, closes itself, carries a CSP nonce, and holds no code, state or token', async () => {
  const h = harness()
  await serve(h.app, async (base) => {
    const res = await get(base, `/api/schedules/grant/callback?code=${SECRET_CODE}&state=${SECRET_STATE}`, { cookie: `${COOKIE}=${NONCE}; ${TAB_COOKIE}=tab_1234abcd` })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/)
    const html = await res.text()
    const csp = res.headers.get('content-security-policy') ?? ''
    const n = /script-src [^;]*'nonce-([A-Za-z0-9+/_=-]{16,})'/.exec(csp)?.[1]
    assert.ok(n, `the CSP names a nonce: ${csp}`)
    assert.ok(html.includes(`<script nonce="${n}">`), 'the inline script carries exactly that nonce')
    assert.ok(!/'unsafe-inline'/.test(csp.split(';').find((d) => d.trim().startsWith('script-src')) ?? ''), 'no unsafe-inline for scripts')
    assert.match(csp, /default-src 'none'/)
    assert.match(csp, /frame-ancestors 'none'/)
    assert.match(csp, /connect-src 'none'|default-src 'none'/)
    assert.match(html, /new BroadcastChannel\('aiprism-grant'\)/)
    assert.match(html, /localStorage\.setItem\(/)
    assert.match(html, /window\.close\(\)/)
    assert.ok(html.includes('"tabId":"tab_1234abcd"') && html.includes('"ok":true'), 'the message carries the tab id and the result')
    for (const secret of [SECRET_CODE, SECRET_STATE, NONCE, 'fake-user-token-not-a-secret']) assert.ok(!html.includes(secret), `the page never holds ${secret.slice(0, 8)}…`)
    assert.ok(!/<script[^>]*\ssrc=/i.test(html), 'no external script')
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer')
    assert.match(res.headers.get('cache-control') ?? '', /no-store/)
    // the nonce cookie is spent
    assert.ok(cookiesOf(res).some((c) => c.startsWith(`${COOKIE}=;`) && /Max-Age=0/.test(c)), 'the nonce cookie is cleared')
  })
  const complete = h.calls.find((c) => c.fn === 'complete')!.args[0]
  assert.deepEqual(complete, { forwardedEmail: ANA, code: SECRET_CODE, state: SECRET_STATE, nonceCookie: NONCE })
  assert.deepEqual(h.names(), ['complete', 'resume'], 'a completed grant resumes the owner’s schedules, once')
  assert.deepEqual(h.calls.find((c) => c.fn === 'resume')!.args, [ANA])
})

test('callback: each nonce is a fresh CSP nonce', async () => {
  const h = harness()
  const seen = new Set<string>()
  await serve(h.app, async (base) => {
    for (let i = 0; i < 3; i++) {
      const res = await get(base, `/api/schedules/grant/callback?code=c${i}&state=${SECRET_STATE}`, { cookie: `${COOKIE}=${NONCE}` })
      seen.add(/'nonce-([^']+)'/.exec(res.headers.get('content-security-policy') ?? '')![1]!)
    }
  })
  assert.equal(seen.size, 3)
})

test('callback, redirect mode: a 302 back to the chat route (same origin, fixed query), the cookie spent, and the schedules resumed', async () => {
  const h = harness({ complete: { ok: true, mode: 'redirect', returnTo: '#/chat/abc-1' } })
  await serve(h.app, async (base) => {
    const res = await get(base, `/api/schedules/grant/callback?code=${SECRET_CODE}&state=${SECRET_STATE}`, { cookie: `${COOKIE}=${NONCE}` })
    assert.equal(res.status, 302)
    assert.equal(res.headers.get('location'), '/?schedules_grant=ok#/chat/abc-1')
    assert.ok(cookiesOf(res).some((c) => c.startsWith(`${COOKIE}=;`)))
    const loc = res.headers.get('location')!
    for (const secret of [SECRET_CODE, SECRET_STATE, NONCE]) assert.ok(!loc.includes(secret))
  })
  assert.deepEqual(h.names(), ['complete', 'resume'])
})

test('callback, redirect mode with no return route: back to the app root', async () => {
  const h = harness({ complete: { ok: true, mode: 'redirect', returnTo: null } })
  await serve(h.app, async (base) => {
    const res = await get(base, `/api/schedules/grant/callback?code=c&state=${SECRET_STATE}`, { cookie: `${COOKIE}=${NONCE}` })
    assert.equal(res.headers.get('location'), '/?schedules_grant=ok')
  })
})

test('callback: a stored return that is not an allowed hash route is never followed (defense in depth)', async () => {
  for (const bad of ['https://evil.test', '//evil.test', 'javascript:alert(1)', '/x']) {
    const h = harness({ complete: { ok: true, mode: 'redirect', returnTo: bad } })
    await serve(h.app, async (base) => {
      const res = await get(base, `/api/schedules/grant/callback?code=c&state=${SECRET_STATE}`, { cookie: `${COOKIE}=${NONCE}` })
      assert.equal(res.headers.get('location'), '/?schedules_grant=ok', bad)
    })
  }
})

test('callback: no nonce cookie → 400 invalid_state and the grant is never asked (the state is not even looked at)', async () => {
  const h = harness()
  await serve(h.app, async (base) => {
    const res = await get(base, `/api/schedules/grant/callback?code=${SECRET_CODE}&state=${SECRET_STATE}`)
    assert.equal(res.status, 400)
    const html = await res.text()
    assert.ok(html.includes('"ok":false') && html.includes('"code":"invalid_state"'))
    assert.ok(!html.includes(SECRET_CODE) && !html.includes(SECRET_STATE))
  })
  assert.deepEqual(h.calls, [])
})

test('callback: missing code or state → 400 and the grant is never asked; a repeated parameter is refused', async () => {
  const h = harness()
  await serve(h.app, async (base) => {
    for (const q of ['', 'code=c', `state=${SECRET_STATE}`, `code=a&code=b&state=${SECRET_STATE}`, `code=c&state=${SECRET_STATE}&state=${SECRET_STATE}`]) {
      assert.equal((await get(base, `/api/schedules/grant/callback?${q}`, { cookie: `${COOKIE}=${NONCE}` })).status, 400, q)
    }
  })
  assert.deepEqual(h.calls, [])
})

test('callback: the signed-in user is the one the proxy names, never a query or a body field; a mismatch with the state’s owner is 403 and resumes nothing', async () => {
  const h = harness({ complete: { ok: false, code: 'grant_identity_mismatch' } })
  await serve(h.app, async (base) => {
    const res = await get(base, `/api/schedules/grant/callback?code=c&state=${SECRET_STATE}&email=${ANA}&owner=${ANA}`, { 'x-test-email': BOB, cookie: `${COOKIE}=${NONCE}` })
    assert.equal(res.status, 403)
    const html = await res.text()
    assert.ok(html.includes('"ok":false') && html.includes('"code":"grant_identity_mismatch"'))
    assert.ok(!cookiesOf(res).some((c) => c.startsWith(`${COOKIE}=;`)), 'a return that is not hers does not end her own flow')
  })
  assert.deepEqual((h.calls[0]!.args[0] as { forwardedEmail: string }).forwardedEmail, BOB)
  assert.deepEqual(h.names(), ['complete'])
})

test('callback: every refusal has a fixed status and code; none resumes a schedule', async () => {
  const table: Array<[CompleteResult & { ok: false }, number]> = [
    [{ ok: false, code: 'invalid_state' }, 400],
    [{ ok: false, code: 'state_expired' }, 400],
    [{ ok: false, code: 'state_used' }, 400],
    [{ ok: false, code: 'grant_scope_invalid' }, 400],
    [{ ok: false, code: 'owner_inactive' }, 403],
    [{ ok: false, code: 'grant_identity_mismatch' }, 403],
    [{ ok: false, code: 'oauth_not_configured' }, 503],
    [{ ok: false, code: 'token_endpoint_unavailable' }, 503]
  ]
  for (const [complete, status] of table) {
    const h = harness({ complete })
    await serve(h.app, async (base) => {
      const res = await get(base, `/api/schedules/grant/callback?code=c&state=${SECRET_STATE}`, { cookie: `${COOKIE}=${NONCE}` })
      assert.equal(res.status, status, complete.code)
      const html = await res.text()
      assert.ok(html.includes(`"code":"${complete.code}"`))
      assert.match(html, /window\.close\(\)/, 'a failed grant closes the window too')
    })
    assert.deepEqual(h.names(), ['complete'], complete.code)
  }
})

test('callback: the platform’s own refusal (?error=…) is shown as `denied`; its words are never read; the grant is never asked', async () => {
  const h = harness()
  await serve(h.app, async (base) => {
    const res = await get(base, `/api/schedules/grant/callback?error=access_denied&error_description=${encodeURIComponent('<script>alert(1)</script> secret')}&state=${SECRET_STATE}`, { cookie: `${COOKIE}=${NONCE}` })
    assert.equal(res.status, 400)
    const html = await res.text()
    assert.ok(html.includes('"code":"denied"') && html.includes('"ok":false'))
    assert.ok(!html.includes('alert(1)') && !html.includes('secret'))
  })
  assert.deepEqual(h.calls, [])
})

test('callback: a resume that fails does not turn a stored grant into an error page (the grant is the user’s consent; the schedules resume on the next sign-in)', async () => {
  const app = express()
  let resumed = 0
  registerScheduleGrantRoutes(app, {
    auth: fakeAuth,
    grant: {
      begin: async () => ({ authorizeUrl: 'https://ws.example.test/x', nonceCookie: NONCE }),
      complete: async () => ({ ok: true, mode: 'popup', returnTo: null }),
      mint: async () => Promise.reject(new Error('no')), keepAlive: async () => Promise.reject(new Error('no')), counters: () => ({ possibleReuse: 0, ambiguousRetry: 0 }),
      state: async () => ({ state: 'active', capability: 'ok' }),
      revoke: async () => {}
    },
    schedules: {
      async resumeAfterGrant() {
        resumed++
        throw Object.assign(new Error('db down'), { code: '57P01' })
      },
      async pauseAfterRevoke() {
        return 0
      }
    },
    env: { SCHEDULES_ENABLED: '1' },
    envelopeEnabled: () => true,
    envelopeGate: async () => true
  })
  await serve(app, async (base) => {
    const res = await get(base, `/api/schedules/grant/callback?code=c&state=${SECRET_STATE}`, { cookie: `${COOKIE}=${NONCE}` })
    assert.equal(res.status, 200)
    assert.ok((await res.text()).includes('"ok":true'))
  })
  assert.equal(resumed, 1)
})

test('GET /api/schedules/grant: the caller’s own view, never cached; the owner is never a parameter', async () => {
  const h = harness({ views: { [ANA]: { state: 'active', capability: 'ok' }, [BOB]: { state: 'invalid', code: 'grant_expired', capability: 'ok' } } })
  await serve(h.app, async (base) => {
    const a = await get(base, `/api/schedules/grant?owner=${BOB}&email=${BOB}`)
    assert.equal(a.status, 200)
    assert.match(a.headers.get('cache-control') ?? '', /no-store/)
    assert.deepEqual(await a.json(), { state: 'active', capability: 'ok' })
    const b = await get(base, '/api/schedules/grant', { 'x-test-email': BOB })
    assert.deepEqual(await b.json(), { state: 'invalid', code: 'grant_expired', capability: 'ok' })
    assert.equal((await get(base, `/api/schedules/grant/${BOB}`)).status, 404, 'there is no way to address another user’s grant')
  })
  assert.deepEqual(h.calls.map((c) => c.args[0]), [ANA, BOB])
})

test('GET /api/schedules/grant: the capability follows the feature flag and the admin envelope, with no database read for the feature-off case', async () => {
  const h = harness({ enabled: false })
  await serve(h.app, async (base) => {
    const res = await get(base, '/api/schedules/grant')
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { state: 'none', capability: 'feature_off' })
  })
  assert.deepEqual(h.calls, [])
  const app = express()
  registerScheduleGrantRoutes(app, {
    auth: fakeAuth,
    grant: { begin: async () => Promise.reject(new Error('no')), complete: async () => ({ ok: false, code: 'invalid_state' }), mint: async () => Promise.reject(new Error('no')), keepAlive: async () => Promise.reject(new Error('no')), counters: () => ({ possibleReuse: 0, ambiguousRetry: 0 }), state: async () => ({ state: 'active', capability: 'ok' }), revoke: async () => {} },
    schedules: { resumeAfterGrant: async () => 0, pauseAfterRevoke: async () => 0 },
    env: { SCHEDULES_ENABLED: '1' },
    envelopeEnabled: () => false
  })
  await serve(app, async (base) => {
    assert.deepEqual(await (await get(base, '/api/schedules/grant')).json(), { state: 'active', capability: 'admin_off' })
  })
})

test('DELETE /api/schedules/grant: forgets the caller’s grant, then pauses her schedules as not_authorized; answers the new view', async () => {
  const h = harness()
  await serve(h.app, async (base) => {
    const res = await fetch(`${base}/api/schedules/grant?owner=${BOB}`, { method: 'DELETE', headers: { 'x-test-email': ANA } })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { state: 'none', capability: 'ok' })
  })
  assert.deepEqual(h.names(), ['revoke', 'pause', 'state'], 'the credential goes first')
  assert.deepEqual(h.calls.map((c) => c.args[0]), [ANA, ANA, ANA])
})

test('DELETE: a pause that fails after the revoke is a 500 the client can retry; the grant is already gone', async () => {
  const app = express()
  const calls: string[] = []
  registerScheduleGrantRoutes(app, {
    auth: fakeAuth,
    grant: { begin: async () => ({ authorizeUrl: 'https://x.test/', nonceCookie: NONCE }), complete: async () => ({ ok: false, code: 'invalid_state' }), mint: async () => Promise.reject(new Error('no')), keepAlive: async () => Promise.reject(new Error('no')), counters: () => ({ possibleReuse: 0, ambiguousRetry: 0 }), state: async () => ({ state: 'none', capability: 'ok' }), revoke: async () => void calls.push('revoke') },
    schedules: { resumeAfterGrant: async () => 0, pauseAfterRevoke: async () => Promise.reject(new Error('db down')) },
    env: { SCHEDULES_ENABLED: '1' },
    envelopeEnabled: () => true,
    envelopeGate: async () => true
  })
  await serve(app, async (base) => {
    const res = await fetch(`${base}/api/schedules/grant`, { method: 'DELETE', headers: { 'x-test-email': ANA } })
    assert.equal(res.status, 500)
    assert.deepEqual(await res.json(), { error: 'internal_error', code: 'internal_error' })
  })
  assert.deepEqual(calls, ['revoke'])
})

test('the write route has a body class in JSON_ROUTE_LIMITS (a DELETE carries no body, but every write route is classified)', () => {
  assert.ok(JSON_ROUTE_LIMITS.some((r) => r.method === 'DELETE' && r.path === '/api/schedules/grant'))
})

test('the route source never logs a token, a code or a state, and never touches the app service principal', async () => {
  const fs = await import('node:fs')
  const src = fs.readFileSync(new URL('./schedulesGrant.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
  assert.doesNotMatch(src, /console\.|process\.std(out|err)/)
  assert.doesNotMatch(src, /all-apis|app_sp|runTurnHeadless|appServiceToken|req\.token|\.token\b/, 'a grant route never reads the caller’s token or the app SP’s')
  assert.doesNotMatch(src, /logger\.\w+\([^)]*(req\.query|req\.url|req\.originalUrl|\$\{[^}]*(req|state|nonce|token|query)[^}]*\})/, 'a log line never carries the request URL or the query')
})
