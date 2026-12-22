import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import pg from 'pg'
import type { AddressInfo } from 'node:net'
import type { NextFunction, Request, Response } from 'express'

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
env.APPKIT_BOOT = '1'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME

const { ensureSchema } = await import('./db/lifecycle.ts')
const { listModelOverrides, removeModelOverride, upsertModelOverride } = await import('./db/modelOverrides.ts')
const { MODELS } = await import('./llm.ts')
const { buildUserModels } = await import('./serving.ts')
const { authed } = await import('./routes/authed.ts')
const registerModelRoutes = (await import('./routes/models.ts')).default

const RUN = Date.now().toString(36)
const ADMIN = `route-race-${RUN}@test.invalid`
const A = `qa-route-race-a-${RUN}`
const B = `qa-route-race-b-${RUN}`
const LOCK_CLASS = 29110
const LOCK_OBJECT = 29111
const connOpts = {
  host: env.PGHOST,
  port: Number(env.PGPORT),
  user: env.PGUSER,
  password: env.PGPASSWORD,
  database: env.PGDATABASE,
  ssl: false,
  connectionTimeoutMillis: 2000,
}

async function sql(text: string, params: unknown[] = []) {
  const c = new pg.Client(connOpts)
  await c.connect()
  try {
    return (await c.query(text, params)).rows
  } finally {
    await c.end()
  }
}

async function rendezvous(parties: number) {
  let arrived = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  return async () => {
    arrived++
    if (arrived === parties) release()
    await gate
  }
}

async function waitForDeleteTrigger(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const rows = await sql(
      `SELECT pid
         FROM pg_stat_activity
        WHERE datname = current_database()
          AND usename = current_user
          AND wait_event_type = 'Lock'
          AND wait_event = 'advisory'
          AND query LIKE 'DELETE FROM model_catalog_overrides WHERE endpoint_id%'`
    )
    if (rows.length) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for the DELETE to reach the database trigger')
}

// High-water mark of admin_audit taken before a test mutates anything: restoreCatalog deletes every model_endpoints.* audit row written
// after it, whatever its target (the restore route test writes one for a CURATED id, not only for the two temp ids A and B).
let auditFloor = '0'
async function saveCatalog() {
  await ensureSchema(ADMIN, 'tok')
  auditFloor = String((await sql(`SELECT COALESCE(MAX(id), 0)::text AS n FROM admin_audit`))[0]!.n)
  return sql(`SELECT * FROM model_catalog_overrides`)
}

async function restoreCatalog(saved: Record<string, unknown>[]) {
  await sql(`DROP TRIGGER IF EXISTS qa_p5_block_model_remove ON ai_prism.model_catalog_overrides`)
  await sql(`DROP FUNCTION IF EXISTS public.qa_p5_block_model_remove()`)
  await sql(`DELETE FROM model_catalog_overrides`)
  for (const r of saved) {
    await sql(
      `INSERT INTO model_catalog_overrides
         (endpoint_id, enabled, display_name, blurb, sort_order, price_in, price_out, removed, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [r.endpoint_id, r.enabled, r.display_name, r.blurb, r.sort_order, r.price_in, r.price_out, r.removed, r.updated_by, r.updated_at]
    )
  }
  // the audit rows this file's mutations wrote (leave nothing behind): every catalog audit row after the mark, plus any for A/B
  await sql(`DELETE FROM admin_audit WHERE (id > $1::bigint AND action LIKE 'model_endpoints.%') OR target = ANY($2::text[])`, [auditFloor, [A, B]])
}

async function seedTwoModels() {
  const curatedChat = MODELS.filter((m) => (m.modality || 'chat') === 'chat').map((m) => m.id)
  await sql(`DELETE FROM model_catalog_overrides`)
  for (const id of curatedChat) {
    await sql(
      `INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed) VALUES ($1, false, true)`,
      [id]
    )
  }
  for (const id of [A, B]) {
    await sql(
      `INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed) VALUES ($1, true, false)`,
      [id]
    )
  }
}

async function seedOneModel() {
  const curatedChat = MODELS.filter((m) => (m.modality || 'chat') === 'chat').map((m) => m.id)
  await sql(`DELETE FROM model_catalog_overrides`)
  for (const id of curatedChat) {
    await sql(
      `INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed) VALUES ($1, false, true)`,
      [id]
    )
  }
  await sql(
    `INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed) VALUES ($1, true, false)`,
    [A]
  )
  await sql(
    `INSERT INTO model_catalog_overrides (endpoint_id, enabled, removed) VALUES ($1, false, false)`,
    [B]
  )
}

async function serve(beforeRemove?: () => Promise<void>) {
  const app = express()
  app.use(express.json())
  registerModelRoutes(app, {
    auth: (req: Request, _res: Response, next: NextFunction) => {
      authed(req).email = ADMIN
      authed(req).token = 'tok'
      next()
    },
    requireAdmin: (req: Request, _res: Response, next: NextFunction) => {
      authed(req).isAdmin = true
      next()
    },
    removeModelOverride: async (...args) => {
      await beforeRemove?.()
      return removeModelOverride(...args)
    },
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const address = server.address() as AddressInfo
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve())),
  }
}

test('real DELETE route serializes two simultaneous removals of the final two chat models', async () => {
  const saved = await saveCatalog()
  const bothAtRoute = await rendezvous(2)
  const app = await serve(bothAtRoute)
  try {
    await seedTwoModels()
    const responses = await Promise.all([A, B].map((id) =>
      fetch(`${app.base}/api/admin/model-endpoints/${id}`, { method: 'DELETE' })
    ))
    const statuses = responses.map((r) => r.status).sort()
    assert.deepEqual(statuses, [200, 409])
    const refused = responses.find((r) => r.status === 409)
    assert.equal((await refused!.json()).code, 'last_model')
    const current = await listModelOverrides(ADMIN, 'tok')
    assert.ok(buildUserModels(current as never).length > 0, 'at least one chat model remains offered')
    const audits = await sql(
      `SELECT target FROM admin_audit WHERE action = 'model_endpoints.remove' AND target = ANY($1::text[])`,
      [[A, B]]
    )
    assert.equal(audits.length, 1, 'the refused removal writes no audit row')
  } finally {
    await app.close()
    await restoreCatalog(saved)
  }
})

test('real DELETE and PUT disable routes cannot race into an empty chat catalog', async () => {
  const saved = await saveCatalog()
  const app = await serve()
  const lock = new pg.Client(connOpts)
  let deletePromise: Promise<globalThis.Response> | undefined
  let hasLock = false
  try {
    await seedTwoModels()
    await sql(
      `CREATE OR REPLACE FUNCTION public.qa_p5_block_model_remove() RETURNS trigger
       LANGUAGE plpgsql AS $$
       BEGIN
         IF OLD.endpoint_id = '${A}' THEN
           PERFORM pg_advisory_xact_lock(${LOCK_CLASS}, ${LOCK_OBJECT});
         END IF;
         RETURN OLD;
       END;
       $$`
    )
    await sql(
      `CREATE TRIGGER qa_p5_block_model_remove
       BEFORE DELETE ON ai_prism.model_catalog_overrides
       FOR EACH ROW EXECUTE FUNCTION public.qa_p5_block_model_remove()`
    )
    await lock.connect()
    await lock.query(`SELECT pg_advisory_lock($1, $2)`, [LOCK_CLASS, LOCK_OBJECT])
    hasLock = true

    deletePromise = fetch(`${app.base}/api/admin/model-endpoints/${A}`, { method: 'DELETE' })
    await waitForDeleteTrigger()

    // The disable must WAIT for the removal (they share one lock) instead of slipping in between its check and its write.
    // QA's first version awaited the PUT here, which can only return once the DELETE has finished: it now starts the PUT, proves
    // it is still pending while the DELETE is held up, then lets the DELETE go and checks the outcome.
    let putSettled = false
    const putPromise = fetch(`${app.base}/api/admin/model-endpoints/${B}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }).finally(() => { putSettled = true })
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.equal(putSettled, false, 'the concurrent disable waits for the removal that holds the catalog lock')

    await lock.query(`SELECT pg_advisory_unlock($1, $2)`, [LOCK_CLASS, LOCK_OBJECT])
    hasLock = false
    const [del, put] = await Promise.all([deletePromise, putPromise])
    assert.deepEqual([del.status, put.status].sort(), [200, 409], 'one of the two wins, the other is refused')
    const refused = del.status === 409 ? del : put
    assert.equal((await refused.json()).code, 'last_model')
    const current = await listModelOverrides(ADMIN, 'tok')
    assert.ok(buildUserModels(current as never).length > 0, 'the catalog must retain an offered chat model')
  } finally {
    if (hasLock) await lock.query(`SELECT pg_advisory_unlock($1, $2)`, [LOCK_CLASS, LOCK_OBJECT]).catch(() => {})
    await lock.end().catch(() => {})
    if (deletePromise) await deletePromise.catch(() => {})
    await app.close()
    await restoreCatalog(saved)
  }
})

test('restore and add routes only preserve or increase the offered chat catalog during a last-model removal', async () => {
  const saved = await saveCatalog()
  const app = await serve()
  const curated = MODELS.find((m) => (m.modality || 'chat') === 'chat')!.id
  const restoresBefore = Number((await sql(
    `SELECT COUNT(*)::int AS n FROM admin_audit WHERE action = 'model_endpoints.restore' AND target = $1`,
    [curated]
  ))[0]!.n)
  try {
    await seedOneModel()
    const [del, add] = await Promise.all([
      fetch(`${app.base}/api/admin/model-endpoints/${A}`, { method: 'DELETE' }),
      fetch(`${app.base}/api/admin/model-endpoints/${B}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      }),
    ])
    assert.ok([200, 409].includes(del.status))
    assert.equal(add.status, 200)
    assert.ok(buildUserModels(await listModelOverrides(ADMIN, 'tok') as never).length > 0)

    await seedOneModel()
    const [lastDelete, restore] = await Promise.all([
      fetch(`${app.base}/api/admin/model-endpoints/${A}`, { method: 'DELETE' }),
      fetch(`${app.base}/api/admin/model-endpoints/${curated}/restore`, { method: 'POST' }),
    ])
    assert.equal(lastDelete.status, 409)
    assert.equal((await lastDelete.json()).code, 'last_model')
    assert.equal(restore.status, 200)
    assert.ok(buildUserModels(await listModelOverrides(ADMIN, 'tok') as never).length > 0)
  } finally {
    await app.close()
    await restoreCatalog(saved)
    const restoresAfter = Number((await sql(
      `SELECT COUNT(*)::int AS n FROM admin_audit WHERE action = 'model_endpoints.restore' AND target = $1`,
      [curated]
    ))[0]!.n)
    assert.equal(restoresAfter, restoresBefore, 'the test removes its audit row for the curated id it restores')
  }
})

