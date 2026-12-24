// fb-sidebar: which requests are sidebar mutations, and that the response hook publishes once per 2xx and never for a failure. node --test server/middleware/sidebarEvents.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { installSidebarEvents, sidebarScopeOf } from './sidebarEvents.ts'

test('the table: pins, chat rename/delete, project create/rename/delete and chat moves; reads and other writes are not sidebar events', () => {
  assert.equal(sidebarScopeOf('PUT', '/api/pins/chat/5'), 'pins')
  assert.equal(sidebarScopeOf('DELETE', '/api/pins/project/5'), 'pins')
  assert.equal(sidebarScopeOf('PATCH', '/api/sessions/5'), 'sessions')
  assert.equal(sidebarScopeOf('DELETE', '/api/sessions/5'), 'sessions')
  assert.equal(sidebarScopeOf('POST', '/api/projects'), 'projects')
  assert.equal(sidebarScopeOf('PATCH', '/api/projects/3'), 'projects')
  assert.equal(sidebarScopeOf('DELETE', '/api/projects/3'), 'projects')
  assert.equal(sidebarScopeOf('POST', '/api/projects/3/sessions'), 'projects')
  assert.equal(sidebarScopeOf('DELETE', '/api/projects/3/sessions/9'), 'projects')
  assert.equal(sidebarScopeOf('GET', '/api/pins'), null)
  assert.equal(sidebarScopeOf('POST', '/api/sessions/5/compact'), null)
  assert.equal(sidebarScopeOf('POST', '/api/projects/3/files'), null)
})

test('the hook publishes once after a 2xx, with the caller, and not after a failure or without an identity', async () => {
  const seen: string[] = []
  const app = express()
  app.use((req, _res, next) => {
    if (req.headers['x-who']) Object.assign(req, { email: String(req.headers['x-who']), token: 't' })
    next()
  })
  installSidebarEvents(app, async (email, _t, scope) => void seen.push(`${email}:${scope}`))
  app.put('/api/pins/:k/:r', (_q, r) => void r.json({ ok: true }))
  app.delete('/api/sessions/:id', (_q, r) => void r.status(404).json({ error: 'nf' }))
  const srv = app.listen(0)
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
  try {
    await fetch(`${base}/api/pins/chat/1`, { method: 'PUT', headers: { 'x-who': 'a@x' } })
    await fetch(`${base}/api/sessions/1`, { method: 'DELETE', headers: { 'x-who': 'a@x' } })
    await fetch(`${base}/api/pins/chat/2`, { method: 'PUT' })
    await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual(seen, ['a@x:pins'])
  } finally {
    srv.close()
  }
})
