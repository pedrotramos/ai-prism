// The list-rates GET must remain read-only with the production catalog loader.
// Unlike modelsRates.test.ts, this uses the real DB-backed loader and a scratch DB.
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import pg from 'pg'
import { randomUUID } from 'node:crypto'
import { startFakeGateway } from '../../scripts/fake-gateway.mjs'

const env = process.env
env.PGHOST ||= '127.0.0.1'
env.PGPORT ||= '55432' // same default as server/isolation.test.js, genieSeed.db.test.js and the CI service
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
env.PG_POOL_IDLE_TIMEOUT_MS ||= '1000'
const originalDatabase = env.PGDATABASE

const Client = pg.Client
const localHosts = new Set(['127.0.0.1', 'localhost', '::1'])
const baseConfig = () => ({
  host: env.PGHOST,
  port: Number(env.PGPORT),
  user: env.PGUSER,
  password: env.PGPASSWORD,
  ssl: false,
  connectionTimeoutMillis: 2000,
})

async function pgSkipReason() {
  if (!localHosts.has(env.PGHOST)) return `PGHOST=${env.PGHOST} is not local`
  const c = new Client({ ...baseConfig(), database: env.PGDATABASE })
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? false : 'pgvector is not installed'
  } catch (e) {
    return `no local Postgres (${e.code || e.message})`
  } finally {
    await c.end().catch(() => {})
  }
}

const SKIP = await pgSkipReason()

test('list-rates GET does not seed or reconcile model overrides', { skip: SKIP }, async () => {
  const dbName = `rates_ro_${randomUUID().replaceAll('-', '').slice(0, 16)}`
  const admin = new Client({ ...baseConfig(), database: env.PGDATABASE })
  await admin.connect()
  await admin.query(`CREATE DATABASE ${dbName}`)
  let server
  let gateway
  let appClient
  let routeModule
  try {
    env.PGDATABASE = dbName
    appClient = new Client({ ...baseConfig(), database: dbName })
    await appClient.connect()
    await appClient.query('CREATE EXTENSION vector')
    const { migrateUp } = await import('../db/migrate.ts')
    await migrateUp(appClient, { pgvector: true, log: { log() {}, warn() {} } })

    gateway = await startFakeGateway({ port: 0 })
    env.DATABRICKS_HOST = gateway.url
    const { ensureReady } = await import('../middleware/ensureReady.ts')
    await ensureReady({ email: 'rates-admin@example.com', token: 'test-token' })
    routeModule = await import('./models.ts')
    const { authed } = await import('./authed.ts')

    const app = express()
    app.use(express.json())
    routeModule.default(app, {
      auth: (req, _res, next) => {
        authed(req).email = 'rates-admin@example.com'
        authed(req).token = 'test-token'
        next()
      },
      requireAdmin: (req, _res, next) => {
        authed(req).isAdmin = true
        next()
      },
      appToken: async () => null,
      fetchRates: async () => ({ rates: {}, status: 'ok' }),
    })
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))

    const before = await appClient.query(`SELECT
      (SELECT count(*)::int FROM ai_prism.model_catalog_overrides) AS overrides,
      (SELECT count(*)::int FROM ai_prism.admin_audit WHERE action = 'model_endpoints.seed') AS seeds`)
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/models/list-rates`)
    assert.equal(response.status, 200)
    const after = await appClient.query(`SELECT
      (SELECT count(*)::int FROM ai_prism.model_catalog_overrides) AS overrides,
      (SELECT count(*)::int FROM ai_prism.admin_audit WHERE action = 'model_endpoints.seed') AS seeds`)
    assert.deepEqual(after.rows[0], before.rows[0], 'a read must not create catalog or audit rows')
  } finally {
    if (server) {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
    await gateway?.close()
    await appClient?.end().catch(() => {})
    await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`).catch(() => {})
    await admin.end()
    env.PGDATABASE = originalDatabase
  }
})
