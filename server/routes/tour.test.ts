// GET/PUT /api/tour (v2-scope w1-tour, AC2): the caller's own first-visit tour state, server side so a second browser does not
// replay it. Identity and the store are fakes that follow the TourStore contract of server/db/tour.ts; the RLS (owner only) is
// proven by server/rls.test.js and server/tour.db.test.ts.
//
//   node --test server/routes/tour.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'

import { authed } from './authed.ts'
import registerTourRoutes from './tour.ts'
import { DEFAULT_TOUR, type TourState, type TourStore } from '../db/tour.ts'
import { JSON_ROUTE_LIMITS } from '../middleware/security.ts'

function fakeAuth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'fake-token-not-a-secret'
  next()
}

async function serve(opts: { failWrites?: boolean } = {}) {
  const rows = new Map<string, TourState>()
  const seqAt = new Map<string, number>()
  const seqs: Array<number | undefined> = []
  const store: TourStore = {
    async read(email) {
      return rows.get(String(email)) ?? { ...DEFAULT_TOUR }
    },
    async write(email, _token, state, seq) {
      if (opts.failWrites) throw new Error('db down')
      seqs.push(seq)
      // the contract: a write older than the stored one (lower seq) changes nothing and answers with what is stored
      const at = seqAt.get(String(email)) ?? -1
      if (seq !== undefined && seq < at) return rows.get(String(email)) ?? { ...DEFAULT_TOUR }
      if (seq !== undefined) seqAt.set(String(email), seq)
      rows.set(String(email), { ...state })
      return { ...state }
    },
  }
  const app = express()
  app.use(express.json())
  registerTourRoutes(app, { auth: fakeAuth, store })
  const server = app.listen(0)
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = (method: string, email: string | null, body?: unknown) =>
    fetch(`${base}/api/tour`, {
      method,
      headers: { 'content-type': 'application/json', ...(email ? { 'x-test-email': email } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  return { call, rows, seqs, close: () => new Promise((r) => server.close(r)) }
}

test('a user who never touched the tour reads not_started at step 0', async () => {
  const s = await serve()
  const r = await s.call('GET', 'ana@example.com')
  assert.equal(r.status, 200)
  assert.deepEqual(await r.json(), { status: 'not_started', step: 0 })
  await s.close()
})

test('PUT stores skipped / completed with the step, and GET reads it back', async () => {
  const s = await serve()
  assert.deepEqual(await (await s.call('PUT', 'ana@example.com', { status: 'skipped', step: 2 })).json(), { status: 'skipped', step: 2 })
  assert.deepEqual(await (await s.call('GET', 'ana@example.com')).json(), { status: 'skipped', step: 2 })
  assert.deepEqual(await (await s.call('PUT', 'ana@example.com', { status: 'completed', step: 6 })).json(), { status: 'completed', step: 6 })
  // the redo from Settings resets it
  assert.deepEqual(await (await s.call('PUT', 'ana@example.com', { status: 'not_started' })).json(), { status: 'not_started', step: 0 })
  await s.close()
})

test('state is per user: one user finishing never changes another', async () => {
  const s = await serve()
  await s.call('PUT', 'ana@example.com', { status: 'completed', step: 6 })
  assert.deepEqual(await (await s.call('GET', 'bia@example.com')).json(), { status: 'not_started', step: 0 })
  assert.equal(s.rows.has('bia@example.com'), false)
  await s.close()
})

test('PUT rejects an unknown status, a bad step and a body that is not an object (400, nothing stored)', async () => {
  const s = await serve()
  for (const body of [{ status: 'in_progress' }, { status: 7 }, {}, { status: 'skipped', step: -1 }, { status: 'skipped', step: 1.5 }, { status: 'skipped', step: 99 }, { status: 'skipped', step: '2' }, []]) {
    const r = await s.call('PUT', 'ana@example.com', body)
    assert.equal(r.status, 400, JSON.stringify(body))
    assert.equal((await r.json()).error, 'invalid_tour')
  }
  assert.equal(s.rows.size, 0)
  await s.close()
})

test('no identity is 401, a failing store is a 500 without detail', async () => {
  const s = await serve({ failWrites: true })
  assert.equal((await s.call('GET', null)).status, 401)
  assert.equal((await s.call('PUT', null, { status: 'skipped' })).status, 401)
  const r = await s.call('PUT', 'ana@example.com', { status: 'skipped' })
  assert.equal(r.status, 500)
  assert.deepEqual(await r.json(), { error: 'internal_error' })
  await s.close()
})

test('PUT /api/tour has a body-limit class (the default 1 mb)', () => {
  assert.ok(JSON_ROUTE_LIMITS.some((r) => r.method === 'PUT' && r.path === '/api/tour' && r.class === 'default'))
})

test('PUT takes an optional seq (a non-negative safe integer) and hands it to the store; a stale one answers with the stored state', async () => {
  const s = await serve()
  await s.call('PUT', 'ana@example.com', { status: 'not_started', seq: 10 })
  assert.deepEqual(await (await s.call('PUT', 'ana@example.com', { status: 'skipped', step: 2, seq: 20 })).json(), { status: 'skipped', step: 2 })
  // the late Redo (seq 15) must not undo the later Skip (seq 20)
  assert.deepEqual(await (await s.call('PUT', 'ana@example.com', { status: 'not_started', seq: 15 })).json(), { status: 'skipped', step: 2 })
  assert.deepEqual(await (await s.call('GET', 'ana@example.com')).json(), { status: 'skipped', step: 2 })
  assert.deepEqual(s.seqs, [10, 20, 15])
  await s.call('PUT', 'ana@example.com', { status: 'skipped' })
  assert.equal(s.seqs.at(-1), undefined) // no seq: the store treats it as "now"
  await s.close()
})

test('PUT rejects a seq that is not a non-negative safe integer (400, nothing stored)', async () => {
  const s = await serve()
  for (const seq of [-1, 1.5, '3', null, 2 ** 60, true]) {
    const r = await s.call('PUT', 'ana@example.com', { status: 'skipped', seq })
    assert.equal(r.status, 400, String(seq))
  }
  assert.equal(s.rows.size, 0)
  await s.close()
})
