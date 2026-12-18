// agents-t4: the bell. Each user reads and marks only her own notifications (the data layer runs under her identity; the policies are in
// server/agentSharing.rls.test.ts), and a notification of someone else is the same 404 as one that does not exist.
//
//   node --test server/routes/notifications.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from './authed.ts'

import registerNotificationRoutes from './notifications.ts'

function start() {
  const rows = [
    { id: 1, owner: 'ana@example.com', kind: 'agent.share.approved', payload: { agentId: 3 }, createdAt: 10, readAt: null as number | null },
    { id: 2, owner: 'ana@example.com', kind: 'agent.share.rejected', payload: { agentId: 3, reason: 'no' }, createdAt: 11, readAt: 12 as number | null },
    { id: 3, owner: 'bob@example.com', kind: 'agent.share.revoked', payload: {}, createdAt: 13, readAt: null as number | null },
  ]
  const store = {
    async list(who: { email: string }, o: { unreadOnly: boolean }) {
      return rows.filter((r) => r.owner === who.email && (!o.unreadOnly || r.readAt === null)).map(({ owner: _o, ...r }) => r)
    },
    async markRead(who: { email: string }, id: number) {
      const r = rows.find((x) => x.id === id && x.owner === who.email)
      if (!r) return false
      r.readAt ??= 99
      return true
    },
  }
  const app = express()
  app.use(express.json())
  registerNotificationRoutes(app, {
    auth: (req: Request, res: Response, next: NextFunction) => {
      const email = req.headers['x-test-email'] as string
      if (!email) return res.status(401).json({ error: 'no identity' })
      authed(req).email = email
      authed(req).token = 'obo'
      next()
    },
    ensureReady: async () => {},
    store,
  } as never)
  return new Promise<{ call: (who: string | null, m: string, p: string) => Promise<{ status: number; json: any }>; rows: typeof rows; close: () => Promise<void> }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      resolve({
        rows,
        close: () => new Promise<void>((r) => server.close(() => r())),
        call: async (who, m, p) => {
          const res = await fetch(base + p, { method: m, headers: who ? { 'x-test-email': who } : {} })
          return { status: res.status, json: await res.json().catch(() => null) }
        },
      })
    })
  })
}

test('the list is the caller own, newest first as the store returns it; ?unread=1 keeps the unread ones', async () => {
  const h = await start()
  try {
    assert.equal((await h.call(null, 'GET', '/api/notifications')).status, 401)
    const all = await h.call('ana@example.com', 'GET', '/api/notifications')
    assert.deepEqual(all.json.notifications.map((n: { id: number }) => n.id), [1, 2])
    assert.deepEqual(Object.keys(all.json.notifications[0]).sort(), ['createdAt', 'id', 'kind', 'payload', 'readAt'])
    const unread = await h.call('ana@example.com', 'GET', '/api/notifications?unread=1')
    assert.deepEqual(unread.json.notifications.map((n: { id: number }) => n.id), [1])
    assert.deepEqual((await h.call('carol@example.com', 'GET', '/api/notifications')).json.notifications, [])
  } finally {
    await h.close()
  }
})

test("marking read: her own is 204; someone else's and a missing id are the same 404; a malformed id is 400", async () => {
  const h = await start()
  try {
    assert.equal((await h.call('ana@example.com', 'POST', '/api/notifications/1/read')).status, 204)
    assert.notEqual(h.rows[0]!.readAt, null)
    const theirs = await h.call('ana@example.com', 'POST', '/api/notifications/3/read')
    const missing = await h.call('ana@example.com', 'POST', '/api/notifications/77/read')
    assert.equal(theirs.status, 404)
    assert.deepEqual(theirs.json, missing.json)
    assert.equal(h.rows[2]!.readAt, null, "bob's notification stayed unread")
    assert.equal((await h.call('ana@example.com', 'POST', '/api/notifications/abc/read')).json.code, 'invalid_id')
  } finally {
    await h.close()
  }
})
