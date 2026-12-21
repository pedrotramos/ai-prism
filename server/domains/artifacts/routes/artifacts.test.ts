// GET /api/artifacts and DELETE /api/artifacts/:kind/:id: the HTTP surface, with the db layer faked.
// ui-polish-r3 SH3 (design P3). The SQL itself is proven in server/isolation.artifacts.test.js.
//
//   node --test server/domains/artifacts/routes/artifacts.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import registerArtifactRoutes from './artifacts.ts'

const auth = (req: Request, _res: Response, next: NextFunction) => (Object.assign(req, { email: 'a@example.com', token: 'tok' }), next())

type Calls = { list: unknown[][]; remove: unknown[][]; files: unknown[][] }
async function withApp(deps: Record<string, unknown>, fn: (url: string, calls: Calls) => Promise<void>) {
  const calls: Calls = { list: [], remove: [], files: [] }
  const app = express()
  registerArtifactRoutes(app, {
    auth,
    ensureReady: async () => {},
    getTemplate: async () => null,
    listArtifacts: async (...a: unknown[]) => (calls.list.push(a), { items: [], nextCursor: null }),
    deleteArtifact: async (...a: unknown[]) => (calls.remove.push(a), { status: 'deleted' }),
    deleteImageFiles: async (...a: unknown[]) => (calls.files.push(a), { total: 1, failed: 0 }),
    ...deps,
  } as never)
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
  }
}

const ITEM = { kind: 'deck', id: '7', title: 'Q3', updatedAt: '2026-11-30T12:00:00.000Z', updatedBy: null, sessionId: '3', projectId: null, share: null, readOnly: false, owner: 'a@example.com' }

test('GET lists the caller\'s artifacts: the parsed query goes down, the page comes back as is', async () => {
  await withApp({ listArtifacts: async (...a: unknown[]) => (void a, { items: [ITEM], nextCursor: 'abc' }) }, async (url) => {
    const r = await fetch(`${url}/api/artifacts?kind=deck&scope=projects&limit=5&q=Q3`)
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { items: [ITEM], nextCursor: 'abc' })
  })
  await withApp({}, async (url, calls) => {
    await fetch(`${url}/api/artifacts?kind=deck&scope=projects&limit=5&q=Q3`)
    const [email, token, q] = calls.list[0] as [string, string, Record<string, unknown>]
    assert.deepEqual([email, token], ['a@example.com', 'tok'])
    assert.deepEqual({ kind: q.kind, scope: q.scope, limit: q.limit, q: q.q }, { kind: 'deck', scope: 'projects', limit: 5, q: 'Q3' })
  })
})

test('GET answers 400 with the code of the bad parameter, and never reaches the database', async () => {
  await withApp({}, async (url, calls) => {
    for (const [qs, error] of [['kind=pdf', 'invalid_kind'], ['scope=everyone', 'invalid_scope'], ['scope=shared_with_everyone', 'invalid_scope'], ['limit=0', 'invalid_limit'], ['cursor=zzz', 'invalid_cursor'], ['projectId=1', 'invalid_project_id'], ['scope=projects&projectId=x', 'invalid_project_id']] as const) {
      const r = await fetch(`${url}/api/artifacts?${qs}`)
      assert.equal(r.status, 400, qs)
      assert.deepEqual(await r.json(), { error }, qs)
    }
    assert.equal(calls.list.length, 0)
  })
})

test('GET: a database failure is a 500 internal_error with no detail', async () => {
  await withApp({ listArtifacts: async () => { throw new Error('connection to 10.1.2.3 refused') } }, async (url) => {
    const r = await fetch(`${url}/api/artifacts`)
    assert.equal(r.status, 500)
    assert.deepEqual(await r.json(), { error: 'internal_error' })
  })
})

test('DELETE: 204 with no body when the owner deletes', async () => {
  await withApp({}, async (url, calls) => {
    const r = await fetch(`${url}/api/artifacts/deck/7`, { method: 'DELETE' })
    assert.equal(r.status, 204)
    assert.equal(await r.text(), '')
    assert.deepEqual(calls.remove[0], ['a@example.com', 'tok', 'deck', '7'])
    assert.equal(calls.files.length, 0, 'a deck has no Volume file')
  })
})

test('DELETE of an image removes its Volume file after the row, with the caller\'s token', async () => {
  await withApp({ deleteArtifact: async () => ({ status: 'deleted', imagePath: '/Volumes/c/s/v/img.png' }) }, async (url, calls) => {
    const r = await fetch(`${url}/api/artifacts/image/9`, { method: 'DELETE' })
    assert.equal(r.status, 204)
    assert.deepEqual(calls.files[0], ['tok', ['/Volumes/c/s/v/img.png']])
  })
})

test('DELETE: a Volume cleanup that fails never fails the request (the row is already gone)', async () => {
  await withApp({ deleteArtifact: async () => ({ status: 'deleted', imagePath: '/v/x' }), deleteImageFiles: async () => ({ total: 1, failed: 1 }) }, async (url) => {
    assert.equal((await fetch(`${url}/api/artifacts/image/9`, { method: 'DELETE' })).status, 204)
  })
})

test('DELETE: 404 for a missing or unreadable artifact, 403 not_owner for one the caller can read but did not create the chat of', async () => {
  await withApp({ deleteArtifact: async () => ({ status: 'not_found' }) }, async (url) => {
    const r = await fetch(`${url}/api/artifacts/deck/7`, { method: 'DELETE' })
    assert.equal(r.status, 404)
    assert.deepEqual(await r.json(), { error: 'artifact_not_found' })
  })
  await withApp({ deleteArtifact: async () => ({ status: 'not_owner' }) }, async (url) => {
    const r = await fetch(`${url}/api/artifacts/deck/7`, { method: 'DELETE' })
    assert.equal(r.status, 403)
    assert.deepEqual(await r.json(), { error: 'not_owner' })
  })
})

test('DELETE: a bad kind or id is 400 before the database; ids are digits only', async () => {
  await withApp({}, async (url, calls) => {
    for (const p of ['pdf/7', 'deck/abc', 'deck/1;drop', 'deck/' + '9'.repeat(30)]) {
      const r = await fetch(`${url}/api/artifacts/${p}`, { method: 'DELETE' })
      assert.equal(r.status, 400, p)
      assert.equal((await r.json()).error, p.startsWith('pdf') ? 'invalid_kind' : 'invalid_id', p)
    }
    assert.equal(calls.remove.length, 0)
  })
})

test('DELETE: a database failure is a 500 internal_error and cleans no file', async () => {
  await withApp({ deleteArtifact: async () => { throw new Error('boom') } }, async (url, calls) => {
    const r = await fetch(`${url}/api/artifacts/image/9`, { method: 'DELETE' })
    assert.equal(r.status, 500)
    assert.deepEqual(await r.json(), { error: 'internal_error' })
    assert.equal(calls.files.length, 0)
  })
})

test('GET /api/artifacts hands the caller\'s design-system key to the listing (it goes into every thumbnail URL)', async () => {
  const tpl = { id: 3, primaryColor: '#123456' }
  await withApp({ getTemplate: async () => tpl }, async (url, calls) => {
    assert.equal((await fetch(`${url}/api/artifacts?scope=mine`)).status, 200)
    const opts = calls.list[0]?.[3] as { templateKey?: string }
    const { deckTemplateKey } = await import('../../../../shared/deckTokenStyle.ts')
    assert.equal(opts.templateKey, deckTemplateKey(tpl))
  })
  await withApp({ getTemplate: async () => { throw new Error('db down') } }, async (url, calls) => {
    assert.equal((await fetch(`${url}/api/artifacts?scope=mine`)).status, 200, 'a template that cannot be read draws with the defaults')
    assert.equal((calls.list[0]?.[3] as { templateKey?: string }).templateKey, '0')
  })
})
