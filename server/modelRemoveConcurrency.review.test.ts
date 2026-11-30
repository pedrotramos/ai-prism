import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from './routes/authed.ts'
import registerModelRoutes from './routes/models.ts'
import { MODELS } from './llm.ts'
import { buildUserModels } from './serving.ts'

const ADMIN = 'qa-admin@example.com'

test('concurrent removes cannot both remove the final offered chat model', async () => {
  const a = 'qa-last-model-a'
  const b = 'qa-last-model-b'
  let overrides: Record<string, any> = Object.fromEntries(
    MODELS
      .filter((m) => (m.modality || 'chat') === 'chat')
      .map((m) => [m.id, { endpointId: m.id, enabled: false, removed: true }])
  )
  overrides[a] = { endpointId: a, enabled: true }
  overrides[b] = { endpointId: b, enabled: true }

  let readers = 0
  let releaseReaders!: () => void
  const bothRead = new Promise<void>((resolve) => { releaseReaders = resolve })
  const app = express()
  app.use(express.json())
  registerModelRoutes(app, {
    auth: (req: Request, res: Response, next: NextFunction) => {
      authed(req).email = String(req.headers['x-test-email'] || '')
      authed(req).token = 'test-token'
      next()
    },
    requireAdmin: (_req: Request, _res: Response, next: NextFunction) => next(),
    listModelOverrides: async () => {
      const snapshot = structuredClone(overrides)
      readers++
      if (readers === 2) releaseReaders()
      await bothRead
      return snapshot
    },
    removeModelOverride: async (_email: string, _token: string, endpointId: string, { hide }: { hide: boolean }) => {
      if (hide) overrides[endpointId] = { endpointId, enabled: false, removed: true }
      else delete overrides[endpointId]
    },
  } as unknown as Parameters<typeof registerModelRoutes>[1])

  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const responses = await Promise.all([a, b].map((id) => fetch(`${base}/api/admin/model-endpoints/${id}`, {
      method: 'DELETE',
      headers: { 'x-test-email': ADMIN },
    })))
    assert.ok(buildUserModels(overrides).length > 0, 'at least one chat model remains offered')
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409], 'one removal must be refused once only one model remains')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
