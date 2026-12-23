import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { authed } from '../../../routes/authed.ts'
import registerScheduleGrantRoutes from './schedulesGrant.ts'



describe("schedulesGrant.callback-off.qa", () => {
  const EMAIL = 'callback-off@example.test'
  const COOKIE = '__Host-aip_schedules_grant=nonce_ABCDEFGHIJKLMNOP'

  test('a callback received while the admin envelope is OFF does not complete a user grant', async () => {
    let completeCalls = 0
    const app = express()
    const auth = (req, _res, next) => {
      authed(req).email = EMAIL
      authed(req).token = 'fake-user-token'
      next()
    }
    registerScheduleGrantRoutes(app, {
      auth,
      grant: {
        begin: async () => ({ authorizeUrl: 'https://oidc.example.test/authorize', nonceCookie: 'nonce_ABCDEFGHIJKLMNOP' }),
        complete: async () => {
          completeCalls++
          return { ok: true, mode: 'popup', returnTo: null }
        },
        mint: async () => ({ ok: false, code: 'not_authorized', transient: false }),
        keepAlive: async () => ({ ok: true, minted: false }),
        counters: () => ({ possibleReuse: 0, ambiguousRetry: 0 }),
        state: async () => ({ state: 'none', capability: 'admin_off' }),
        revoke: async () => {},
      },
      schedules: { resumeAfterGrant: async () => 0, pauseAfterRevoke: async () => 0 },
      env: { SCHEDULES_ENABLED: '1' },
      envelopeEnabled: () => false,
    })

    const server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
    })
    try {
      const address = server.address()
      const response = await fetch(`http://127.0.0.1:${address.port}/api/schedules/grant/callback?code=authcode-0123456789abcdef-not-a-real-code&state=sealedstate_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`, {
        headers: { cookie: COOKIE },
        redirect: 'manual',
      })
      assert.equal(completeCalls, 0, 'OFF must not exchange an authorization code or present the returned access token to SCIM')
      assert.notEqual(response.status, 200)
    } finally {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })

  test('the start route while the admin envelope is OFF answers the fixed code admin_off (403) and begins nothing', async () => {
    let beginCalls = 0
    const app = express()
    const auth = (req, _res, next) => {
      authed(req).email = EMAIL
      authed(req).token = 'fake-user-token'
      next()
    }
    registerScheduleGrantRoutes(app, {
      auth,
      grant: {
        begin: async () => (beginCalls++, { authorizeUrl: 'https://oidc.example.test/authorize', nonceCookie: 'nonce_ABCDEFGHIJKLMNOP' }),
        complete: async () => ({ ok: true, mode: 'popup', returnTo: null }),
        mint: async () => ({ ok: false, code: 'not_authorized', transient: false }),
        keepAlive: async () => ({ ok: true, minted: false }),
        counters: () => ({ possibleReuse: 0, ambiguousRetry: 0 }),
        state: async () => ({ state: 'none', capability: 'admin_off' }),
        revoke: async () => {},
      },
      schedules: { resumeAfterGrant: async () => 0, pauseAfterRevoke: async () => 0 },
      env: { SCHEDULES_ENABLED: '1' },
      envelopeEnabled: () => false,
    })
    const server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
    })
    try {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api/schedules/grant/start?mode=popup`, { redirect: 'manual' })
      assert.equal(r.status, 403)
      assert.equal((await r.json()).code, 'admin_off')
      assert.equal(beginCalls, 0)
    } finally {
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    }
  })

  test('a stale local ON cache cannot start authorization after the persisted envelope turns OFF', async () => {
    let beginCalls = 0
    const app = express()
    const auth = (req, _res, next) => {
      authed(req).email = EMAIL
      authed(req).token = 'fake-user-token'
      next()
    }
    registerScheduleGrantRoutes(app, {
      auth,
      grant: {
        begin: async () => (beginCalls++, { authorizeUrl: 'https://oidc.example.test/authorize', nonceCookie: 'nonce_ABCDEFGHIJKLMNOP' }),
        complete: async () => ({ ok: true, mode: 'popup', returnTo: null }),
        mint: async () => ({ ok: false, code: 'not_authorized', transient: false }),
        keepAlive: async () => ({ ok: true, minted: false }),
        counters: () => ({ possibleReuse: 0, ambiguousRetry: 0 }),
        state: async () => ({ state: 'none', capability: 'admin_off' }),
        revoke: async () => {},
      },
      schedules: { resumeAfterGrant: async () => 0, pauseAfterRevoke: async () => 0 },
      env: { SCHEDULES_ENABLED: '1' },
      envelopeEnabled: () => true, // this replica's cache still says ON
      envelopeGate: async () => false, // the database says OFF (another replica committed it)
    })
    const server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
    })
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/schedules/grant/start?mode=popup`, { redirect: 'manual' })
      assert.equal(response.status, 403)
      assert.equal((await response.json()).code, 'admin_off')
      assert.equal(beginCalls, 0)
    } finally {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })

  for (const [name, gate, status] of [
    ['an unreadable persisted envelope is OFF for the start route', async () => { throw new Error('db down') }, 403],
    ['a persisted ON envelope lets the start route begin', async () => true, 302],
  ]) {
    test(name, async () => {
      let beginCalls = 0
      const app = express()
      registerScheduleGrantRoutes(app, {
        auth: (req, _res, next) => {
          authed(req).email = EMAIL
          authed(req).token = 'fake-user-token'
          next()
        },
        grant: {
          begin: async () => (beginCalls++, { authorizeUrl: 'https://oidc.example.test/authorize', nonceCookie: 'nonce_ABCDEFGHIJKLMNOP' }),
          complete: async () => ({ ok: true, mode: 'popup', returnTo: null }),
          mint: async () => ({ ok: false, code: 'not_authorized', transient: false }),
          keepAlive: async () => ({ ok: true, minted: false }),
          counters: () => ({ possibleReuse: 0, ambiguousRetry: 0 }),
          state: async () => ({ state: 'none', capability: 'ok' }),
          revoke: async () => {},
        },
        schedules: { resumeAfterGrant: async () => 0, pauseAfterRevoke: async () => 0 },
        env: { SCHEDULES_ENABLED: '1' },
        envelopeEnabled: () => true,
        envelopeGate: gate,
      })
      const server = await new Promise((resolve) => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
      })
      try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/schedules/grant/start?mode=popup`, { redirect: 'manual' })
        assert.equal(response.status, status)
        assert.equal(beginCalls, status === 302 ? 1 : 0)
      } finally {
        await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
      }
    })
  }
})
