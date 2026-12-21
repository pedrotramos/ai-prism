import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import registerArtifactVersionRoutes from '../domains/artifacts/routes/artifactVersions.ts'

async function withApp(fn: (url: string, calls: unknown[][]) => Promise<void>) {
  const calls: unknown[][] = []
  const app = express()
  app.use(express.json())
  const write = async (...args: unknown[]) => (calls.push(args), { ok: true as const, versionNo: 2, revision: 10, created: true })
  registerArtifactVersionRoutes(app, {
    auth: (req: Request, _res: Response, next: NextFunction) => (Object.assign(req, { email: 'qa@example.com', token: 'qa-token' }), next()),
    ensureReady: async () => {},
    sealDraft: write,
    restoreVersion: write,
  })
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()))
  }
}

for (const [name, path] of [['save', 'versions'], ['restore', 'versions/1/restore']]) {
  test(`${name}: a weak If-Match cannot satisfy the version write precondition`, async () => {
    await withApp(async (url, calls) => {
      const r = await fetch(`${url}/api/artifacts/deck/7/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'if-match': 'W/"9"' }, body: JSON.stringify({ baseRevision: 9 }),
      })
      assert.equal(r.status, 400)
      assert.equal((await r.json()).code, 'deck_revision_invalid')
      assert.equal(calls.length, 0)
    })
  })
}

test('a valid If-Match header wins when a conflicting body revision is also present', async () => {
  await withApp(async (url, calls) => {
    const r = await fetch(`${url}/api/artifacts/deck/7/versions`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'if-match': '7' }, body: JSON.stringify({ baseRevision: 9 }),
    })
    assert.equal(r.status, 200)
    assert.equal(calls[0]?.[4], 7)
  })
})
