import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from '../../../routes/authed.ts'
import registerAdminScheduleRoutes from './adminSchedules.ts'
import registerScheduleGrantRoutes from './schedulesGrant.ts'
import { createOfflineGrant } from '../offlineGrant.ts'
import { buildTokenKeyRing } from '../../../tokenKeys.ts'

const ADMIN = 'admin@example.com'
const USER = 'user@example.com'
const ENV = {
  SCHEDULES_ENABLED: '1',
  DATABRICKS_HOST: 'https://dbc-1.cloud.databricks.com',
  DATABRICKS_APP_URL: 'https://app.example.com',
  OAUTH_CONNECTION_CLIENT_ID: 'cid-1',
  SCHEDULES_KEY_STORE: 'uc',
}

function auth(req: Request, res: Response, next: NextFunction) {
  const email = req.headers['x-test-email'] as string | undefined
  if (!email) return res.status(401).json({ error: 'no identity' })
  authed(req).email = email
  authed(req).token = 'test-token'
  next()
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (authed(req).email !== ADMIN) return res.status(403).json({ error: 'admin_required' })
  authed(req).isAdmin = true
  next()
}

test('slow shared ring: readiness agrees with a successful grant start after the shared probe completes', async () => {
  const validRing = buildTokenKeyRing([{ id: 'k1', key: Buffer.alloc(32, 7) }], 'k1')
  let release!: (ring: typeof validRing) => void
  const slowRing = new Promise<typeof validRing>((resolve) => (release = resolve))
  const keyRing = () => slowRing
  const grant = createOfflineGrant({
    config: () => ({ host: ENV.DATABRICKS_HOST, clientId: ENV.OAUTH_CONNECTION_CLIENT_ID, redirectBase: ENV.DATABRICKS_APP_URL }),
    ring: keyRing,
  })
  const app = express()
  app.use(express.json())
  const db = { readScheduleEnvelope: async () => ({ enabled: true }) }
  registerAdminScheduleRoutes(app, { auth, requireAdmin, env: ENV, db, keyRing } as never)
  registerScheduleGrantRoutes(app, { auth, grant, env: ENV, envelopeEnabled: () => true, envelopeGate: async () => true })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = (path: string, email: string) => fetch(base + path, { headers: { 'x-test-email': email }, redirect: 'manual' })
  const settingsPromise = call('/api/admin/schedules/settings', ADMIN).then(async (r) => ({ status: r.status, body: await r.json() }))
  const startPromise = call('/api/schedules/grant/start?mode=popup', USER).then((r) => ({ status: r.status, location: r.headers.get('location') }))
  try {
    const settings = await settingsPromise
    release(validRing)
    const start = await startPromise
    assert.equal(start.status, 302)
    assert.match(start.location ?? '', /^https:\/\/dbc-1\.cloud\.databricks\.com\/oidc\/v1\/authorize/)
    assert.deepEqual(settings.body.readiness, { integration: true, keyStore: true, ready: true })
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve(undefined)))
  }
})
