import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createIdentityBinding } from './identityBinding.ts'

const app = express()
const binding = createIdentityBinding({
  resolve: async () => { throw new Error('SCIM unavailable in test') },
  mode: () => 'enforce',
  log: () => {},
})
app.get('/api/a2a/oauth/:provider/start', (req, res, next) => {
  binding.middleware({ method: req.method, originalUrl: req.originalUrl }, res, next)
}, (_req, res) => res.status(202).end('oauth-start-handler-reached'))
const server = app.listen(0, '127.0.0.1')
await new Promise<void>((resolve) => server.once('listening', resolve))

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error?: Error) => error ? reject(error) : resolve()))
})

test('case-insensitive OAuth route matching cannot bypass the unverified identity refusal', async () => {
  const { port } = server.address() as import('node:net').AddressInfo
  const canonical = await fetch(`http://127.0.0.1:${port}/api/a2a/oauth/github/start`)
  assert.equal(canonical.status, 503)
  const caseVariant = await fetch(`http://127.0.0.1:${port}/API/A2A/OAUTH/github/START`)
  assert.equal(caseVariant.status, 503)
})
